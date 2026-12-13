// Switchman 的 ZCode 插件只做一件事：把四个上下文管理工具注册给模型，并在被调用时
// 用与网关完全相同的内核去执行。真正的状态与消息库在 magpie 网关那一侧
// （~/.config/magpie/switchman/sessions/<会话>/），这里只读它、在 compress 成功后写回状态。
//
// 约定：
//   - stdout 只走 MCP 的 JSON-RPC，诊断信息一律写到 stderr（且只在 SWITCHMAN_DEBUG 打开时）；
//   - 任何内部错误都变成一条 isError 的工具结果，绝不让 MCP 服务进程崩掉；
//   - 请求串行处理：同一会话里两次工具调用不会交叉写状态。

import readline from "node:readline";
import { createHandler } from "../lib/handle.mjs";

const DEBUG = !!process.env.SWITCHMAN_DEBUG;
const log = (msg) => {
  if (DEBUG) process.stderr.write("[switchman] " + msg + "\n");
};

const handler = createHandler({ log });
const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + "\n");
};
const result = (id, r) => send({ jsonrpc: "2.0", id, result: r });
const fail = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });

// 串行执行：把每个请求接到上一条的后面对 MCP 来说足够——同一进程内的调用天然排成一条队
let queue = Promise.resolve();
const enqueue = (task) => {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
};

async function dispatch(msg) {
  const { id, method, params } = msg;
  // ZCode 会先探一次 server/discover；回它支持的协议版本和能力，之后它仍会走标准的 initialize
  if (method === "server/discover") {
    return result(id, { supportedVersions: ["2025-11-25", "2025-06-18", "2025-03-26"], capabilities: { tools: { listChanged: false } } });
  }
  if (method === "initialize") {
    const want = params && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    return result(id, {
      protocolVersion: /^20\d\d-\d\d-\d\d$/.test(want) ? want : "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "switchman", version: "0.1.0" },
      instructions: "Context compression tools. compress replaces consumed conversation ranges with summaries you write; acp_status shows what is compressible.",
    });
  }
  if (method === "ping") return result(id, {});
  if (method === "tools/list") {
    const tools = await enqueue(() => handler.listTools());
    return result(id, { tools });
  }
  if (method === "tools/call") {
    const out = await enqueue(() => handler.call(params || {}));
    if (out.protocolError) return fail(id, -32602, out.protocolError);
    return result(id, { content: [{ type: "text", text: out.text }], isError: !out.ok });
  }
  if (method === "resources/list") return result(id, { resources: [] });
  if (method === "resources/templates/list") return result(id, { resourceTemplates: [] });
  if (method === "prompts/list") return result(id, { prompts: [] });
  return fail(id, -32601, "method not found: " + method);
}

readline
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      log("bad json: " + line.slice(0, 200));
      return;
    }
    // 通知（没有 id）不回包
    if (!msg || typeof msg !== "object" || msg.id === undefined) return;
    dispatch(msg).catch((e) => {
      log("dispatch failed: " + (e && e.stack ? e.stack : e));
      if (msg && msg.id !== undefined) fail(msg.id, -32603, "internal error");
    });
  })
  .on("close", () => {
    process.exit(0);
  });
log("server started");
