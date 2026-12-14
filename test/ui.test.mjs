import { test } from "node:test";
import assert from "node:assert/strict";

import { fmtInt, fmtSigned, fmtK, fmtPct, fmtRel, fmtDur, shortKey } from "../ui/src/format.js";
import { CAT_ORDER, catTotals, sumValues, stripSegments, segmentAt, niceScale, limitScale, niceCeil, ticks, barLayout, deltas, stepLabelStride } from "../ui/src/scale.js";
import { eventLabel, shortName, nudgeText } from "../ui/src/timeline.js";

// 面板里不碰 DOM 的纯逻辑：格式、比例尺、文案。改了口径这里先红。

test("数字格式：千分位、紧凑写法、比例", () => {
  assert.equal(fmtInt(1234567.4), "1,234,567");
  assert.equal(fmtInt(NaN), "—");
  assert.equal(fmtSigned(12707), "+12,707");
  assert.equal(fmtSigned(-42), "-42");
  assert.equal(fmtK(980), "980");
  assert.equal(fmtK(1500), "1.5K");
  assert.equal(fmtK(10000), "10K");
  assert.equal(fmtK(375000), "375K");
  assert.equal(fmtK(2500000), "2.5M");
  assert.equal(fmtK(12000000), "12M");
  assert.equal(fmtPct(0.2846), "28.5%");
  assert.equal(fmtPct(1, 0), "100%");
  assert.equal(fmtRel(0, 20000), "刚刚");
  assert.equal(fmtRel(0, 5 * 60e3), "5 分钟前");
  assert.equal(fmtRel(0, 3 * 3600e3), "3 小时前");
  assert.equal(fmtDur(250), "250 ms");
  assert.equal(fmtDur(1500), "1.5 s");
  assert.equal(fmtDur(65000), "1 分 05 秒");
  assert.equal(shortKey("cc013565-f5ab-4c72-8946-6679ae87408d"), "cc013565…");
  assert.equal(shortKey("abc"), "abc");
});

test("类别合计按固定顺序，只留非零项", () => {
  const out = catTotals({ summary: 10, reasoning: 0, system: 2, toolCall: 3.6, unknown: 99 });
  assert.deepEqual(out, [
    { cat: "system", v: 2 },
    { cat: "summary", v: 10 },
    { cat: "toolCall", v: 3.6 },
  ]);
  assert.equal(sumValues({ a: 1, b: 2.5, c: "x" }), 3.5);
  assert.equal(sumValues(null), 0);
  // 画布和图例共用同一个顺序
  assert.deepEqual(CAT_ORDER.slice(0, 3), ["system", "tools", "summary"]);
});

test("条带铺满宽度：过窄的段抬到最小宽度，其余段按比例让出", () => {
  const items = [{ tokens: 1000 }, { tokens: 1 }, { tokens: 999 }];
  const segs = stripSegments(items, 400, 1.5);
  assert.equal(segs.length, 3);
  assert.ok(Math.abs(segs[2].x1 - 400) < 1e-6, "最后一段贴到右缘");
  assert.ok(segs[1].x1 - segs[1].x0 >= 1.5 - 1e-6, "窄段不小于最小宽度");
  assert.ok(Math.abs(segs[0].x1 - segs[1].x0) < 1e-9 && Math.abs(segs[1].x1 - segs[2].x0) < 1e-9, "首尾相接");
  assert.deepEqual(stripSegments([{ tokens: 0 }], 400), []);
  assert.equal(segmentAt(segs, 0), 0);
  assert.equal(segmentAt(segs, 399.9), 2);
  assert.equal(segmentAt(segs, 400), -1);
  assert.equal(segmentAt(segs, -1), -1);
});

test("纵轴刻度：上限不比数据高太多，刻度好读", () => {
  // 208K 曾被取到 400K（固定四个区间），现在取到 250K
  const s = niceScale(208132, 5);
  assert.equal(s.max, 250000);
  assert.deepEqual(s.ticks, [0, 50000, 100000, 150000, 200000, 250000]);
  assert.equal(niceScale(24000, 5).max, 25000);
  assert.equal(niceScale(9, 5).max, 10);
  assert.equal(niceScale(0).max, 1);
  assert.ok(niceScale(999999, 5).max >= 999999);
  assert.equal(niceCeil(208132, 5), 250000);
  assert.deepEqual(ticks(20000, 5), [0, 5000, 10000, 15000, 20000]);
  const lim = limitScale(500000, 5);
  assert.equal(lim.max, 500000);
  assert.deepEqual(lim.ticks, [0, 100000, 200000, 300000, 400000, 500000]);
  // 上限不是步长整数倍时，最后一格落在上限上
  const odd = limitScale(480000, 5);
  assert.equal(odd.max, 480000);
  assert.equal(odd.ticks[odd.ticks.length - 1], 480000);
});

test("柱状布局：每步一个槽，堆叠顺序自下而上，实报点单独给", () => {
  const steps = [
    { est: { summary: 100, reasoning: 50 }, estTotal: 150, usage: { input: 160 } },
    { est: { summary: 300 }, estTotal: 300, usage: null },
  ];
  const L = barLayout(steps, 0, 100, 0, 200, 400);
  assert.equal(L.slot, 50);
  assert.equal(L.barW, 28);
  assert.equal(L.bars.length, 2);
  const b0 = L.bars[0];
  assert.equal(b0.cx, 25);
  assert.deepEqual(b0.segs.map((s) => s.cat), ["summary", "reasoning"]);
  assert.equal(b0.segs[0].y1, 200);
  assert.equal(b0.segs[0].y0, 150);
  assert.equal(b0.segs[1].y0, 125);
  assert.equal(b0.top, 125);
  assert.equal(b0.actualY, 120);
  assert.equal(L.bars[1].actualY, null);
  assert.equal(L.xOf(1), 75);
  assert.equal(L.iOf(74), 1);
  assert.equal(L.iOf(500), 1);
  // 槽宽不足 4px 时柱子占满整槽
  const dense = barLayout(new Array(200).fill(steps[0]), 0, 300, 0, 200, 400);
  assert.equal(dense.barW, dense.slot);
});

test("相邻两步的增减与步号间距", () => {
  const d = deltas([{ estTotal: 100 }, { estTotal: 160 }, { estTotal: 40 }, {}]);
  assert.deepEqual(d, [
    { i: 1, d: 60 },
    { i: 2, d: -120 },
    { i: 3, d: null },
  ]);
  assert.equal(stepLabelStride(0, 10), 1);
  assert.equal(stepLabelStride(100, 10), 5);
  assert.equal(stepLabelStride(100, 60), 1);
});

test("事件文案：中文、带压缩比，内核的英文理由被翻译", () => {
  assert.equal(eventLabel({ t: "start" }), "会话开始");
  assert.equal(eventLabel({ t: "reset" }), "历史被重置，从第一步重新记录");
  assert.equal(eventLabel({ t: "block", id: "b9", tier: 1, n: 42, was: 44180, tok: 5123 }), "生成 b9（T1）· 42 条消息 · 44,180 → 5,123 tok（−88%）");
  assert.equal(eventLabel({ t: "distill", id: "b12", tier: 2, kids: ["b7", "b8"], tok: 900 }), "蒸馏 b12（T2）· 2 个块合成一个 · 900 tok");
  assert.equal(eventLabel({ t: "expand", id: "b5" }), "展开 b5，原文回到上下文");
  assert.equal(eventLabel({ t: "nudge", tier: 1, reason: "T1 effective 50265 >= 50000, growth 29921" }), "内核提示压缩：T1 · 可压缩原文 50,265 ≥ 阈值 50,000，自上次提示以来增长 29,921");
  assert.equal(eventLabel({ t: "fold", what: "tool result Bash", orig: 1025 }), "折叠 Bash · 1,025 tok");
  assert.equal(eventLabel({ t: "delta", from: 100, to: 80 }), "较上一步 −20");
  assert.equal(eventLabel(null), "");
  assert.equal(eventLabel({ t: "mystery" }), "");
  assert.equal(shortName("tool result Read"), "Read");
  assert.equal(shortName(""), "");
});

test("内核 8 种提示理由的翻译", () => {
  assert.equal(nudgeText("mandatory-overdue T1 (attempt #2, pending 62000)"), "强制追打（第 2 次）：上轮未执行一级压缩，待压 62,000 tok");
  assert.equal(nudgeText("T1 effective 50484 >= pressure benefit 20000"), "上下文吃紧：可压缩原文 50,484 ≥ 压缩收益 20,000");
  assert.equal(nudgeText("T2 distill: pending 43229 >= pressure benefit 20000"), "上下文吃紧：待蒸馏 43,229 ≥ 压缩收益 20,000");
  assert.equal(nudgeText("pressure-no-benefit: max pending 12000 < 20000"), "已到压力线，但可压缩的只有 12,000（不到 20,000），压了不划算");
  assert.equal(nudgeText("T2 distill ready: 3 tier-1 blocks (43229 tokens)"), "3 个一级块够了（43,229 tok），可以蒸馏成二级块");
  assert.equal(nudgeText("T3 condense ready: 2 tier-2 blocks (9000 tokens)"), "2 个二级块够了（9,000 tok），可以凝练成三级块");
  assert.match(nudgeText("escalation-band T2 distill"), /^接近压力线，提前蒸馏成/);
  assert.equal(nudgeText("pressure-deferred-no-usage-sample"), "已到压力线，但还没有上游实报的 token 数，先不压");
  assert.equal(nudgeText("something new"), "something new");
  assert.equal(nudgeText(""), "达到了压缩条件");
  assert.equal(nudgeText(undefined), "达到了压缩条件");
});
