// Switchman 的 ZCode 插件做两件事：
//   1. 把四个上下文管理工具注册给模型，被调用时用与网关完全相同的内核去执行（lib/handle.mjs）；
//   2. 托管「上下文 DNA」面板：面板页面（MCP App）和它的数据资源都由本进程提供（lib/panel.mjs）。
// 真正的状态与消息库在 magpie 网关那一侧（~/.config/magpie/switchman/sessions/<会话>/），
// 这里只读它、在 compress 成功后写回状态。
//
// 约定：
//   - stdout 只走 MCP 的 JSON-RPC，诊断信息一律写到 stderr（且只在 SWITCHMAN_DEBUG 打开时）；
//   - 任何内部错误都变成一条 isError 的工具结果 / 一个 JSON-RPC 错误，绝不让 MCP 服务进程崩掉；
//   - 工具请求串行处理：同一会话里两次工具调用不会交叉写状态。

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createHandler } from "../lib/handle.mjs";
import { loadKernel } from "../lib/kernel.mjs";
import {
  HTML_MIME,
  JSON_MIME,
  PANEL_META,
  PANEL_URI,
  SESSIONS_URI,
  STATE_URI,
  VERSION_URI,
  createPanel,
  routeOf,
} from "../lib/panel.mjs";
import { makeSessionIo } from "../lib/session.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_NAME = "switchman";
const PROTOCOL_VERSION = "2025-06-18";
const CAPABILITIES = { tools: { listChanged: false }, resources: { subscribe: true, listChanged: false } };
const WATCH_MS = 1500;

const RESOURCES = [
  { uri: PANEL_URI, name: "switchman_panel", description: "Context DNA panel (MCP App page)", mimeType: HTML_MIME, _meta: PANEL_META },
  { uri: SESSIONS_URI, name: "switchman_sessions", description: "Sessions the gateway knows about, newest first", mimeType: JSON_MIME },
  { uri: STATE_URI, name: "switchman_state", description: "Context DNA snapshot of the bound session", mimeType: JSON_MIME },
  { uri: VERSION_URI, name: "switchman_version", description: "Cheap change marker of the bound session", mimeType: JSON_MIME },
];
const TEMPLATES = [
  { uriTemplate: "ui://switchman/version/{key}.json", name: "switchman_session_version", mimeType: JSON_MIME, description: "Change marker of one session" },
  { uriTemplate: "ui://switchman/state/{key}.json", name: "switchman_session_state", mimeType: JSON_MIME, description: "Context DNA snapshot of one session" },
  { uriTemplate: "ui://switchman/message/{key}/{id}.json", name: "switchman_message", mimeType: JSON_MIME, description: "Full text of one message" },
  { uriTemplate: "ui://switchman/block/{key}/{id}.json", name: "switchman_block", mimeType: JSON_MIME, description: "One summary block and the messages it covers" },
];

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8")).version || "0.0.0";
  } catch (e) {
    return "0.0.0";
  }
}

/**
 * 组装 MCP 服务。deps：
 *   handler  { listTools(), call(params) }        —— 工具执行（lib/handle.mjs）
 *   panel    lib/panel.mjs 的 createPanel()        —— 面板数据
 *   write    (line) => void                       —— 输出一行 JSON（默认 stdout）
 *   watchMs  订阅后的巡检间隔
 */
export function createServer(deps) {
  const d = deps || {};
  const handler = d.handler;
  const panel = d.panel;
  const log = d.log || (() => {});
  const write = d.write || ((s) => process.stdout.write(s + "\n"));
  const version = d.version || readVersion();
  const watchMs = d.watchMs || WATCH_MS;
  const subscribed = new Set();
  let timer = null;
  let lastStamp = null;
  let queue = Promise.resolve();

  const send = (msg) => write(JSON.stringify(msg));
  const result = (id, r) => send({ jsonrpc: "2.0", id, result: r });
  const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function readResource(uri) {
    if (uri === PANEL_URI) {
      const p = await panel.panel();
      if (!p.ok) throw new RpcError(-32000, p.error);
      return { contents: [{ uri, mimeType: HTML_MIME, text: p.data, _meta: PANEL_META }] };
    }
    const route = routeOf(uri);
    if (!route) throw new RpcError(-32002, "resource not found: " + uri);
    let out;
    if (route.what === "sessions") out = await panel.sessions();
    else if (route.what === "version") out = await panel.version(route.key);
    else if (route.what === "state") out = await panel.snapshot(route.key);
    else if (route.what === "message") out = await panel.message(route.key, route.id);
    else out = await panel.block(route.key, route.id);
    if (!out.ok) throw new RpcError(-32002, out.error);
    return { contents: [{ uri, mimeType: JSON_MIME, text: JSON.stringify(out.data) }] };
  }

  // 协议层面的推送：有人订阅时定时看会话文件有没有变，变了就发 resources/updated
  // （面板自己按 version 资源轮询，这里只是让标准 MCP 客户端也能收到变更）
  async function watch() {
    const v = await panel.version();
    if (!v.ok) return;
    if (lastStamp !== null && lastStamp !== v.data.stamp) {
      for (const uri of subscribed) send({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } });
    }
    lastStamp = v.data.stamp;
  }
  function syncWatch() {
    if (subscribed.size > 0 && !timer) {
      timer = setInterval(() => {
        watch().catch(() => {});
      }, watchMs);
      if (typeof timer.unref === "function") timer.unref();
    } else if (subscribed.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function dispatch(msg) {
    const { id, method } = msg;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};
    // 任何请求只要带了会话 id 就记下：面板读资源时沿用（宿主不一定给工具调用以外的请求盖 _meta，盖了就更准）
    panel.remember(params._meta || msg._meta || null, params);
    if (method === "server/discover") {
      return result(id, { supportedVersions: ["2025-11-25", "2025-06-18", "2025-03-26"], capabilities: CAPABILITIES });
    }
    if (method === "initialize") {
      const want = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return result(id, {
        protocolVersion: /^20\d\d-\d\d-\d\d$/.test(want) ? want : PROTOCOL_VERSION,
        capabilities: CAPABILITIES,
        serverInfo: { name: SERVER_NAME, version },
        instructions:
          "Context compression tools. compress replaces consumed conversation ranges with summaries you write; acp_status shows what is compressible. " +
          "The DNA panel reads ui://switchman/state.json and polls ui://switchman/version.json.",
      });
    }
    if (method === "ping") return result(id, {});
    if (method === "tools/list") return result(id, { tools: await handler.listTools() });
    if (method === "tools/call") {
      const out = await handler.call(params);
      if (out.protocolError) return fail(id, -32602, out.protocolError);
      return result(id, { content: [{ type: "text", text: out.text }], isError: !out.ok });
    }
    if (method === "resources/list") return result(id, { resources: RESOURCES, resourceTemplates: TEMPLATES });
    if (method === "resources/templates/list") return result(id, { resourceTemplates: TEMPLATES });
    if (method === "resources/read") {
      try {
        return result(id, await readResource(typeof params.uri === "string" ? params.uri : ""));
      } catch (e) {
        if (e instanceof RpcError) return fail(id, e.code, e.message);
        throw e;
      }
    }
    const uri = typeof params.uri === "string" ? params.uri : "";
    if (method === "resources/subscribe") {
      if (uri !== PANEL_URI && !routeOf(uri)) return fail(id, -32002, "resource not found: " + uri);
      subscribed.add(uri);
      lastStamp = null; // 先记下当前水位，下一次巡检起才比较
      syncWatch();
      return result(id, {});
    }
    if (method === "resources/unsubscribe") {
      subscribed.delete(uri);
      syncWatch();
      return result(id, {});
    }
    if (method === "prompts/list") return result(id, { prompts: [] });
    return fail(id, -32601, "method not found: " + method);
  }

  // 每条请求排队处理：回应顺序与请求一致，同一会话里两次工具调用不会交叉写状态
  function onMessage(msg) {
    const run = queue.then(async () => {
      try {
        await dispatch(msg);
      } catch (e) {
        log("request failed — " + (e && e.stack ? e.stack : String(e)));
        if (msg.id !== undefined) fail(msg.id, -32603, "internal error");
      }
    });
    queue = run;
    return run;
  }

  return { onMessage, dispatch, subscriptions: () => [...subscribed] };
}

function main() {
  const debug = !!process.env.SWITCHMAN_DEBUG;
  const log = (msg) => {
    if (debug) process.stderr.write("[" + SERVER_NAME + "] " + msg + "\n");
  };
  const sessionIo = makeSessionIo();
  const server = createServer({
    handler: createHandler({ loadKernel, sessionIo, log }),
    panel: createPanel({ loadKernel, readSession: (key, kernel) => sessionIo.readSession(key, kernel) }),
    log,
  });

  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const text = line.trim();
    if (text === "") return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      log("dropped a non-JSON line");
      return;
    }
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      log("dropped a malformed message");
      return;
    }
    if (msg.id === undefined) return; // 通知不需要回应
    server.onMessage(msg);
  });
  lines.on("close", () => process.exit(0));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
