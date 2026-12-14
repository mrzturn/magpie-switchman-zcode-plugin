// 总览：当前占用、类别组成、阅读顺序条带、内核状态、折叠块谱系
import { h, clear, sigOf, catStyle } from "./dom.js";
import { CAT_LABEL, catTotals } from "./scale.js";
import { fmtInt, fmtSigned, fmtK, fmtPct, fmtRel } from "./format.js";
import { StripChart, resetPalette } from "./strip.js";
import { detailBody } from "./detail.js";

const OTHER_CATS = new Set(["system", "tools"]);

export function createOverview(actions) {
  const num = h("span", { class: "num" });
  const title = h("h1", { class: "hero-num" }, num, h("span", { class: "unit", text: "tok" }));
  const side = h("div", { class: "hero-side" });
  const note = h("div", { class: "hero-note" });
  const track = h("div", { class: "usage-track", role: "img" });
  const usage = h("div", { class: "usage" }, track);
  const scale = h("div", { class: "usage-scale" });
  const legend = h("div", { class: "legend" });
  const insight = h("p", { class: "insight" });
  const stripHost = h("div", { class: "strip-host" });
  const stripEmpty = h("p", { class: "hint", hidden: true });
  const kernel = h("div", { class: "kv-list" });
  const blocks = h("div", { class: "block-list" });
  const detailHost = h("div", { class: "detail", hidden: true });
  const strip = new StripChart(stripHost, { onSelect: (item) => actions.openItem(item) });

  const root = h(
    "section",
    { class: "tabview", id: "tab-overview", role: "tabpanel", "aria-labelledby": "tabbtn-overview", hidden: true },
    h(
      "section",
      { class: "hero", "data-od-id": "ctx-hero" },
      h("div", { class: "hero-main" }, title, side),
      note,
      usage,
      scale,
    ),
    legend,
    insight,
    h(
      "section",
      { class: "card", "data-od-id": "ctx-strip" },
      h("h2", { text: "阅读顺序" }),
      h("p", { class: "hint", text: "模型这次看到的全部内容，从左到右就是它在提示里的顺序，每一段的宽度与 token 数成正比。点一段可以读到原文。" }),
      stripHost,
      stripEmpty,
    ),
    h(
      "div",
      { class: "cols" },
      h("section", { class: "card", "data-od-id": "ctx-kernel" }, h("h2", { text: "内核状态" }), h("p", { class: "hint", text: "压缩内核此刻的判断依据。" }), kernel),
      h(
        "section",
        { class: "card", "data-od-id": "ctx-blocks" },
        h("h2", { text: "折叠块" }),
        h("p", { class: "hint", text: "被摘要替换掉的范围。点开可以读到摘要全文，以及它盖住了哪些消息。" }),
        blocks,
      ),
    ),
    detailHost,
  );

  const sig = { hero: "", strip: "", kernel: "", blocks: "", detail: "", theme: -1 };

  function update(s) {
    const snap = s.snap;
    if (!snap) return;
    if (sig.theme !== s.themeTick) {
      sig.theme = s.themeTick;
      resetPalette();
      sig.hero = sig.strip = sig.kernel = sig.blocks = "";
      strip.draw();
    }
    const ctx = snap.context || {};
    const heroKey = JSON.stringify([ctx, snap.limits, snap.tokenCount, snap.tokenCountSource, snap.view && snap.view.counts, snap.blocks, snap.source]);
    if (heroKey !== sig.hero) {
      sig.hero = heroKey;
      renderHero(snap, ctx);
    }
    const stripKey = sigOf([snap.view, ctx.est && ctx.est.system, ctx.est && ctx.est.tools]);
    if (stripKey !== sig.strip) {
      sig.strip = stripKey;
      renderStrip(snap, ctx);
    }
    const kernelKey = sigOf([snap.decision, snap.limits, snap.tokenCountSource]);
    if (kernelKey !== sig.kernel) {
      sig.kernel = kernelKey;
      renderKernel(snap);
    }
    const blocksKey = sigOf([snap.blocks, openBlock(s)]);
    if (blocksKey !== sig.blocks) {
      sig.blocks = blocksKey;
      renderBlocks(snap, s);
    }
    const detailKey = sigOf(s.detail && s.detail.where === "overview" ? [s.detail.kind, s.detail.id, s.detail.status, canBack(s, "overview")] : null);
    if (detailKey !== sig.detail) {
      sig.detail = detailKey;
      renderDetail(s);
    }
  }

  function renderHero(snap, ctx) {
    const est = ctx.calibrated || ctx.est || {};
    const ratio = ctx.ratio;
    const total = ctx.calibrated && ratio ? Math.round(ctx.total * ratio) : ctx.total || 0;
    const limit = (snap.limits && snap.limits.limit) || 0;
    num.textContent = fmtInt(total);
    title.setAttribute("aria-label", "当前上下文 " + fmtInt(total) + " token" + (limit ? "，上限 " + fmtInt(limit) : ""));
    side.textContent = limit ? "/ " + fmtInt(limit) + " · " + fmtPct(total / limit) : "";
    note.textContent = noteText(ctx, (snap.view && snap.view.opaque) || 0);

    clear(track);
    const aria = [];
    for (const r of catTotals(est)) {
      track.append(h("span", { class: "usage-seg" + (r.cat === "folded" ? " is-folded" : ""), style: { flexGrow: String(r.v), ...catStyle(r.cat) } }));
      aria.push((CAT_LABEL[r.cat] || r.cat) + " " + fmtInt(r.v));
    }
    track.setAttribute("aria-label", "上下文组成：" + (aria.length ? aria.join("，") : "空") + (limit ? "；上限 " + fmtInt(limit) : ""));

    clear(scale);
    scale.append(h("span", { class: "scale-end", text: "0" }));
    const nudge = snap.limits && snap.limits.nudge;
    const emergency = snap.limits && snap.limits.emergency;
    if (nudge > 0 && limit) usage.append(mark(nudge, limit, "提示线 " + fmtK(nudge)));
    // 紧急线贴近右端，写文字会和「上限」撞在一起，只留刻度
    if (emergency > 0 && limit && emergency !== nudge) usage.append(mark(emergency, limit, emergency <= limit * 0.8 ? "紧急 " + fmtK(emergency) : "", "紧急线 " + fmtK(emergency)));
    scale.append(h("span", { class: "scale-end scale-right", text: limit ? "上限 " + fmtK(limit) : "" }));

    clear(legend);
    const rows = catTotals(est);
    if (!rows.length) legend.append(h("p", { class: "hint", text: "还没有可以统计的内容。" }));
    for (const r of rows) {
      legend.append(
        h(
          "div",
          { class: "legend-item" + (r.cat === "folded" ? " is-folded" : "") },
          h("span", { class: "sw", style: catStyle(r.cat) }),
          h("span", { class: "lbl", text: CAT_LABEL[r.cat] || r.cat, title: CAT_LABEL[r.cat] || r.cat }),
          h("span", { class: "num", text: fmtInt(r.v) }),
          h("span", { class: "pct", text: fmtPct(total > 0 ? r.v / total : 0) }),
        ),
      );
    }
    insight.textContent = insightText(snap, est, total);
  }

  function mark(v, limit, label, titleText) {
    return h(
      "span",
      { class: "scale-mark", style: { left: ((100 * v) / limit).toFixed(2) + "%" }, title: titleText || label || null, "aria-hidden": "true" },
      h("i"),
      h("b", { text: label }),
    );
  }

  function renderStrip(snap, ctx) {
    const view = snap.view;
    const ok = !!(view && Array.isArray(view.items) && view.items.length);
    stripHost.hidden = !ok;
    stripEmpty.hidden = ok;
    if (!ok) {
      stripEmpty.textContent = snap.source && snap.source.error ? "内核没有给出逐条统计：" + snap.source.error : "视图里还没有可以平铺的条目。";
      return;
    }
    const sys = (ctx.est && ctx.est.system) || 0;
    const tls = (ctx.est && ctx.est.tools) || 0;
    strip.setData({ fixed: [{ cat: "system", v: sys }, { cat: "tools", v: tls }], items: view.items, scaleTotal: sys + tls + (view.total || 0) });
  }

  function renderKernel(snap) {
    clear(kernel);
    const d = snap.decision || {};
    const b = d.breakdown || {};
    const thr = d.tierThresholds || {};
    const lim = snap.limits || {};
    kernel.append(
      kv("内核建议", d.shouldInject ? "压缩 T" + d.tier : "暂不压缩", d.reason || ""),
      meter("T1 可压缩原文", b.t1Eff, thr[1], "攒够阈值就能生成一级摘要块"),
      meter("T2 待蒸馏", b.t2Pen, thr[2], "一级摘要块攒够后合并成二级"),
      meter("T3 待凝练", b.t3Pen, thr[3], "二级摘要块攒够后再合并"),
      kv("自上次提示以来增长", fmtInt(d.growthSinceReference || 0) + " tok", "再增长 " + fmtInt(Math.max(0, (d.growthFloor || 0) - (d.growthSinceReference || 0))) + " tok 会再次提示"),
      kv("上下文占用", fmtPct(d.contextUsage || 0), "提示线 " + fmtK(lim.nudge) + " · 紧急线 " + fmtK(lim.emergency)),
      kv("总量口径", snap.tokenCountSource === "usage" ? "上游实报" : "本地估算", "类别明细由内核逐条估算"),
    );
  }

  function renderBlocks(snap, s) {
    clear(blocks);
    const list = snap.blocks || [];
    const thr = (snap.decision && snap.decision.tierThresholds) || {};
    if (!list.length) {
      blocks.append(h("p", { class: "empty-inline", text: "还没有摘要块。可压缩的原文攒够 " + fmtK(thr[1] || 0) + " token 后，内核会提示压缩。" }));
      return;
    }
    const byId = new Map(list.map((b) => [b.id, b]));
    const parentOf = (id) => list.find((x) => (x.kids || []).indexOf(id) >= 0);
    const kidIds = new Set();
    for (const b of list) for (const k of b.kids || []) kidIds.add(k);
    const order = (b) => parseInt(String(b.from || "m0").slice(1), 10) || 0;
    const active = list.filter((b) => b.active).sort((a, b) => order(a) - order(b));
    for (const b of active) {
      blocks.append(blockRow(b, s, null));
      for (const k of b.kids || []) {
        const kb = byId.get(k);
        if (kb) blocks.append(blockRow(kb, s, b.id));
      }
    }
    const orphans = list.filter((b) => !b.active && !kidIds.has(b.id)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (orphans.length) {
      blocks.append(h("div", { class: "block-group", text: "已展开或已停用" }));
      for (const b of orphans) blocks.append(blockRow(b, s, (parentOf(b.id) || {}).id || null));
    }
  }

  function blockRow(b, s, replacedBy) {
    const open = s.detail && s.detail.where === "overview" && s.detail.kind === "block" && s.detail.id === b.id;
    const was = b.was || 0;
    const tok = b.tok || 0;
    const pct = was > 0 ? fmtPct(1 - tok / was, 0) : "";
    const status = !b.active ? (replacedBy ? "已被 " + replacedBy + " 取代" : "已停用") : "";
    return h(
      "button",
      { class: "block-row" + (replacedBy ? " is-kid" : ""), type: "button", "aria-expanded": open ? "true" : "false", onclick: () => actions.openDetail("overview", "block", b.id) },
      h("span", { class: "tier tier-" + b.tier, text: "T" + b.tier }),
      h(
        "span",
        { class: "block-main" },
        h("span", { class: "block-title", text: b.id + " · " + (b.from || "?") + " – " + (b.to || "?") }),
        h("span", { class: "block-sub", text: b.n + " 条消息 · " + fmtInt(tok) + " tok" + (status ? " · " + status : "") }),
      ),
      h("span", { class: "block-time", text: fmtRel(b.createdAt, s.snap.now) }),
      h(
        "span",
        { class: "ratio" },
        h("span", { class: "ratio-text", text: fmtK(was) + " → " + fmtK(tok) }),
        h("span", { class: "ratio-bar" + (tok > was ? " is-grow" : "") }, h("i", { style: { width: (was > 0 ? Math.max(2, Math.min(100, (100 * tok) / was)) : 100) + "%" } })),
        h("span", { class: "ratio-pct", text: pct ? (tok > was ? "+" : "−") + pct : "" }),
      ),
    );
  }

  function renderDetail(s) {
    const d = s.detail;
    if (!d || d.where !== "overview") {
      detailHost.hidden = true;
      clear(detailHost);
      return;
    }
    detailHost.hidden = false;
    clear(detailHost);
    detailHost.append(
      h(
        "div",
        { class: "detail-bar" },
        canBack(s, "overview") ? h("button", { class: "link-btn", type: "button", onclick: () => actions.goBack() }, "← 返回上一级") : null,
        h("button", { class: "icon-btn", type: "button", title: "收起", "aria-label": "收起明细", onclick: () => actions.closeDetail() }, "×"),
      ),
      detailBody(d, actions),
    );
  }

  return { root, update, redraw: () => strip.draw() };
}

function canBack(s, where) {
  return (s.detailStack || []).some((d) => d.where === where);
}

function openBlock(s) {
  const d = s.detail;
  return d && d.where === "overview" && d.kind === "block" ? d.id + ":" + d.status : "";
}

function noteText(ctx, opaque) {
  const a = ctx.actual;
  if (!a || !a.input) return ctx.calibrated ? "按上游实报校准过的估算。" : "估算值，这个会话还没有上游实报可以用来校准。";
  const parts = ["上游实报 " + fmtInt(a.input) + " tok" + (a.seq != null ? "（第 " + a.seq + " 步）" : "（最近一次）")];
  if (ctx.ratio) parts.push("校准系数 " + ctx.ratio.toFixed(3));
  if (ctx.drift && Math.abs(ctx.drift) >= 1) parts.push("那一步估算与实报相差 " + fmtSigned(ctx.drift));
  // 图片、文档这类不透明块按字符量不出 token，实报会比估算高，说出来免得像估算错了
  if (opaque > 0 && ctx.drift > 0) parts.push("视图里有 " + opaque + " 个图片或媒体块，按字符估算不到它们的 token");
  parts.push("之后新增的内容为估算");
  return parts.join(" · ");
}

function insightText(snap, est, total) {
  const parts = [];
  let top = null;
  let topV = 0;
  for (const key of Object.keys(est)) {
    if (OTHER_CATS.has(key) || key === "folded") continue;
    if (est[key] > topV) {
      top = key;
      topV = est[key];
    }
  }
  if (top && total > 0) parts.push((CAT_LABEL[top] || top) + "占 " + fmtPct(topV / total));
  const summaries = (snap.view && snap.view.counts && snap.view.counts.summary) || 0;
  if (summaries && total > 0 && est.summary) parts.push("摘要块 " + summaries + " 条占 " + fmtPct(est.summary / total));
  const nudge = snap.limits && snap.limits.nudge;
  if (nudge) parts.push(total >= nudge ? "已超过提示线 " + fmtK(total - nudge) : "距提示线还有 " + fmtK(nudge - total));
  const kidIds = new Set();
  for (const b of snap.blocks || []) for (const k of b.kids || []) kidIds.add(k);
  const tops = (snap.blocks || []).filter((b) => b.active && !kidIds.has(b.id));
  if (tops.length) {
    const saved = tops.reduce((sum, b) => sum + Math.max(0, (b.was || 0) - (b.tok || 0)), 0);
    parts.push("累计压缩 " + tops.length + " 次，节省约 " + fmtK(saved) + " tok");
  }
  const folds = snap.source && snap.source.folds;
  if (folds && folds.total) parts.push("工具结果折叠 " + fmtInt(folds.total) + " 次");
  return parts.join(" · ");
}

function kv(k, v, sub) {
  return h(
    "div",
    { class: "kv" },
    h("span", { class: "k", text: k }),
    h("span", { class: "v", text: v }),
    sub ? h("span", { class: "sub", text: sub }) : null,
  );
}

function meter(k, v, threshold, sub) {
  const val = v || 0;
  const thr = threshold || 0;
  const pct = thr > 0 ? Math.min(100, (100 * val) / thr) : 0;
  return h(
    "div",
    { class: "kv" },
    h("span", { class: "k", text: k }),
    h("span", { class: "v", text: fmtInt(val) + " / " + fmtK(thr) }),
    h("span", { class: "meter" + (pct >= 100 ? " is-ready" : ""), "aria-hidden": "true" }, h("i", { style: { width: pct.toFixed(1) + "%" } })),
    sub ? h("span", { class: "sub", text: pct >= 100 ? "已达到阈值" : sub }) : null,
  );
}
