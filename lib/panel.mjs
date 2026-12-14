// 面板数据层：决定读哪个会话，把会话文件投影成面板要的 JSON。MCP 服务只管协议，不直接碰文件。
//
// 会话绑定：ZCode 在工具调用的 _meta 里盖了会话 id，这里记住最近一次见到的；
// 资源请求如果没带会话 id，就用它；再不行退到最近活跃的会话（面板跟着当前会话走，通常就是它）。
// 显式指定 key 的请求必须命中会话清单，杜绝拼路径。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NOT_PUBLISHED, sessionIdOf } from "./handle.mjs";
import { loadKernel as loadKernelDefault, sessionsRoot, under } from "./kernel.mjs";
import { listSessions } from "./sessions.mjs";
import { NO_GATEWAY, makeSessionIo } from "./session.mjs";
import { buildSnapshot, blockDetail, messageDetail } from "./snapshot.mjs";
import { TURNS_FILE, readTurns } from "./turns.mjs";

export const PANEL_URI = "ui://switchman/panel.html";
export const SESSIONS_URI = "ui://switchman/sessions.json";
export const VERSION_URI = "ui://switchman/version.json";
export const STATE_URI = "ui://switchman/state.json";
export const HTML_MIME = "text/html;profile=mcp-app";
export const JSON_MIME = "application/json";

// 资源 URI → 面板动作。key / id 只放行安全字符，别的一律不当路由。
const KEY = "([A-Za-z0-9][A-Za-z0-9_-]{0,127})";
const ID = "([A-Za-z0-9][A-Za-z0-9_]{0,99})";
const ROUTES = [
  [/^ui:\/\/switchman\/sessions\.json$/, () => ({ what: "sessions" })],
  [/^ui:\/\/switchman\/version\.json$/, () => ({ what: "version", key: null })],
  [new RegExp("^ui://switchman/version/" + KEY + "\\.json$"), (m) => ({ what: "version", key: m[1] })],
  [/^ui:\/\/switchman\/state\.json$/, () => ({ what: "state", key: null })],
  [new RegExp("^ui://switchman/state/" + KEY + "\\.json$"), (m) => ({ what: "state", key: m[1] })],
  [/^ui:\/\/switchman\/message\/([^/]+)\/([A-Za-z0-9][A-Za-z0-9_]{0,99})\.json$/, (m) => ({ what: "message", key: m[1], id: m[2] })],
  [new RegExp("^ui://switchman/block/" + KEY + "/" + ID + "\\.json$"), (m) => ({ what: "block", key: m[1], id: m[2] })],
];

/** 资源 URI 属于哪条路由；不认识返回 null */
export function routeOf(uri) {
  const u = String(uri || "");
  for (const [re, make] of ROUTES) {
    const m = u.match(re);
    if (m) return make(m);
  }
  return null;
}

// 面板资源的元信息：不要宿主再包一层边框；页面需要 wasm/eval 级别的 CSP 才能跑打包产物
export const PANEL_META = { ui: { prefersBorder: false }, "zcode/csp": { wasmUnsafeEval: true } };

export function createPanel(deps) {
  const d = deps || {};
  const loadKernel = d.loadKernel || loadKernelDefault;
  const io = d.readSession ? null : makeSessionIo();
  const readSession = d.readSession || ((key, kernel) => io.readSession(key, kernel));
  const list = d.list || listSessions;
  const read = d.readTurns || readTurns;
  const build = d.build || buildSnapshot;
  const now = d.now || (() => Date.now());
  const rootOf = d.sessionsRoot || sessionsRoot;
  const panelFile = d.panelFile || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ui", "panel.html");
  const cache = new Map();
  let boundSession = null;

  function dirOf(key) {
    const root = rootOf();
    return under(root, path.join(root, key));
  }

  // 会话文件的变化标记：任何一个文件的大小或修改时间变了，快照就要重算
  function stampOf(dir) {
    let stamp = "";
    for (const name of ["state.json", "meta.json", "usage.json", TURNS_FILE]) {
      try {
        const st = fs.statSync(path.join(dir, name));
        stamp += name + ":" + st.size + ":" + Math.floor(st.mtimeMs) + ";";
      } catch (e) {
        stamp += name + ":0;";
      }
    }
    return stamp;
  }

  /** 记住这次请求所属的会话（来自 _meta 或参数）；返回会话 id 或 null */
  function remember(meta, params) {
    const sid = sessionIdOf(meta, params);
    if (sid) boundSession = sid;
    return sid;
  }

  async function bind(want) {
    const sessions = list();
    if (want) {
      return sessions.some((s) => s.key === want)
        ? { key: want, how: "explicit", sessions }
        : { error: "unknown session: " + want };
    }
    if (boundSession) {
      const kernel = await loadKernel();
      const key = kernel ? kernel.sessionKeyOf(boundSession) : null;
      if (sessions.some((s) => s.key === key)) return { key, how: "session", sessions };
    }
    if (sessions.length > 0) return { key: sessions[0].key, how: "newest", sessions };
    return { error: NO_GATEWAY };
  }

  async function load(want) {
    const b = await bind(want);
    if (b.error) return b;
    const kernel = await loadKernel();
    if (!kernel) return { error: NOT_PUBLISHED };
    const dir = dirOf(b.key);
    let sess = null;
    try {
      sess = readSession(b.key, kernel);
    } catch (e) {
      return { error: "session read failed: " + (e && e.message ? e.message : String(e)) };
    }
    if (!sess || sess.error) return { error: (sess && sess.error) || NO_GATEWAY };
    return { key: b.key, how: b.how, kernel, dir, sess };
  }

  /** 便宜的变化标记：页面轮询它，变了再取完整快照 */
  async function version(want) {
    const l = await load(want);
    if (l.error) return { ok: false, error: l.error };
    return { ok: true, data: { v: 1, key: l.key, bind: l.how, stamp: stampOf(l.dir) } };
  }

  async function snapshot(want) {
    const l = await load(want);
    if (l.error) return { ok: false, error: l.error };
    const stamp = stampOf(l.dir);
    const hit = cache.get(l.key);
    if (hit && hit.stamp === stamp) return { ok: true, data: hit.snap };
    const t = read(l.dir);
    let snap;
    try {
      snap = build({
        kernel: l.kernel,
        sess: l.sess,
        turns: t.turns,
        key: l.key,
        partial: t.partial,
        now: now(),
      });
    } catch (e) {
      return { ok: false, error: "snapshot failed: " + (e && e.message ? e.message : String(e)) };
    }
    snap.bind = l.how;
    snap.stamp = stamp;
    cache.set(l.key, { stamp, snap });
    while (cache.size > 4) cache.delete(cache.keys().next().value);
    return { ok: true, data: snap };
  }

  async function sessions() {
    return { ok: true, data: { v: 1, now: now(), sessions: list(), bound: boundSession } };
  }

  async function message(want, id) {
    const l = await load(want);
    if (l.error) return { ok: false, error: l.error };
    const detail = messageDetail(l.sess, l.kernel, String(id));
    return detail ? { ok: true, data: detail } : { ok: false, error: "unknown message: " + id };
  }

  async function block(want, id) {
    const l = await load(want);
    if (l.error) return { ok: false, error: l.error };
    const detail = blockDetail(l.sess, String(id));
    return detail ? { ok: true, data: detail } : { ok: false, error: "unknown block: " + id };
  }

  /** 面板页面（MCP App）的 HTML */
  function panel() {
    try {
      return { ok: true, data: fs.readFileSync(panelFile, "utf8") };
    } catch (e) {
      return { ok: false, error: "ui/panel.html is missing — run npm run build (" + (e && e.message ? e.message : String(e)) + ")" };
    }
  }

  return { remember, sessions, version, snapshot, message, block, panel, bound: () => boundSession };
}
