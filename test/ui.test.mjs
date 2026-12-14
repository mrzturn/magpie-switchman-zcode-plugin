import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { fmtInt, fmtSigned, fmtK, fmtPct, fmtRel, fmtDur, shortKey } from "../ui/src/format.js";
import { CAT_ORDER, catTotals, sumValues, stripSegments, segmentAt, niceScale, limitScale, niceCeil, ticks, barLayout, dnaBarLayout, dnaSegmentAt, dnaBlockStats, deltas, stepLabelStride } from "../ui/src/scale.js";
import { eventLabel, shortName, nudgeText, dnaBlockTitle, tipKind, TIP_IDLE_TEXT } from "../ui/src/timeline.js";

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

test("纵轴 DNA 布局、二分命中与跨柱同块统计（对齐 / 位移 / 折叠变化 / 中断）", () => {
  const catalog = [
    { key: "sys", cat: "system" },
    { key: "msg:u1", cat: "user", ref: "m00001" },
    { key: "msg:r1", cat: "toolResult", ref: "m00002", tool: "Read" },
    { key: "blk:b1", cat: "summary", blockId: "b1", tier: 1, ref: "m00001", to: "m00002" },
    { key: "msg:u2", cat: "user", ref: "m00003" },
  ];
  const steps = [
    { seq: 1, estTotal: 200, est: { system: 50, user: 50, toolResult: 100 }, usage: { input: 200 } },
    { seq: 2, estTotal: 150, est: { system: 50, user: 50, folded: 20, user2: 0 }, usage: { input: 150 } },
    { seq: 3, estTotal: 130, est: { system: 50, summary: 50, user: 30 } },
    { seq: 4, estTotal: 230, est: { system: 50, user: 80, toolResult: 100 } }, // 展开 b1 后 r1 重现
  ];
  // Step 1: sys(50), u1(50), r1(100)
  // Step 2: sys(50), u1(50), r1 folded(-3 => idx=2, 20), u2(30)
  // Step 3: sys(50), b1(50), u2(30)
  // Step 4: sys(50), u1(50), r1(100), u2(30)
  const dnaSteps = [
    [0, 50, 1, 50, 2, 100],
    [0, 50, 1, 50, -3, 20, 4, 30],
    [0, 50, 3, 50, 4, 30],
    [0, 50, 1, 50, 2, 100, 4, 30],
  ];

  // y0=0, y1=200, yMax=200 => 每 1 tok = 1px，自底向上堆叠
  const L = dnaBarLayout(steps, dnaSteps, catalog, 0, 200, 0, 200, 200);
  assert.equal(L.bars.length, 4);

  // Step 1 纵轴顺序：sys(200..150) → u1(150..100) → r1(100..0)
  const b0 = L.bars[0];
  assert.deepEqual(b0.segs.map((s) => [s.idx, s.cat, s.y1, s.y0]), [
    [0, "system", 200, 150],
    [1, "user", 150, 100],
    [2, "toolResult", 100, 0],
  ]);

  // 二分命中：底部 sys、中部 u1、顶部 r1；柱外（超过顶/低于底）返回 -1，不在空白区误命中
  assert.equal(dnaSegmentAt(b0.segs, 180), 0);
  assert.equal(dnaSegmentAt(b0.segs, 125), 1);
  assert.equal(dnaSegmentAt(b0.segs, 30), 2);
  assert.equal(dnaSegmentAt(b0.segs, 210), -1);
  assert.equal(dnaSegmentAt(b0.segs, -5), -1);
  assert.equal(dnaSegmentAt([], 100), -1);

  // Step 2 的负数编码 -3 解码为 idx=2 且 cat="folded"，并归入同一个 occByIdx.get(2)
  const r1Occs = L.occByIdx.get(2);
  assert.equal(r1Occs.length, 3);
  assert.deepEqual(r1Occs.map((o) => [o.barIdx, o.cat, o.folded, o.v]), [
    [0, "toolResult", false, 100],
    [1, "folded", true, 20],
    [3, "toolResult", false, 100],
  ]);

  // 跨步统计：sys 前缀 0 位移且连续
  const sysStats = dnaBlockStats(L.occByIdx.get(0), steps);
  assert.equal(sysStats.count, 4);
  assert.equal(sysStats.firstSeq, 1);
  assert.equal(sysStats.lastSeq, 4);
  assert.equal(sysStats.contiguous, true);
  assert.equal(sysStats.offsetDrift, 0);
  assert.equal(sysStats.hasFoldTransition, false);

  // r1 跨步统计：含折叠切换 + 因 b1 压缩后展开而不连续
  const r1Stats = dnaBlockStats(r1Occs, steps);
  assert.equal(r1Stats.count, 3);
  assert.equal(r1Stats.contiguous, false);
  assert.equal(r1Stats.hasFoldTransition, true);
  assert.equal(r1Stats.rawSteps, 2);
  assert.equal(r1Stats.foldedSteps, 1);

  // u2 在 step2(startTok=120)、step3(startTok=100)、step4(startTok=200) 发生明显位移 Δ=100
  const u2Stats = dnaBlockStats(L.occByIdx.get(4), steps);
  assert.equal(u2Stats.count, 3);
  assert.equal(u2Stats.contiguous, true);
  assert.equal(u2Stats.minOffset, 100);
  assert.equal(u2Stats.maxOffset, 200);
  assert.equal(u2Stats.offsetDrift, 100);
});

test("DNA 块短标题生成", () => {
  assert.equal(dnaBlockTitle({ key: "sys", cat: "system" }), "系统提示（固定前缀）");
  assert.equal(dnaBlockTitle({ key: "tools", cat: "tools" }), "工具声明（固定前缀）");
  assert.equal(dnaBlockTitle({ key: "nudge", cat: "nudge" }), "压缩提示（Nudge）");
  assert.equal(dnaBlockTitle({ key: "blk:b1", cat: "summary", blockId: "b1", tier: 2, ref: "m00001", to: "m00050" }), "摘要块 b1（T2 · m00001–m00050）");
  assert.equal(dnaBlockTitle({ key: "msg:1", cat: "toolResult", ref: "m00012", tool: "Read" }), "m00012 · 工具结果 · Read");
  assert.equal(dnaBlockTitle({ key: "msg:1", cat: "toolResult", ref: "m00012", what: "tool result Bash" }, "folded"), "m00012 · 已折叠结果 · Bash");
});

test("时间线停靠卡：没有悬停显示占位；纵轴 DNA 模式命中块显示块卡，其余显示步概览", () => {
  assert.equal(tipKind(-1, 10, true, true, -1), "idle");
  assert.equal(tipKind(0, 0, true, true, -1), "idle", "还没有数据");
  assert.equal(tipKind(10, 10, true, true, 3), "idle", "悬停的下标越界（数据刷新后）");
  assert.equal(tipKind(3, 10, false, true, 4), "idle", "画布还没画出几何信息");
  assert.equal(tipKind(3, 10, true, true, 4), "block");
  assert.equal(tipKind(3, 10, true, true, -1), "step", "停在柱子的空白处");
  assert.equal(tipKind(3, 10, true, false, 4), "step", "按类别堆叠时没有 DNA 块");
  assert.match(TIP_IDLE_TEXT, /柱子/);
});

test("时间线停靠卡：停靠样式写在浮动提示样式之后，并以常规文档流覆盖掉绝对定位（不遮挡图表）", () => {
  const css = fs.readFileSync(new URL("../ui/src/styles.css", import.meta.url), "utf8");
  const base = css.indexOf(".chart-tip {");
  const wide = css.indexOf(".chart-tip-wide {");
  const dock = css.indexOf(".chart-tip-dock {");
  assert.ok(base >= 0 && wide > base, "浮动提示的基础样式还在");
  assert.ok(dock > wide, "停靠规则要排在 .chart-tip / .chart-tip-wide 之后才能覆盖");
  const rule = css.slice(dock, css.indexOf("}", dock));
  assert.match(rule, /position:\s*static/, "常规文档流，不浮在画布上");
  assert.match(rule, /height:\s*clamp\(/, "高度固定，悬停切换时下方内容不抖动");
  assert.match(rule, /overflow:\s*auto/, "放不下的内容在卡内滚动");
  // 没有悬停时占位提示居中：渲染分支负责切修饰类，样式负责居中
  const idleRule = css.indexOf(".chart-tip-dock.is-idle {");
  assert.ok(idleRule > dock, "占位态的修饰规则要排在停靠规则之后");
  assert.match(css.slice(idleRule, css.indexOf("}", idleRule)), /place-items:\s*center/);
  const chartSrc = fs.readFileSync(new URL("../ui/src/timeline.js", import.meta.url), "utf8");
  assert.match(chartSrc, /classList\.toggle\("is-idle", kind === "idle"\)/, "渲染停靠卡时要同步占位修饰类");
  // 概览页色带的提示仍是跟随指针的浮动卡，基础样式不能被改掉
  assert.match(css.slice(base, css.indexOf("}", base)), /position:\s*absolute/);
});
