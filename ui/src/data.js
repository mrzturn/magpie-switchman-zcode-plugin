// 数据入口：有宿主就走 MCP 资源（ui://switchman/…），没有宿主时用注入的预览数据
import { sigOf } from "./dom.js";

export const BASE_URI = "ui://switchman/";
const jsonMime = "application/json";

function parseResource(res, uri) {
  const c = res && res.contents && res.contents[0];
  if (!c || typeof c.text !== "string") throw new Error("资源没有返回内容：" + uri);
  const data = JSON.parse(c.text);
  if (data && data.error) {
    const err = new Error(data.error);
    err.detail = data.detail || null;
    throw err;
  }
  return data;
}

export function createData(deps) {
  const app = deps.app || null;
  const preview = deps.preview || null;
  const cache = new Map(); // 明细体积大，按 uri 缓存，展开同一条时不重复请求
  let hits = 0;

  async function readJson(uri, useCache) {
    if (useCache && cache.has(uri)) {
      hits++;
      return cache.get(uri);
    }
    let data;
    if (app) data = parseResource(await app.readServerResource({ uri }), uri);
    else if (preview) data = preview.read(uri);
    else throw new Error("没有可用的数据来源");
    if (useCache) cache.set(uri, data);
    return data;
  }

  const keyUri = (kind, key, id) =>
    BASE_URI + kind + "/" + encodeURIComponent(key) + (id ? "/" + encodeURIComponent(id) : "") + ".json";

  return {
    jsonMime,
    cacheHits: () => hits,
    sessions: () => readJson(BASE_URI + "sessions.json"),
    version: (key) => readJson(keyUri("version", key)),
    state: (key) => readJson(keyUri("state", key)),
    message: (key, id) => readJson(keyUri("message", key, id), true),
    block: (key, id) => readJson(keyUri("block", key, id), true),
    // 资源路由签名变化时清掉明细缓存（换会话后 id 会重复）
    invalidate: () => cache.clear(),
  };
}

/** 预览模式：由构建脚本注入 window.__SWITCHMAN_PREVIEW__ */
export function readPreview() {
  const p = typeof window !== "undefined" ? window.__SWITCHMAN_PREVIEW__ : null;
  if (!p || typeof p !== "object") return null;
  const details = p.details || {};
  return {
    read(uri) {
      if (!uri.startsWith(BASE_URI)) throw new Error("预览数据不包含：" + uri);
      const rest = uri.slice(BASE_URI.length);
      if (rest === "sessions.json") return { v: 1, now: 0, sessions: Array.isArray(p.sessions) ? p.sessions : [], bound: p.bound == null ? null : p.bound };
      if (details[rest]) return details[rest];
      const m = rest.match(/^(version|state)\/([^/]+)\.json$/);
      if (m && m[1] === "version") return { v: 1, key: decodeURIComponent(m[2]), bind: "newest", stamp: sigOf(p.state) };
      if (m && m[1] === "state") {
        if (decodeURIComponent(m[2]) !== (p.state && p.state.key)) throw new Error("unknown session: " + m[2]);
        return p.state;
      }
      throw new Error("预览数据不包含这条明细：" + rest);
    },
  };
}

export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("等待超时：" + label)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
