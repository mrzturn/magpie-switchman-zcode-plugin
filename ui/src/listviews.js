// 条目与事件两个标签：按阅读顺序逐条展开内容；按时间倒序看发生了什么
import { h, clear, sigOf, catStyle } from "./dom.js";
import { fmtInt, fmtK, fmtTime } from "./format.js";
import { CAT_LABEL } from "./scale.js";
import { detailBody } from "./detail.js";
import { eventLabel, shortName } from "./timeline.js";
import { icon } from "./icons.js";

const ITEM_FILTERS = [
  ["all", "全部"],
  ["summary", "摘要块"],
  ["reasoning", "推理"],
  ["toolCall", "工具调用"],
  ["toolResult", "工具结果"],
  ["folded", "已折叠"],
  ["user", "用户"],
  ["assistant", "助手"],
  ["meta", "压缩工具"],
  ["other", "其它"],
];
const OTHER_CATS = new Set(["system", "tools", "nudge", "other"]);
const PAGE = 150;

const EVENT_FILTERS = [
  ["all", "全部"],
  ["summary", "摘要块"],
  ["fold", "折叠"],
  ["nudge", "提示"],
  ["other", "其它"],
];
const EVENT_KIND = { block: "summary", distill: "summary", expand: "summary", fold: "fold", nudge: "nudge", start: "other", reset: "other" };

export function createItemsView(actions) {
  const search = h("input", {
    class: "search",
    type: "search",
    placeholder: "搜索引用、工具名或内容",
    "aria-label": "搜索条目",
    autocomplete: "off",
    oninput: () => actions.set({ itemQuery: search.value }),
  });
  const chips = chipRow(ITEM_FILTERS, (v) => actions.set({ itemFilter: v }));
  const count = h("span", { class: "list-count", role: "status" });
  const list = h("div", { class: "item-list", role: "list" });
  const more = h("button", { class: "link-btn", type: "button", hidden: true }, "显示更多");
  const root = h(
    "section",
    { class: "tabview", id: "tab-items", role: "tabpanel", "aria-labelledby": "tabbtn-items", hidden: true },
    h("section", { class: "card", "data-od-id": "ctx-items" }, h("div", { class: "toolbar toolbar-stack" }, search, chips.el), count, list, more),
  );

  const rows = new Map();
  const sig = { key: "", open: "", detail: "" };
  let shown = PAGE;
  let filtered = [];

  more.addEventListener("click", () => {
    shown += PAGE;
    renderRows();
  });

  function update(s) {
    chips.set(s.itemFilter);
    const items = s.snap && s.snap.view && Array.isArray(s.snap.view.items) ? s.snap.view.items : [];
    // 最新的排在最前；每行标着阅读顺序里的位置
    const ordered = items.slice().sort((a, b) => b.i - a.i);
    const q = (s.itemQuery || "").trim().toLowerCase();
    filtered = ordered.filter((it) => matchItem(it, s.itemFilter, q));
    const key = sigOf([filtered.map((it) => [it.id, it.tokens, it.preview, it.cat]), s.itemFilter, q]);
    if (key !== sig.key) {
      sig.key = key;
      shown = PAGE;
      renderRows(s);
    }
    const openKey = s.itemOpen || "";
    if (openKey !== sig.open) {
      const prev = sig.open;
      sig.open = openKey;
      if (openKey) {
        const idx = filtered.findIndex((it) => it.id === openKey);
        if (idx >= shown) {
          shown = idx + 1;
          renderRows(s);
        }
      }
      patchOpen(prev, s);
      patchOpen(openKey, s);
      if (openKey) {
        const r = rows.get(openKey);
        if (r) r.el.scrollIntoView({ block: "nearest" });
      }
    }
    const detailKey = s.itemOpen + "|" + (s.detail && s.detail.where === "items" ? s.detail.status + ":" + s.detail.kind + ":" + s.detail.id : "") + "|" + (s.detailStack || []).length;
    if (detailKey !== sig.detail) {
      sig.detail = detailKey;
      patchOpen(s.itemOpen, s);
    }
    count.textContent = filtered.length
      ? filtered.length + " 条" + (s.itemFilter !== "all" || q ? "（全部 " + fmtInt(items.length) + " 条）" : "")
      : "";
  }

  function renderRows(s) {
    clear(list);
    rows.clear();
    if (!filtered.length) {
      more.hidden = true;
      const items = s.snap.view.items;
      list.append(
        items.length
          ? h("div", { class: "state state-compact" }, h("p", { class: "state-title", text: "没有符合条件的条目" }), clearButton())
          : h(
              "div",
              { class: "state state-compact" },
              h("p", { class: "state-title", text: "视图里还没有条目" }),
              h("p", { class: "state-text", text: "这个会话再发出一次请求后，这里会按阅读顺序列出模型看到的每一段内容。" }),
            ),
      );
      return;
    }
    let maxTok = 0;
    for (const it of filtered) if (it.tokens > maxTok) maxTok = it.tokens;
    list.append(...filtered.slice(0, shown).map((it) => rowOf(it, s, maxTok)));
    more.hidden = filtered.length <= shown;
    more.textContent = "显示更多（还有 " + fmtInt(filtered.length - shown) + " 条）";
  }

  function rowOf(it, s, maxTok) {
    const open = s.itemOpen === it.id;
    const detail = h("div", { class: "item-detail", hidden: !open });
    const head = h(
      "button",
      { class: "item-head", type: "button", "aria-expanded": open ? "true" : "false", onclick: () => actions.openItem(it) },
      h("span", { class: "sw", style: catStyle(it.cat) }),
      h("span", { class: "ref", text: it.ref || "—" }),
      h("span", { class: "kind", text: kindOf(it) }),
      h("span", { class: "preview", text: it.preview || "" }),
      h("span", { class: "num", text: fmtInt(it.tokens) }),
    );
    const el = h(
      "div",
      { class: "item-row" + (open ? " is-open" : ""), role: "listitem", "data-cat": it.cat },
      head,
      h("span", { class: "item-bar", "aria-hidden": "true" }, h("i", { style: { width: (maxTok > 0 ? Math.max(1.5, (100 * it.tokens) / maxTok) : 0).toFixed(2) + "%", ...catStyle(it.cat) } })),
      detail,
    );
    rows.set(it.id, { el, head, detail, item: it });
    if (open) fillDetail(it, detail, s);
    return el;
  }

  function patchOpen(id, s) {
    const r = id && rows.get(id);
    if (!r) return;
    const open = s.itemOpen === id;
    r.el.classList.toggle("is-open", open);
    r.head.setAttribute("aria-expanded", open ? "true" : "false");
    r.detail.hidden = !open;
    if (open) fillDetail(r.item, r.detail, s);
    else clear(r.detail);
  }

  function fillDetail(it, container, s) {
    clear(container);
    const d = s.detail;
    const want = it.cat === "summary" ? it.blockId : it.id;
    if (!d || d.where !== "items" || d.id !== want) {
      container.append(h("div", { class: "state state-compact" }, h("p", { class: "state-text", text: "明细还没有载入。" })));
      return;
    }
    const canBack = (s.detailStack || []).some((x) => x.where === "items");
    container.append(
      h(
        "div",
        { class: "detail-bar" },
        canBack ? h("button", { class: "link-btn", type: "button", onclick: () => actions.goBack() }, "← 返回上一级") : null,
        h("button", { class: "icon-btn", type: "button", title: "收起", "aria-label": "收起明细", onclick: () => actions.closeDetail() }, "×"),
      ),
      detailBody(d, actions),
    );
  }

  function clearButton() {
    return h("button", { class: "link-btn", type: "button", onclick: () => actions.set({ itemFilter: "all", itemQuery: "" }) }, "清除筛选");
  }

  return { root, update };
}

export function createEventsView(actions) {
  const chips = chipRow(EVENT_FILTERS, (v) => actions.set({ eventFilter: v }));
  let foldOpen = false; // 工具结果折叠小节是否展开（跨刷新保留）
  let foldLimit = FOLD_ROWS;
  const list = h("ol", { class: "event-list" });
  const root = h(
    "section",
    { class: "tabview", id: "tab-events", role: "tabpanel", "aria-labelledby": "tabbtn-events", hidden: true },
    h(
      "section",
      { class: "card", "data-od-id": "ctx-events" },
      h("div", { class: "toolbar toolbar-stack" }, h("h2", { text: "发生了什么" }), chips.el),
      h("p", { class: "hint", text: "生成摘要块、蒸馏、展开、内核提示和重置逐条列出，最新的在最前；工具结果折叠次数多，收成一行，点开再看。" }),
      list,
    ),
  );
  const sig = { key: "" };

  function update(s) {
    chips.set(s.eventFilter);
    const snap = s.snap;
    const events = snap && Array.isArray(snap.events) ? snap.events : [];
    const key = sigOf([events, s.eventFilter]);
    if (key === sig.key) return;
    sig.key = key;
    render(events, s.eventFilter, snap);
  }

  function render(events, filter, snap) {
    clear(list);
    // 结构性事件逐条列出；工具结果折叠数量大，收成一个小节
    const structural = [];
    const foldEvents = [];
    for (const e of events) {
      if (!e || !e.t) continue;
      if (e.t === "fold") foldEvents.push(e);
      else structural.push(e);
    }
    const want = filter === "all" ? null : filter;
    list.append(...structural.filter((e) => !want || EVENT_KIND[e.t] === want).map((e) => eventRow(e)));
    if (!want || want === "fold") {
      const folds = (snap && snap.source && snap.source.folds) || null;
      const total = folds && folds.total > foldEvents.length ? folds.total : foldEvents.length;
      const section = foldSection(foldEvents, total, filter === "fold");
      if (section) list.append(section);
    }
    if (!list.childNodes.length) {
      list.append(
        h(
          "li",
          { class: "state state-compact" },
          h("p", { class: "state-title", text: events.length ? "没有这类事件" : "还没有事件" }),
          h("p", { class: "state-text", text: events.length ? "换一个筛选，或者等内核压缩一次再回来看。" : "内核第一次提示压缩、生成摘要块或折叠工具结果之后，都会记在这里。" }),
        ),
      );
      return;
    }
  }

  function eventRow(e, sub) {
    return h(
      "li",
      { class: "event-row" + (sub ? " is-sub" : ""), "data-kind": EVENT_KIND[e.t] || "other" },
      h("span", { class: "event-dot", "aria-hidden": "true" }),
      h("span", { class: "event-time", text: fmtTime(e.at) }),
      e.seq != null ? h("span", { class: "event-seq", text: "第 " + e.seq + " 步" }) : null,
      h("span", { class: "event-text", text: eventLabel(e) }),
      null,
    );
  }

  // 工具结果折叠合成一个小节：标题行给出次数与折掉的 token，点开按步列出
  function foldSection(foldEvents, total, forceOpen) {
    if (!foldEvents.length) return null;
    const groups = [];
    for (const e of foldEvents) {
      const g = groups[groups.length - 1];
      if (g && g.seq === e.seq) g.items.push(e);
      else groups.push({ seq: e.seq, at: e.at, items: [e] });
    }
    let tokens = 0;
    const tools = new Map();
    for (const e of foldEvents) {
      tokens += e.orig || 0;
      const name = shortName(e.what);
      if (name) tools.set(name, (tools.get(name) || 0) + 1);
    }
    const top = [...tools.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name, n]) => name + " ×" + n)
      .join("、");
    const sub = h("ul", { class: "event-sub", hidden: true });
    const more = h("button", {
      class: "link-btn",
      type: "button",
      onclick: () => {
        foldLimit += FOLD_ROWS;
        fill();
        sync();
      },
    });
    const btn = h(
      "button",
      {
        class: "event-row event-group",
        type: "button",
        "aria-expanded": "false",
        "data-kind": "fold",
        onclick: () => {
          foldOpen = !foldOpen;
          sync();
        },
      },
      h("span", { class: "event-dot", "aria-hidden": "true" }),
      h("span", { class: "event-time", text: fmtTime(foldEvents[0].at) }),
      h("span", { class: "event-seq", text: "第 " + foldEvents[0].seq + " 步" }),
      h("span", { class: "event-text", text: foldTitle(foldEvents.length, total, tokens, top) }),
      h("span", { class: "chev", "aria-hidden": "true" }, icon("chevron", 12)),
    );
    function fill() {
      clear(sub);
      sub.append(...groups.slice(0, foldLimit).map((g) => foldRow(g)));
    }
    function sync() {
      sub.hidden = !foldOpen;
      btn.setAttribute("aria-expanded", foldOpen ? "true" : "false");
      const rest = groups.length - foldLimit;
      more.hidden = !foldOpen || rest <= 0;
      more.textContent = "显示更早的 " + fmtInt(Math.min(rest, FOLD_ROWS)) + " 步（还有 " + fmtInt(rest) + " 步）";
    }
    if (forceOpen) foldOpen = true;
    fill();
    sync();
    return h("li", { class: "event-item" }, btn, sub, more);
  }

  function foldRow(group) {
    const names = new Map();
    let total = 0;
    for (const e of group.items) {
      total += e.orig || 0;
      const name = shortName(e.what);
      if (name) names.set(name, (names.get(name) || 0) + 1);
    }
    const tools = [...names.entries()].map(([name, n]) => name + (n > 1 ? " ×" + n : "")).join("、");
    return h(
      "li",
      { class: "event-row is-sub", "data-kind": "fold" },
      h("span", { class: "event-dot", "aria-hidden": "true" }),
      h("span", { class: "event-time", text: fmtTime(group.at) }),
      h("span", { class: "event-seq", text: "第 " + group.seq + " 步" }),
      h("span", { class: "event-text", text: "折叠了 " + group.items.length + " 条" + (tools ? "：" + tools : "") + " · 共 " + fmtInt(total) + " tok" }),
      null,
    );
  }

  return { root, update };
}

const FOLD_ROWS = 40; // 折叠小节每次展开的步数

function foldTitle(shown, total, tokens, top) {
  let text = "工具结果折叠 " + fmtInt(shown) + " 次";
  if (total > shown) text += "（共 " + fmtInt(total) + " 次，只留最近的）";
  text += " · 折掉 " + fmtInt(tokens) + " tok";
  if (top) text += " · " + top;
  return text;
}

function chipRow(options, onChange) {
  const btns = options.map(([value, label]) =>
    h("button", { class: "chip", type: "button", "aria-pressed": "false", onclick: () => onChange(value) }, label),
  );
  return {
    el: h("div", { class: "chips", role: "group", "aria-label": "筛选" }, ...btns),
    set(value) {
      options.forEach(([v], i) => btns[i].setAttribute("aria-pressed", v === value ? "true" : "false"));
    },
  };
}

function matchItem(it, filter, q) {
  if (filter !== "all" && !(filter === "other" ? OTHER_CATS.has(it.cat) : it.cat === filter)) return false;
  if (!q) return true;
  const hay = [it.ref, it.id, it.tool, it.preview].join(" ").toLowerCase();
  return hay.indexOf(q) >= 0;
}

function kindOf(it) {
  let text = CAT_LABEL[it.cat] || it.cat;
  if (it.cat === "other" && it.opaque) text += " · " + it.opaque; // 不透明块标出类型（图片、文档等）
  if (it.tool) text += " · " + it.tool;
  if (it.tier) text += " · T" + it.tier;
  if (it.inj) text += " · 含注入 " + fmtK(it.inj);
  return text;
}
