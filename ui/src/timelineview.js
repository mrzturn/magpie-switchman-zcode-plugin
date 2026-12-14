// 时间线视图：范围与纵轴开关、逐步堆叠图、固定下来的那一步的完整拆分
import { h, clear, sigOf, catStyle } from "./dom.js";
import { fmtInt, fmtSigned, fmtPct, fmtTime, fmtDur } from "./format.js";
import { CAT_LABEL, catTotals } from "./scale.js";
import { TimelineChart, eventLabel } from "./timeline.js";

export function createTimelineView(actions) {
  const chartHost = h("div", { class: "tl-host" });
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
  const chart = new TimelineChart(chartHost, { onPin: (step) => actions.pinStep(step ? step.seq : null) });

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
        h("div", { class: "toolbar-group" }, h("span", { class: "toolbar-label", text: "范围" }), rangeBtns.el),
        h("div", { class: "toolbar-group" }, h("span", { class: "toolbar-label", text: "纵轴" }), scaleBtns.el),
      ),
      h("p", { class: "hint", text: "每个完成的请求一根柱子，颜色与总览里的类别一致；折线是上游实报的提示大小。点一根柱子可以看这一步的完整拆分，再点一次或按 Esc 取消。" }),
      chartHost,
      stepDetail,
    ),
  );

  const sig = { data: "", range: "", pinned: "", theme: -1 };

  function update(s) {
    const snap = s.snap;
    if (sig.theme !== s.themeTick) {
      sig.theme = s.themeTick;
      sig.data = "";
      chart.draw();
    }
    const steps = snap && Array.isArray(snap.timeline) ? snap.timeline : [];
    const dataKey = sigOf([steps, snap && snap.limits]);
    if (dataKey !== sig.data) {
      sig.data = dataKey;
      chart.setData({ steps, limits: (snap && snap.limits) || null });
      sig.range = "";
    }
    const rangeKey = s.timelineRange + "|" + s.timelineScale;
    if (rangeKey !== sig.range) {
      sig.range = rangeKey;
      chart.setRange(s.timelineRange);
      chart.setScale(s.timelineScale);
      rangeBtns.set(String(s.timelineRange));
      scaleBtns.set(String(s.timelineScale));
    }
    const pinned = s.pinnedSeq == null ? null : steps.find((x) => x.seq === s.pinnedSeq) || null;
    const pinnedKey = sigOf(pinned ? [pinned.seq, pinned.usage] : null);
    if (pinnedKey !== sig.pinned) {
      sig.pinned = pinnedKey;
      chart.setPinned(pinned ? steps.indexOf(pinned) : -1);
      renderStep(pinned, snap);
    }
  }

  function renderStep(step, snap) {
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
