// 面板入口：连接宿主、取数、轮询版本、把状态分发给各视图
import { App } from "@modelcontextprotocol/ext-apps";
import { h, clear, sigOf } from "./dom.js";
import { icon } from "./icons.js";
import { createStore } from "./store.js";
import { applyHostContext } from "./theme.js";
import { createData, readPreview, withTimeout } from "./data.js";
import { createOverview } from "./overview.js";
import { createTimelineView } from "./timelineview.js";
import { createItemsView, createEventsView } from "./listviews.js";
import { fmtInt, fmtTime, fmtRel, shortKey } from "./format.js";

const TABS = [
  ["overview", "总览"],
  ["timeline", "时间线"],
  ["items", "条目"],
  ["events", "事件"],
];
const POLL_MS = 1500;
const CONNECT_MS = 3000;
const MAX_FAILURES = 3;
const VERSION = typeof __PANEL_VERSION__ === "undefined" ? "dev" : __PANEL_VERSION__;

const store = createStore({
  phase: "loading",
  error: "",
  tab: "overview",
  key: null,
  sessions: [],
  snap: null,
  bind: null,
  live: false,
  paused: false,
  now: Date.now(),
  itemFilter: "all",
  itemQuery: "",
  itemOpen: null,
  timelineRange: "all",
  timelineScale: "auto",
  timelineStack: "dna",
  pinnedSeq: null,
  pinnedBlockKey: null,
  eventFilter: "all",
  detail: null,
  detailStack: [],
  themeTick: 0,
  notice: "",
  menuOpen: false,
});

let data = null;
let stampSeen = null;
let failures = 0;
let inFlight = false;
let timer = 0;

const actions = {
  set(patch) {
    store.set(patch);
  },
  selectSession(key) {
    stampSeen = null;
    data && data.invalidate();
    store.set({ key, snap: null, detail: null, detailStack: [], itemOpen: null, pinnedSeq: null, pinnedBlockKey: null, itemQuery: "", phase: "loading", menuOpen: false });
    refresh(true);
  },
  openItem(item) {
    const s = store.get();
    if (s.tab === "items" && s.itemOpen === item.id) {
      actions.closeDetail();
      return;
    }
    const kind = item.cat === "summary" ? "block" : "message";
    const id = kind === "block" ? item.blockId : item.id;
    store.set({ tab: "items", itemFilter: "all", itemQuery: "", itemOpen: item.id, detail: { where: "items", kind, id, status: "loading" }, detailStack: [] });
    loadDetail("items", kind, id);
  },
  openDetail(where, kind, id) {
    const s = store.get();
    const cur = s.detail;
    const stack = cur && cur.where === where && cur.status === "ready" ? [...s.detailStack, cur] : s.detailStack;
    store.set({ detail: { where, kind, id, status: "loading" }, detailStack: stack });
    loadDetail(where, kind, id);
  },
  goBack() {
    const s = store.get();
    const prev = s.detailStack[s.detailStack.length - 1];
    if (!prev) return;
    store.set({ detail: prev, detailStack: s.detailStack.slice(0, -1) });
  },
  closeDetail() {
    const s = store.get();
    const where = s.detail && s.detail.where;
    store.set({ detail: null, detailStack: [], itemOpen: where === "items" ? null : s.itemOpen });
  },
  pinStep(seq, blockKey = null) {
    const s = store.get();
    const patch = { pinnedSeq: seq, pinnedBlockKey: seq == null ? null : blockKey };
    if (seq == null && s.detail && s.detail.where === "timeline") {
      patch.detail = null;
      patch.detailStack = [];
    }
    store.set(patch);
  },
  toggleMenu(force) {
    store.set({ menuOpen: typeof force === "boolean" ? force : !store.get().menuOpen });
  },
  retry() {
    failures = 0;
    stampSeen = null;
    store.set({ phase: store.get().snap ? "ready" : "loading", error: "", notice: "" });
    refresh(true);
  },
};

const overview = createOverview(actions);
const timeline = createTimelineView(actions);
const items = createItemsView(actions);
const events = createEventsView(actions);
const views = { overview, timeline, items, events };

const statusChip = h("span", { class: "status-chip", "aria-hidden": "true" });
const sessionLabel = h("span", { class: "session-label", text: "选择会话" });
const sessionBtn = h("button", { class: "session-btn", type: "button", title: "切换会话", "aria-haspopup": "listbox", "aria-expanded": "false", onclick: () => actions.toggleMenu() }, sessionLabel, icon("chevron", 14));
const sessionMenu = h("div", { class: "session-menu", role: "listbox", "aria-label": "会话", hidden: true });
const titleMeta = h("span", { class: "title-meta" });
const tabsEl = h(
  "div",
  { class: "tabs", role: "tablist", "aria-label": "视图" },
  ...TABS.map(([id, label], i) =>
    h("button", { class: "tab-btn", type: "button", role: "tab", id: "tabbtn-" + id, "aria-controls": "tab-" + id, "aria-selected": i === 0 ? "true" : "false", tabindex: i === 0 ? 0 : -1, onclick: () => actions.set({ tab: id, menuOpen: false }) }, label),
  ),
);
const liveText = h("span", { class: "sr-only", role: "status" });
const stateHost = h("div", { class: "state-host" });
const viewHost = h("div", { class: "views" }, ...TABS.map(([id]) => views[id].root));
const noticeEl = h("div", { class: "notice", role: "alert", hidden: true });
const footer = h("footer", { class: "foot", text: "Switchman 面板 " + VERSION + " · 数据来自网关落盘的每步明细与内核逐条估算" });

document.getElementById("app").append(
  h(
    "header",
    { class: "topbar" },
    h("div", { class: "topbar-row" }, h("span", { class: "brand", text: "上下文 DNA" }), titleMeta, h("div", { class: "topbar-actions" }, statusChip, sessionBtn)),
    sessionMenu,
    tabsEl,
  ),
  liveText,
  noticeEl,
  stateHost,
  viewHost,
  footer,
);

tabsEl.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const idx = TABS.findIndex(([id]) => id === store.get().tab);
  const next = (idx + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
  actions.set({ tab: TABS[next][0] });
  document.getElementById("tabbtn-" + TABS[next][0]).focus();
  e.preventDefault();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const s = store.get();
  if (s.menuOpen) actions.toggleMenu(false);
  else if (s.detail) actions.closeDetail();
  else if (s.pinnedSeq != null || s.pinnedBlockKey != null) actions.pinStep(null);
});

document.addEventListener("click", (e) => {
  if (store.get().menuOpen && !sessionMenu.contains(e.target) && !sessionBtn.contains(e.target)) actions.toggleMenu(false);
});

document.addEventListener("visibilitychange", () => {
  const hidden = document.hidden;
  store.set({ paused: hidden });
  if (!hidden) refresh(true);
});

store.subscribe(render);
render(); // 先画一次：读取超过 300ms 时骨架才会按时淡入（否则在第一次 store.set 之前一直是空白）

function render() {
  const s = store.get();
  const snap = s.snap;
  statusChip.textContent = s.phase === "ready" ? (s.paused ? "已暂停" : s.live ? "实时 · " + fmtTime(s.now) : "同步中…") : "";
  statusChip.className = "status-chip" + (s.phase === "ready" && s.live && !s.paused ? " is-live" : "");
  titleMeta.textContent = snap ? [snap.session.model, snap.session.protocol].filter(Boolean).join(" · ") : "";
  sessionLabel.textContent = s.key ? "会话 " + shortKey(s.key) : "选择会话";
  sessionBtn.setAttribute("aria-expanded", s.menuOpen ? "true" : "false");
  sessionMenu.hidden = !s.menuOpen;
  if (s.menuOpen) renderMenu(s);
  for (const [id] of TABS) {
    const on = id === s.tab;
    const btn = document.getElementById("tabbtn-" + id);
    btn.setAttribute("aria-selected", on ? "true" : "false");
    btn.tabIndex = on ? 0 : -1;
    btn.classList.toggle("is-active", on);
    views[id].root.hidden = true;
  }
  if (s.phase === "ready" && snap) {
    stateHost.hidden = true;
    viewHost.hidden = false;
    const view = views[s.tab] || views.overview;
    view.root.hidden = false;
    view.update(s);
  } else {
    viewHost.hidden = true;
    stateHost.hidden = false;
    renderState(s);
  }
  const live = s.phase === "ready" ? "面板已就绪" : s.phase === "empty" ? "没有可显示的会话" : s.phase === "error" ? "读取会话数据失败" : "";
  if (live && liveText.textContent !== live) liveText.textContent = live;
  noticeEl.hidden = !s.notice;
  noticeEl.textContent = s.notice;
}

let menuKey = "";
function renderMenu(s) {
  const key = sigOf([s.key, s.sessions]);
  if (key === menuKey) return;
  menuKey = key;
  clear(sessionMenu);
  if (!s.sessions.length) {
    sessionMenu.append(h("div", { class: "session-empty", text: "还没有会话" }));
    return;
  }
  sessionMenu.append(
    ...s.sessions.map((it) =>
      h(
        "button",
        { class: "session-item" + (it.key === s.key ? " is-current" : ""), type: "button", role: "option", "aria-selected": it.key === s.key ? "true" : "false", onclick: () => actions.selectSession(it.key) },
        h("span", { class: "session-key", text: shortKey(it.key) }),
        h("span", { class: "session-model", text: [it.model, it.turns ? fmtInt(it.turns) + " 步" : "无明细"].join(" · ") }),
        h("span", { class: "session-time", text: it.at ? fmtRel(it.at, s.now) : "" }),
      ),
    ),
  );
}

function renderState(s) {
  clear(stateHost);
  if (s.phase === "loading") {
    stateHost.append(
      h("span", { class: "sr-only", role: "status", text: "正在读取会话数据" }),
      h("div", { class: "skeleton", "aria-hidden": "true" }, h("div", { class: "sk sk-title" }), h("div", { class: "sk sk-bar" }), h("div", { class: "sk sk-block" })),
    );
    return;
  }
  if (s.phase === "empty") {
    stateHost.append(
      stateCard(
        "还没有可显示的会话",
        "网关会为每个经过它的会话落一份上下文明细，目前一份都没找到。常见原因：网关还没启用，或者这个会话还没发出过请求。",
        [
          h("li", { text: "确认 magpie 里启用了 Switchman 网关插件，并且 ZCode 的请求走的是这个网关。" }),
          h("li", { text: "在会话里发一条消息，让它至少经过网关一次。" }),
        ],
        h("button", { class: "btn", type: "button", onclick: () => actions.retry() }, icon("refresh", 14), "重新检查"),
      ),
    );
    return;
  }
  const known = knownFailure(s.error);
  stateHost.append(
    stateCard(
      known.title,
      known.text,
      [
        h("li", { text: "在会话里发一条消息，让它至少经过网关一次，再点「重试」。" }),
        h("li", { text: "确认 magpie 里启用了 Switchman 网关插件，并且 ZCode 的请求走的是这个网关。" }),
      ],
      h("button", { class: "btn", type: "button", onclick: () => actions.retry() }, icon("refresh", 14), "重试"),
    ),
  );
}

// 把服务端已知的几句话翻成「发生了什么、为什么」；认不出的原样给出原因
function knownFailure(message) {
  const m = String(message || "");
  if (/nothing has been written/i.test(m)) {
    return { title: "这个会话还没有经过网关", text: "网关还没为当前会话落盘任何上下文明细，面板暂时无数据可画。" };
  }
  if (/kernel is not published/i.test(m)) {
    return { title: "压缩内核还没发布", text: "网关会在第一次请求时把内核发布到数据目录，现在还没找到它。" };
  }
  return { title: "读取会话数据失败", text: m + "。面板靠 ZCode 把读取请求转给插件服务，这一步没成功。" };
}

function stateCard(title, text, steps, action) {
  return h(
    "div",
    { class: "state", role: "alert" },
    h("div", { class: "state-icon", "aria-hidden": "true" }, icon("warning", 20)),
    h("h2", { class: "state-title", text: title }),
    h("p", { class: "state-text", text }),
    h("ol", { class: "state-steps" }, ...steps),
    h("div", { class: "state-actions" }, action),
  );
}

async function loadDetail(where, kind, id) {
  if (!data) return;
  const key = store.get().key;
  try {
    const out = kind === "block" ? await data.block(key, id) : await data.message(key, id);
    const s = store.get();
    if (s.detail && s.detail.where === where && s.detail.kind === kind && s.detail.id === id) store.set({ detail: { where, kind, id, status: "ready", data: out } });
  } catch (e) {
    const s = store.get();
    if (s.detail && s.detail.where === where && s.detail.kind === kind && s.detail.id === id) store.set({ detail: { where, kind, id, status: "error", error: e && e.message ? e.message : String(e) } });
  }
}

async function refresh(full) {
  if (!data || inFlight) return;
  inFlight = true;
  try {
    if (full || !store.get().key) {
      const out = await data.sessions();
      const cur = store.get().key;
      const key = cur && out.sessions.some((it) => it.key === cur) ? cur : out.sessions.length ? out.sessions[0].key : null;
      store.set({ sessions: out.sessions, bind: out.bound, key });
      if (!key) {
        store.set({ phase: "empty", snap: null, live: false });
        return;
      }
      if (key !== cur) {
        stampSeen = null;
        store.set({ snap: null, detail: null, detailStack: [], itemOpen: null, pinnedSeq: null });
      }
    }
    const key = store.get().key;
    if (!key) return;
    const v = await data.version(key);
    if (!v || v.stamp !== stampSeen) {
      stampSeen = v ? v.stamp : null;
      const snap = await data.state(key);
      store.set({ snap, phase: "ready", error: "", notice: "", now: (snap && snap.now) || Date.now() });
    }
    failures = 0;
    store.set({ live: true });
  } catch (e) {
    failures += 1;
    const message = e && e.message ? e.message : String(e);
    // 留一份带调用栈的记录，方便在宿主的开发者工具里定位
    console.error("[switchman-panel] 读取会话数据失败", e && e.stack ? e.stack : e);
    const s = store.get();
    if (!s.snap) store.set({ phase: "error", error: message, live: false });
    else if (failures >= MAX_FAILURES) store.set({ notice: "数据刷新失败：" + message, live: false });
  } finally {
    inFlight = false;
  }
}

function tick() {
  if (document.hidden) return;
  store.set({ now: Date.now() });
  refresh(false);
}

// 预览页（scripts/preview.mjs 生成）用 ?tab= 与 ?theme= 定格某个画面，方便逐屏截图核对
function applyPreviewParams() {
  const q = new URLSearchParams(location.search);
  const tab = q.get("tab");
  const theme = q.get("theme");
  if (theme === "dark" || theme === "light") applyHostContext({ theme });
  if (TABS.some(([id]) => id === tab)) store.set({ tab });
}

async function boot() {
  const preview = readPreview();
  if (preview) applyPreviewParams();
  let app = null;
  if (!preview) {
    app = new App({ name: "switchman-panel", version: VERSION }, {});
    app.onhostcontextchanged = (ctx) => {
      applyHostContext(ctx);
      store.set({ themeTick: store.get().themeTick + 1 });
    };
    let failure = null;
    try {
      await withTimeout(app.connect(), CONNECT_MS, "连接宿主");
    } catch (e) {
      failure = e;
    }
    try {
      applyHostContext(await app.getHostContext());
    } catch (e) {
      // 宿主没给主题就沿用系统配色
    }
    if (failure) {
      stateHost.hidden = false;
      clear(stateHost);
      stateHost.append(
        stateCard(
          "无法连接到 ZCode 宿主",
          "面板要靠宿主转发才能读到会话数据，这次没连上（" + (failure.message || failure) + "）。",
          [h("li", { text: "关闭面板后从会话侧栏重新打开。" }), h("li", { text: "问题还在的话，重启 ZCode 后再试。" })],
          h("button", { class: "btn", type: "button", onclick: () => location.reload() }, icon("refresh", 14), "重新加载"),
        ),
      );
      return;
    }
  }
  data = createData({ app, preview });
  // 预览页用 ?state=loading / error 定格加载骨架和出错卡（只影响预览，不启动轮询）
  const forced = preview ? new URLSearchParams(location.search).get("state") : null;
  if (forced === "loading") return;
  await refresh(true);
  if (forced === "error") {
    store.set({ phase: "error", snap: null, live: false, error: "switchman: kernel is not published" });
    return;
  }
  if (preview) applyPreviewState();
  timer = setInterval(tick, POLL_MS);
}

// 预览页再支持 ?pin=<步号>（时间线里固定某一步）、?scale=limit（纵轴对齐上限）与 ?open=<条目 id>（条目里展开某一条），用来定格交互之后的状态
function applyPreviewState() {
  const q = new URLSearchParams(location.search);
  const s = store.get();
  const pin = Number(q.get("pin"));
  if (pin > 0 && s.snap && s.snap.timeline.some((t) => t.seq === pin)) actions.pinStep(pin);
  if (q.get("scale") === "limit") actions.set({ timelineScale: "limit" });
  const open = q.get("open");
  const item = open && s.snap ? s.snap.view.items.find((it) => it.id === open) : null;
  if (item) actions.openItem(item);
}

boot();
