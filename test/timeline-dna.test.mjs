// 时间线纵轴 DNA 重建单测：覆盖增长、摘要块替换、CCR 折叠同块关联、重置前废弃代回退与快照集成
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTimelineDna } from "../lib/timeline-dna.mjs";
import { buildSnapshot } from "../lib/snapshot.mjs";

const emptyEst = (patch = {}) =>
  Object.assign(
    { system: 0, tools: 0, summary: 0, user: 0, assistant: 0, reasoning: 0, toolCall: 0, toolResult: 0, folded: 0, meta: 0, nudge: 0, other: 0 },
    patch,
  );

// 轻量模拟内核：精确提供 censusOf / countMessageTokens
function mockKernel() {
  const tokOf = (m) => (m && typeof m._tok === "number" ? m._tok : Math.max(1, Math.ceil(((m && m.text) || "").length / 4)));
  const catOf = (m) => {
    if (m.synthetic === "summary") return "summary";
    if (m.synthetic === "nudge") return "nudge";
    if (m.role === "system") return "system";
    if (m.contentType === "opaque") return "other";
    if (m.contentType === "reasoning") return "reasoning";
    if (m.contentType === "tool-call") return m._meta ? "meta" : "toolCall";
    if (m.contentType === "tool-result") return "toolResult";
    if (m.role === "assistant") return "assistant";
    if (m.role === "user") return "user";
    return "other";
  };
  return {
    countMessageTokens: tokOf,
    resolveAcpConfig: () => ({ maxContextLimitPct: 0.75, emergencyThresholdPct: 0.95 }),
    openSession: ({ messages }) => ({ view: messages, decision: null, tokenCount: 100, tokenCountSource: "estimate" }),
    censusOf: ({ view, state }) => {
      const totals = emptyEst();
      const items = view.map((m) => {
        const cat = catOf(m);
        const tokens = tokOf(m);
        totals[cat] = (totals[cat] || 0) + tokens;
        const ref = state && state.messageRefs && state.messageRefs.byRaw ? state.messageRefs.byRaw[m.id] || null : null;
        return {
          cat,
          ref,
          id: m.id,
          role: m.role,
          kind: m.contentType || "text",
          tokens,
          tool: m.toolName,
          blockId: m.blockId,
        };
      });
      const total = Object.values(totals).reduce((a, b) => a + b, 0);
      return { totals, counts: {}, overlays: { injected: 0, metaTools: 0 }, items, total };
    },
  };
}

/** 解码某一步 DNA 扁平数组为可读段清单 */
function decodeStep(dna, stepIdx) {
  const flat = dna.steps[stepIdx];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    const code = flat[i];
    const tok = flat[i + 1];
    const folded = code < 0;
    const idx = folded ? -code - 1 : code;
    const entry = dna.catalog[idx];
    out.push({ idx, key: entry.key, cat: folded ? "folded" : entry.cat, folded, tok, entry });
  }
  return out;
}

/** 校验某一步重建的 DNA 按类别求和严格等于 rec.est */
function assertCategoryMatch(dna, stepIdx, rec) {
  const segs = decodeStep(dna, stepIdx);
  const sum = emptyEst();
  for (const s of segs) sum[s.cat] = (sum[s.cat] || 0) + s.tok;
  for (const [k, v] of Object.entries(rec.est)) {
    assert.equal(sum[k] || 0, v || 0, `step ${rec.seq} cat ${k}: expected ${v}, got ${sum[k]}`);
  }
}

test("buildTimelineDna：按阅读顺序构建、同消息跨步共享 catalogIdx、支持摘要块替换与 CCR 折叠共享身份", () => {
  const kernel = mockKernel();
  const messages = [
    { id: "u1", role: "user", contentType: "text", text: "请分析缓存问题", _tok: 120 },
    { id: "c1", role: "assistant", contentType: "tool-call", toolName: "Read", text: "read a.js", _tok: 80 },
    { id: "r1", role: "user", contentType: "tool-result", toolName: "Read", text: "file body...", _tok: 5000 },
    { id: "a1", role: "assistant", contentType: "text", text: "找到根因了", _tok: 300 },
    { id: "u2", role: "user", contentType: "text", text: "修复它", _tok: 100 },
    { id: "a2", role: "assistant", contentType: "text", text: "已修复", _tok: 260 },
  ];
  const state = {
    v: 1,
    blocks: [
      {
        blockId: "b1",
        startRef: "m00001",
        endRef: "m00004",
        summary: "根因分析摘要",
        topic: "根因定位",
        tier: 1,
        effectiveMessageIds: ["u1", "c1", "r1", "a1"],
        compressedTokens: 5500,
        summaryTokens: 450,
        active: true,
        createdAt: 2000,
      },
    ],
    messageRefs: {
      byRaw: { u1: "m00001", c1: "m00002", r1: "m00003", a1: "m00004", u2: "m00005", a2: "m00006" },
      byRef: {},
    },
  };
  const turns = [
    // Step 1: 原文 u1, c1, r1（未折叠）
    {
      seq: 1,
      gen: 0,
      msgs: 3,
      view: 3,
      blocks: [],
      folds: [],
      est: emptyEst({ system: 2000, tools: 1500, user: 120, toolCall: 80, toolResult: 5000 }),
      estTotal: 8700,
    },
    // Step 2: 新增 a1 + u2，且 r1（m00003）被 CCR 折叠为 180 tok 的桩，末尾出现 nudge
    {
      seq: 2,
      gen: 0,
      msgs: 5,
      view: 6,
      blocks: [],
      folds: [{ ref: "arc001", m: "m00003", orig: 5000, what: "tool result Read" }],
      est: emptyEst({ system: 2000, tools: 1500, user: 220, toolCall: 80, folded: 180, assistant: 300, nudge: 250 }),
      estTotal: 4530,
    },
    // Step 3: 生成摘要块 b1 替换 u1..a1，后续保留 u2 + 新增 a2
    {
      seq: 3,
      gen: 0,
      msgs: 6,
      view: 3,
      blocks: [{ id: "b1", tier: 1, from: "m00001", to: "m00004", n: 4, was: 5500, tok: 450, kids: [] }],
      folds: [],
      est: emptyEst({ system: 2000, tools: 1500, summary: 450, user: 100, assistant: 260 }),
      estTotal: 4310,
    },
  ];

  const dna = buildTimelineDna({ kernel, state, messages, turns });
  assert.equal(dna.steps.length, 3);

  // 每一步按类别合计严格对齐 rec.est
  for (let i = 0; i < turns.length; i++) assertCategoryMatch(dna, i, turns[i]);

  const s1 = decodeStep(dna, 0);
  const s2 = decodeStep(dna, 1);
  const s3 = decodeStep(dna, 2);

  // 阅读顺序：固定前缀 sys → tools 在底部，随后消息依次向上
  assert.deepEqual(s1.map((x) => x.key), ["sys", "tools", "msg:u1", "msg:c1", "msg:r1"]);
  assert.deepEqual(s2.map((x) => x.key), ["sys", "tools", "msg:u1", "msg:c1", "msg:r1", "msg:a1", "msg:u2", "nudge"]);
  assert.deepEqual(s3.map((x) => x.key), ["sys", "tools", "blk:b1", "msg:u2", "msg:a2"]);

  // 关键性质 1：r1 在 step 1（toolResult, 5000 tok）和 step 2（folded, 180 tok）共享同一个 catalogIdx！
  const r1Raw = s1.find((x) => x.key === "msg:r1");
  const r1Folded = s2.find((x) => x.key === "msg:r1");
  assert.equal(r1Raw.idx, r1Folded.idx);
  assert.equal(r1Raw.cat, "toolResult");
  assert.equal(r1Raw.folded, false);
  assert.equal(r1Folded.cat, "folded");
  assert.equal(r1Folded.folded, true);
  assert.equal(r1Folded.tok, 180);
  assert.equal(r1Folded.entry.orig, 5000);

  // 关键性质 2：u2 在压缩前（step 2）和压缩后（step 3）共享同一个 catalogIdx！
  const u2Before = s2.find((x) => x.key === "msg:u2");
  const u2After = s3.find((x) => x.key === "msg:u2");
  assert.equal(u2Before.idx, u2After.idx);

  // 摘要块元数据完整
  const b1Seg = s3.find((x) => x.key === "blk:b1");
  assert.equal(b1Seg.entry.blockId, "b1");
  assert.equal(b1Seg.entry.ref, "m00001");
  assert.equal(b1Seg.entry.to, "m00004");
  assert.equal(b1Seg.entry.tier, 1);
  assert.equal(b1Seg.tok, 450);
});

test("buildTimelineDna：会话重置前的旧代步平滑回退为类别段，当前代精确逐块重建", () => {
  const kernel = mockKernel();
  const messages = [
    { id: "new1", role: "user", contentType: "text", text: "重新开始", _tok: 90 },
    { id: "new2", role: "assistant", contentType: "text", text: "好的", _tok: 60 },
  ];
  const state = { v: 1, blocks: [], messageRefs: { byRaw: { new1: "m00001", new2: "m00002" }, byRef: {} } };
  const turns = [
    // reset 之前被丢弃的旧代
    { seq: 1, gen: "continue", msgs: 10, view: 10, blocks: [], folds: [], est: emptyEst({ system: 1000, user: 300, assistant: 700 }), estTotal: 2000 },
    // 当前代（reset 起点）
    { seq: 2, gen: "reset", msgs: 2, view: 2, blocks: [], folds: [], est: emptyEst({ system: 1000, user: 90, assistant: 60 }), estTotal: 1150 },
  ];
  const dna = buildTimelineDna({ kernel, state, messages, turns });
  assertCategoryMatch(dna, 0, turns[0]);
  assertCategoryMatch(dna, 1, turns[1]);
  const oldStep = decodeStep(dna, 0);
  const curStep = decodeStep(dna, 1);
  assert.deepEqual(oldStep.map((x) => x.key), ["sys", "cat:user", "cat:assistant"]);
  assert.deepEqual(curStep.map((x) => x.key), ["sys", "msg:new1", "msg:new2"]);
});

test("buildTimelineDna：空 turns 返回 null；buildSnapshot 正确挂载 timelineDna", () => {
  const kernel = mockKernel();
  assert.equal(buildTimelineDna({ kernel, state: null, messages: [], turns: [] }), null);

  const messages = [{ id: "u1", role: "user", contentType: "text", text: "hello world", _tok: 50 }];
  const state = { v: 1, blocks: [], messageRefs: { byRaw: { u1: "m00001" }, byRef: {} } };
  const turns = [
    { seq: 1, at: 1000, ms: 50, gen: 0, msgs: 1, view: 1, blocks: [], folds: [], est: emptyEst({ system: 500, user: 50 }), estTotal: 550 },
  ];
  const snap = buildSnapshot({
    kernel,
    sess: { state, messages, meta: { model: "m", limit: 100000, protocol: "anthropic" } },
    turns,
    key: "k1",
    now: 2000,
  });
  assert.ok(snap.timelineDna);
  assert.equal(snap.timelineDna.steps.length, snap.timeline.length);
  assert.ok(snap.timelineDna.catalog.some((e) => e.key === "msg:u1"));
});
