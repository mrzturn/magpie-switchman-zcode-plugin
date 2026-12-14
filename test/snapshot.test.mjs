// 快照投影：把会话状态 + 每步明细投影成面板数据。内核用玩具实现，只验证投影逻辑本身
//（真内核的接缝由 handle.test.js 覆盖）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSnapshot, calibrate, ratioOf, messageDetail, blockDetail, refOf, SNAPSHOT_VERSION } from "../lib/snapshot.mjs";

// 玩具内核：视图与普查手写
const view = [
  { id: "summary_b1", role: "user", contentType: "text", text: "summary of b1", synthetic: "summary", blockId: "b1" },
  { id: "u2", role: "user", contentType: "text", text: "second user task", src: 2 },
  { id: "c3", role: "assistant", contentType: "tool-call", toolName: "Bash", toolCallId: "t3", text: "{}", src: 3 },
  { id: "r4", role: "user", contentType: "tool-result", toolCallId: "t3", toolName: "Bash", text: "[folded stub]", src: 4 },
];
const empty = () => ({ system: 0, tools: 0, summary: 0, user: 0, assistant: 0, reasoning: 0, toolCall: 0, toolResult: 0, folded: 0, meta: 0, nudge: 0, other: 0 });
const census = {
  totals: Object.assign(empty(), { summary: 300, user: 20, toolCall: 30, folded: 10 }),
  counts: { summary: 1, user: 1, toolCall: 1, folded: 1 },
  overlays: { injected: 0, metaTools: 0 },
  items: [
    { cat: "summary", ref: "m00001", id: "summary_b1", to: "m00002", tokens: 300, blockId: "b1", tier: 1, n: 2 },
    { cat: "user", ref: "m00003", id: "u2", tokens: 20 },
    { cat: "toolCall", ref: "m00004", id: "c3", tokens: 30, tool: "Bash" },
    { cat: "folded", ref: null, id: "r4", tokens: 10, orig: 900, what: "tool result Bash", arc: "ab12cd34", tool: "Bash" },
  ],
  total: 360,
};
const decision = {
  tier: 1,
  reason: "T1 effective 300 >= 1000, growth 0",
  contextUsage: 0.0018,
  growthSinceReference: 0,
  nudgeGrowthTokens: 1000,
  growthFloor: 450,
  tierThresholds: { 1: 1000, 2: 1500, 3: 1500 },
  breakdown: { t1Eff: 300, t2Pen: 0, t3Pen: 0, overLimit: false, emergencyOverride: false, escalationBand: false },
};
const kernel = {
  resolveAcpConfig: () => ({ maxContextLimitPct: 0.75, emergencyThresholdPct: 0.95 }),
  openSession: () => ({ view, decision, tokenCount: 360, tokenCountSource: "usage" }),
  censusOf: () => census,
  countMessageTokens: (m) => Math.ceil((m.text || "").length / 4),
};

const state = {
  v: 1,
  blocks: [
    {
      blockId: "b1",
      startRef: "m00001",
      endRef: "m00002",
      summary: "the first task asked for a panel and it was built and verified end to end",
      topic: "setup",
      tier: 1,
      directMessageIds: [],
      directBlockIds: [],
      effectiveMessageIds: ["u1", "a1"],
      compressedTokens: 900,
      summaryTokens: 300,
      active: true,
      createdAt: 1500,
    },
    {
      blockId: "b2",
      startRef: "m00001",
      endRef: "m00005",
      summary: "b2 summary",
      tier: 2,
      directMessageIds: [],
      directBlockIds: ["b1"],
      effectiveMessageIds: ["u1", "a1", "u2", "a2", "r5"],
      compressedTokens: 2000,
      summaryTokens: 400,
      active: true,
      createdAt: 2500,
    },
  ],
  messageRefs: { byRaw: { u1: "m00001", a1: "m00002", u2: "m00003", c3: "m00004", r4: null }, byRef: {} },
  usage: { input: 1002, output: 12, at: 3000 },
};
const messages = [
  { id: "u1", role: "user", contentType: "text", text: "first user task" },
  { id: "a1", role: "assistant", contentType: "text", text: "first answer" },
  { id: "u2", role: "user", contentType: "text", text: "second user task" },
];
const meta = {
  model: "zhipu/glm-5.4",
  limit: 200000,
  protocol: "anthropic",
  updatedAt: 3000,
  kernel: "abc",
  toolsCount: 17,
  toolsBytes: 24232,
  compressToolName: "x",
  config: {},
};
const sess = (over) => Object.assign({ dir: "/tmp/x", state, messages, meta }, over);
const est = (over) => Object.assign(empty(), { user: 200, toolResult: 800 }, over);
// 步记录的时间都晚于建块时间（明细是网关后来才有的功能，这里的块本来就在明细之前建好）
const turn = (seq, estTotal, usage, extra) =>
  Object.assign(
    { v: 1, seq, at: 5000 + seq, ms: 50, gen: "continue", protocol: "anthropic", limit: 200000, src: usage ? "usage" : "estimate", ctx: usage ? usage.input : 0, est: est(), estTotal, msgs: 10, view: 6, blocks: [], folds: [], ccr: [], events: [], ops: { t1: 0, t2: 0, t3: 0 }, growth: 10, floor: 450, thr: { 1: 1000, 2: 1500, 3: 1500 }, usage },
    extra
  );
// 第 2 步的清单里多出 b2：面板据此判断「这一步之前建了 b2」
const b2 = { id: "b2", tier: 1, from: "m00001", to: "m00002", n: 2, was: 500, tok: 50, kids: [] };
const turns = () => [
  turn(1, 1000, { input: 1010, output: 5 }, { events: [{ t: "start" }], gen: "new" }),
  turn(2, 1000, { input: 990, output: 8 }, { blocks: [b2] }),
  turn(3, 1000, { input: 1002, output: 12 }, { blocks: [b2], ccr: [{ ref: "ab12cd34", orig: 900, what: "tool result Bash" }], est: est({ system: 50, tools: 40 }) }),
];

test("投影出会话、块、视图、时间线与事件", () => {
  const snap = buildSnapshot({ kernel, sess: sess(), turns: turns(), key: "k1", now: 4000 });
  assert.equal(snap.v, SNAPSHOT_VERSION);
  assert.equal(snap.key, "k1");
  assert.equal(snap.now, 4000);
  assert.deepEqual(snap.session, {
    key: "k1",
    model: "zhipu/glm-5.4",
    protocol: "anthropic",
    limit: 200000,
    updatedAt: 3000,
    kernel: "abc",
    toolCount: 17,
    toolBytes: 24232,
    messages: 3,
    steps: 3,
  });
  assert.deepEqual(snap.limits, { limit: 200000, nudge: 150000, emergency: 190000 });
  assert.deepEqual(snap.blocks.map((b) => [b.id, b.tier, b.from, b.to, b.n, b.was, b.tok, b.active, b.kids]), [
    ["b1", 1, "m00001", "m00002", 2, 900, 300, true, []],
    ["b2", 2, "m00001", "m00005", 5, 2000, 400, true, ["b1"]],
  ]);
  assert.equal(snap.blocks[0].topic, "setup");
  assert.match(snap.blocks[0].preview, /^the first task asked/);

  assert.equal(snap.view.count, 4);
  assert.equal(snap.view.total, 360);
  assert.deepEqual(snap.view.counts, census.counts);
  assert.equal(snap.view.systemKnown, true);
  assert.deepEqual(snap.view.items[0], {
    i: 0,
    cat: "summary",
    ref: "m00001",
    id: "summary_b1",
    tokens: 300,
    blockId: "b1",
    tier: 1,
    to: "m00002",
    n: 2,
    preview: "b1 · m00001–m00002",
  });
  assert.deepEqual(snap.view.items[3], {
    i: 3,
    cat: "folded",
    ref: null,
    id: "r4",
    tokens: 10,
    orig: 900,
    what: "tool result Bash",
    arc: "ab12cd34",
    tool: "Bash",
    preview: "[folded stub]",
  });

  assert.equal(snap.timeline.length, 3);
  assert.equal(snap.timeline[0].gen, "new");
  assert.equal(snap.timeline[2].ccr, 1);
  assert.deepEqual(snap.events.map((e) => e.t), ["fold", "block", "start"]);
  assert.equal(snap.events[1].id, "b2");
  assert.deepEqual(snap.source, { turns: 3, partial: false, census: true, error: null, folds: { total: 1, shown: 1 } });
  assert.equal(snap.decision.tier, 1);
  assert.equal(snap.decision.breakdown.t1Eff, 300);
  assert.deepEqual(snap.decision.tierThresholds, { 1: 1000, 2: 1500, 3: 1500 });
});

test("水位：校准系数取近几步实报/估算的中位数，校准拆分的合计严格等于 round(估算合计 × 系数)", () => {
  const snap = buildSnapshot({ kernel, sess: sess(), turns: turns(), key: "k1" });
  const c = snap.context;
  // 三步比值 1.01 / 0.99 / 1.002 → 中位数 1.002
  assert.ok(Math.abs(c.ratio - 1.002) < 1e-12);
  // system / tools 取最近一步明细的值
  assert.equal(c.est.system, 50);
  assert.equal(c.est.tools, 40);
  assert.equal(c.total, 450);
  const sum = Object.values(c.calibrated).reduce((a, b) => a + b, 0);
  assert.equal(sum, Math.round(450 * c.ratio));
  assert.ok(Math.abs(c.calibrated.summary - 300 * c.ratio) <= 1);
  // 实报对应最近一个有实报的步；drift = 实报 − 那一步的估算
  assert.deepEqual(c.actual, { input: 1002, output: 12, at: 5003, seq: 3 });
  assert.equal(c.drift, 2);
  assert.equal(c.stale, false);
  assert.equal(c.source, "usage");
});

test("没有明细的老会话：只剩总量，校准无从谈起", () => {
  const snap = buildSnapshot({ kernel, sess: sess(), turns: [], key: "k1" });
  assert.equal(snap.view.systemKnown, false);
  assert.equal(snap.context.est.system, 0);
  assert.equal(snap.context.total, 360);
  assert.equal(snap.context.ratio, null);
  assert.equal(snap.context.calibrated, null);
  assert.equal(snap.context.drift, null);
  // usage.json 里的实报照样给（只是不知道对应哪一步）
  assert.deepEqual(snap.context.actual, { input: 1002, output: 12, at: 3000, seq: null });
  assert.equal(snap.context.source, null);
  assert.deepEqual(snap.timeline, []);
  assert.deepEqual(snap.events, []);
  assert.deepEqual(snap.source, { turns: 0, partial: false, census: true, error: null, folds: { total: 0, shown: 0 } });
});

test("实报之后建过块或展开过：水位标为过期", () => {
  const stale = sess({ state: Object.assign({}, state, { usage: { input: 1002, output: 12, at: 1000 } }) });
  const snap = buildSnapshot({ kernel, sess: stale, turns: [], key: "k1" });
  assert.equal(snap.context.stale, true);
  const fresh = sess({ state: Object.assign({}, state, { usage: { input: 1002, output: 12, at: 9000 } }) });
  assert.equal(buildSnapshot({ kernel, sess: fresh, turns: [], key: "k1" }).context.stale, false);
});

test("内核重放失败：记下原因，其余部分照常", () => {
  const broken = Object.assign({}, kernel, { openSession: () => { throw new Error("boom"); } });
  const snap = buildSnapshot({ kernel: broken, sess: sess(), turns: turns(), key: "k1" });
  assert.equal(snap.source.error, "openSession failed: boom");
  assert.equal(snap.view, null);
  assert.equal(snap.context, null);
  assert.equal(snap.decision, null);
  assert.equal(snap.timeline.length, 3);
  assert.equal(snap.blocks.length, 2);
  // 普查失败同理
  const broken2 = Object.assign({}, kernel, { censusOf: () => { throw new Error("no census"); } });
  const snap2 = buildSnapshot({ kernel: broken2, sess: sess(), turns: turns(), key: "k1" });
  assert.equal(snap2.source.error, "census failed: no census");
  assert.equal(snap2.source.census, false);
  assert.equal(snap2.view, null);
  assert.equal(snap2.decision.tier, 1);
});

test("calibrate：等比缩放，取整误差记在最大的一类上", () => {
  assert.deepEqual(calibrate({ a: 1, b: 1 }, 100), { a: 50, b: 50 });
  assert.deepEqual(calibrate({ a: 3, b: 1 }, 5), { a: 4, b: 1 });
  assert.deepEqual(calibrate({ a: 1, b: 1 }, 3), { a: 1, b: 2 });
  assert.deepEqual(calibrate({ a: 0, b: 2, c: 0 }, 7), { a: 0, b: 7, c: 0 });
  assert.equal(calibrate({}, 5), null);
  assert.equal(calibrate({ a: 0 }, 5), null);
  assert.equal(calibrate({ a: 1 }, 0), null);
});

test("ratioOf：最近 windowSize 个有实报的步取中位数", () => {
  const t = (seq, estTotal, input) => turn(seq, estTotal, input == null ? null : { input, output: 1 });
  assert.equal(ratioOf([]), null);
  assert.equal(ratioOf([t(1, 100, null)]), null);
  assert.equal(ratioOf([t(1, 0, 50)]), null);
  assert.equal(ratioOf([t(1, 100, 110)]), 1.1);
  assert.equal(ratioOf([t(1, 100, 90), t(2, 100, 110)]), 1);
  assert.equal(ratioOf([t(1, 100, 90), t(2, 100, 110), t(3, 100, 105)]), 1.05);
  // 窗口只看最近 5 个有实报的步；没实报的步跳过
  const many = [t(1, 100, 500), t(2, 100, null), t(3, 100, 101), t(4, 100, 102), t(5, 100, 103), t(6, 100, 104), t(7, 100, 105)];
  assert.equal(ratioOf(many), 1.03);
  assert.equal(ratioOf(many, 2), 1.045);
});

test("条目与块的全文详情", () => {
  assert.equal(refOf(state, messages[0]), "m00001");
  assert.equal(refOf(state, { id: "c3" }), "m00004");
  assert.equal(refOf(state, { id: "r4" }), null);
  assert.equal(refOf(state, { id: "zzz" }), null);
  assert.equal(refOf(null, messages[0]), null);
  assert.deepEqual(messageDetail(sess(), kernel, "u1"), {
    id: "u1",
    role: "user",
    contentType: "text",
    toolName: null,
    toolCallId: null,
    input: null,
    ref: "m00001",
    tokens: 4,
    chars: 15,
    truncated: false,
    text: "first user task",
  });
  assert.equal(messageDetail(sess(), kernel, "nope"), null);
  const d = blockDetail(sess(), "b2");
  assert.equal(d.tier, 2);
  assert.equal(d.summary, "b2 summary");
  assert.equal(d.was, 2000);
  assert.deepEqual(d.kids, ["b1"]);
  assert.deepEqual(d.messages, [
    { id: "u1", ref: "m00001", role: "user", contentType: "text", toolName: null },
    { id: "a1", ref: "m00002", role: "assistant", contentType: "text", toolName: null },
    { id: "u2", ref: "m00003", role: "user", contentType: "text", toolName: null },
    { id: "a2", missing: true },
    { id: "r5", missing: true },
  ]);
  assert.equal(blockDetail(sess(), "b9"), null);
});
