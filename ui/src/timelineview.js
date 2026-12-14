// 时间线视图：堆叠模式 / 范围 / 纵轴开关、逐步纵轴 DNA 堆叠图、固定步与锁定 DNA 块的完整拆分
import { h, clear, sigOf, catStyle } from "./dom.js";
import { fmtInt, fmtK, fmtSigned, fmtPct, fmtTime, fmtDur } from "./format.js";
import { CAT_LABEL, catTotals } from "./scale.js";
import { detailBody } from "./detail.js";
import { TimelineChart, dnaBlockTitle, eventLabel } from "./timeline.js";

export function createTimelineView(actions) {
  const chartHost = h("div", { class: "tl-host" });
  const stackBtns = segmented(
    [
      ["dna", "纵轴 DNA"],
      ["category", "按类别"],
    ],
    (v) => actions.set({ timelineStack: v, ...(v === "category" ? { pinnedBlockKey: null } : {}) }),
  );
  const rangeBtns = segmented(
    [
      ["all", "全部"],
      ["50", "最近 50"],
      ["20", "最近 20"],
    ],
    (v) => actions.set({ timelineRange: v === "all" ? "all" : Number(v) }),
  );
  const scaleBtns = segmented(
    [
      ["auto", "自适应"],
      ["limit", "对齐上限"],
    ],
    (v) => actions.set({ timelineScale: v }),
  );
  const stepDetail = h("div", { class: "step-detail", hidden: true });
  const detailBox = h("div", { class: "detail", hidden: true });
  const chart = new TimelineChart(chartHost, {
    onPin: (step, blockInfo) => actions.pinStep(step ? step.seq : null, blockInfo && blockInfo.entry ? blockInfo.entry.key : null),
  });

  const root = h(
    "section",
    { class: "tabview", id: "tab-timeline", role: "tabpanel", "aria-labelledby": "tabbtn-timeline", hidden: true },
    h(
      "section",
      { class: "card", "data-od-id": "ctx-timeline" },
      h(
        "div",
        { class: "toolbar" },
        h("h2", { text: "每一步的上下文" }),
        h("div", { class: "toolbar-group" }, h("span", { class: "toolbar-label", text: "堆叠" }), stackBtns.el),
        h("div", { class: "toolbar-group" }, h("span", { class: "toolbar-label", text: "范围" }), rangeBtns.el),
        h("div", { class: "toolbar-group" }, h("span", { class: "toolbar-label", text: "纵轴" }), scaleBtns.el),
      ),
      h("p", {
        class: "hint",
        text: "每根柱子默认自底向上按模型阅读顺序排列（纵轴 DNA）；鼠标移到任意 DNA 块上，会在所有柱子里同步高亮同一块的位置与跨步轨迹，明细显示在图表下方的读数区。点击可锁定该步与该块（↑/↓ 在柱内切换块，Esc 取消）。",
      }),
      chartHost,
      stepDetail,
    ),
    detailBox,
  );

  const sig = { data: "", opts: "", pinned: "", detail: "", theme: -1 };

  function update(s) {
    const snap = s.snap;
    if (sig.theme !== s.themeTick) {
      sig.theme = s.themeTick;
      sig.data = "";
      chart.invalidateTheme();
    }
    const steps = snap && Array.isArray(snap.timeline) ? snap.timeline : [];
    const dna = (snap && snap.timelineDna) || null;
    const dataKey = sigOf([steps, dna ? [dna.catalog.length, dna.steps.length] : null, snap && snap.limits]);
    if (dataKey !== sig.data) {
      sig.data = dataKey;
      chart.setData({ steps, dna, limits: (snap && snap.limits) || null });
      sig.opts = "";
      sig.pinned = "";
    }
    const stack = s.timelineStack === "category" ? "category" : "dna";
    const optsKey = stack + "|" + s.timelineRange + "|" + s.timelineScale;
    if (optsKey !== sig.opts) {
      sig.opts = optsKey;
      chart.setStackMode(stack);
      chart.setRange(s.timelineRange);
      chart.setScale(s.timelineScale);
      stackBtns.set(stack);
      rangeBtns.set(String(s.timelineRange));
      scaleBtns.set(s.timelineScale);
      sig.pinned = "";
    }
    const pinnedIdx = s.pinnedSeq == null ? -1 : steps.findIndex((x) => x.seq === s.pinnedSeq);
    const pinned = pinnedIdx >= 0 ? steps[pinnedIdx] : null;
    const lockedIdx = stack === "dna" && s.pinnedBlockKey ? chart.blockIndexOf(s.pinnedBlockKey) : -1;
    const pinnedKey = sigOf(pinned ? [pinned.seq, pinned.usage, lockedIdx, optsKey] : [null, lockedIdx]);
    if (pinnedKey !== sig.pinned) {
      sig.pinned = pinnedKey;
      chart.setPinned(pinnedIdx, lockedIdx);
      const blockInfo = pinnedIdx >= 0 && lockedIdx >= 0 ? chart.blockInfoFor(pinnedIdx, lockedIdx) : null;
      renderStep(pinned, snap, blockInfo);
    }
    const det = s.detail && s.detail.where === "timeline" ? s.detail : null;
    const detKey = sigOf([det, s.detailStack.length]);
    if (detKey !== sig.detail) {
      sig.detail = detKey;
      renderDetail(det, s.detailStack.length);
    }
  }

  function renderStep(step, snap, blockInfo) {
    clear(stepDetail);
    if (!step) {
      stepDetail.hidden = true;
      return;
    }
    stepDetail.hidden = false;
    const total = step.estTotal || 0;
    const usage = step.usage;
    const rows = catTotals(step.est || {});
    const events = ((snap && snap.events) || []).filter((e) => e.seq === step.seq);
    stepDetail.append(
      h(
        "div",
        { class: "step-head" },
        h("span", { class: "step-title", text: "第 " + step.seq + " 步" }),
        h("span", { class: "step-meta", text: fmtTime(step.at) + " · 请求耗时 " + fmtDur(step.ms) + " · " + fmtInt(step.msgs) + " 条消息" }),
        h("button", { class: "icon-btn", type: "button", title: "取消固定", "aria-label": "取消固定", onclick: () => actions.pinStep(null) }, "×"),
      ),
      blockInfo ? renderLockedBlock(step, blockInfo) : null,
      h(
        "div",
        { class: "step-stats" },
        stat("估算提示", fmtInt(total)),
        stat("实报输入", usage ? fmtInt(usage.input) : step.abandoned ? "这次请求没有返回" : "等待回填"),
        usage && total ? stat("实报 − 估算", fmtSigned(usage.input - total), true) : null,
        usage ? stat("实报输出", fmtInt(usage.output)) : null,
      ),
      rows.length
        ? h(
            "div",
            { class: "step-rows" },
            rows.map((r) =>
              h(
                "div",
                { class: "step-row" },
                h("span", { class: "sw", style: catStyle(r.cat) }),
                h("span", { class: "lbl", text: CAT_LABEL[r.cat] || r.cat }),
                h("span", { class: "bar", "aria-hidden": "true" }, h("i", { style: { width: (total > 0 ? (100 * r.v) / total : 0).toFixed(1) + "%", ...catStyle(r.cat) } })),
                h("span", { class: "num", text: fmtInt(r.v) + " · " + fmtPct(total > 0 ? r.v / total : 0) }),
              ),
            ),
          )
        : null,
      h(
        "div",
        { class: "step-facts" },
        fact("当时的摘要块", step.blocks),
        fact("视图里的折叠结果", step.folds),
        fact("这一步新折叠", step.ccr),
        fact("T1 可压缩", step.ops && step.ops.t1),
        fact("T2 待蒸馏", step.ops && step.ops.t2),
        fact("距上次提示的增长", step.growth),
      ),
      events.length ? h("ul", { class: "step-events" }, events.map((e) => h("li", { text: eventLabel(e) }))) : null,
    );
  }

  /** 渲染已锁定的 DNA 块摘要栏（含跨步对齐状态与原文/摘要块直达入口） */
  function renderLockedBlock(step, info) {
    const { entry, seg, stats } = info;
    const cat = seg ? seg.cat : entry.cat;
    const canOpen = !!(entry.blockId || entry.id);
    const kind = entry.blockId ? "block" : "message";
    const openId = entry.blockId || entry.id;
    let alignBadge = null;
    let spanText = "";
    if (stats) {
      spanText =
        stats.count === 1
          ? "仅出现在第 " + stats.firstSeq + " 步"
          : "跨第 " + stats.firstSeq + "–" + stats.lastSeq + " 步（共 " + stats.count + " 柱" + (stats.contiguous ? "" : "，含中断") + "）";
      if (stats.count > 1) {
        if (stats.offsetDrift === 0) alignBadge = h("span", { class: "dna-badge is-ok", text: "前缀对齐 ✓" });
        else if (stats.offsetDrift <= 200) alignBadge = h("span", { class: "dna-badge", text: "偏移 ±" + fmtInt(stats.offsetDrift) });
        else alignBadge = h("span", { class: "dna-badge is-warn", text: "位移 Δ " + fmtK(stats.offsetDrift) });
      }
    }
    const metaParts = [];
    if (seg) {
      metaParts.push("本步 " + fmtInt(seg.v) + " tok");
      metaParts.push("位于 " + fmtK(seg.startTok) + "–" + fmtK(seg.endTok));
    }
    if (seg && seg.folded && entry.orig) metaParts.push("原文 " + fmtInt(entry.orig) + " tok");
    if (stats && stats.hasFoldTransition) {
      metaParts.push("未折 " + stats.rawSteps + " 步 / 已折 " + stats.foldedSteps + " 步");
    }
    return h(
      "div",
      { class: "step-dna" },
      h(
        "div",
        { class: "step-dna-head" },
        h("span", { class: "sw", style: catStyle(cat) }),
        h("span", { class: "step-dna-title", text: dnaBlockTitle(entry, cat) }),
        alignBadge,
        h(
          "span",
          { class: "step-dna-actions" },
          canOpen
            ? h(
                "button",
                { class: "link-btn", type: "button", onclick: () => actions.openDetail("timeline", kind, openId) },
                entry.blockId ? "查看摘要块" : "查看原文",
              )
            : null,
          h("button", { class: "link-btn", type: "button", onclick: () => actions.pinStep(step.seq, null) }, "取消高亮"),
        ),
      ),
      h("div", { class: "step-dna-meta", text: [spanText, ...metaParts].filter(Boolean).join(" · ") }),
      entry.preview ? h("div", { class: "step-dna-preview", text: entry.preview }) : null,
    );
  }

  function renderDetail(det, stackDepth) {
    clear(detailBox);
    if (!det) {
      detailBox.hidden = true;
      return;
    }
    detailBox.hidden = false;
    detailBox.append(
      h(
        "div",
        { class: "detail-bar" },
        stackDepth > 0 ? h("button", { class: "link-btn", type: "button", onclick: () => actions.goBack() }, "← 返回上一级") : null,
        h("button", { class: "icon-btn", type: "button", title: "收起明细", "aria-label": "收起明细", onclick: () => actions.closeDetail() }, "×"),
      ),
      detailBody(det, actions),
    );
  }

  return { root, update, redraw: () => chart.draw() };
}

function segmented(options, onChange) {
  const btns = options.map(([value, label]) =>
    h("button", { class: "seg-btn", type: "button", role: "radio", "aria-checked": "false", onclick: () => onChange(value) }, label),
  );
  return {
    el: h("div", { class: "segmented", role: "radiogroup" }, ...btns),
    set(value) {
      options.forEach(([v], i) => btns[i].setAttribute("aria-checked", String(v) === value ? "true" : "false"));
    },
  };
}

function stat(label, value, signed) {
  return h("span", { class: "stat" }, h("span", { class: "k", text: label }), h("span", { class: "v" + (signed ? " is-signed" : ""), text: value }));
}

function fact(label, value) {
  if (value == null) return null;
  return h("span", { class: "fact" }, h("span", { class: "k", text: label }), h("span", { class: "v", text: fmtInt(value) }));
}
