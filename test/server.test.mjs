// MCP 服务协议：初始化、工具、资源、订阅通知、错误码；最后用真实进程把 stdio 链路跑一遍。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "../mcp/server.mjs";
import { HTML_MIME, JSON_MIME, PANEL_META, PANEL_URI, SESSIONS_URI, STATE_URI, VERSION_URI, routeOf } from "../lib/panel.mjs";

const HERE = path.resolve(new URL("..", import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function harness(overrides) {
  const out = [];
  const calls = [];
  const handler = {
    listTools: async () => [{ name: "acp_status" }],
    call: async (params) => {
      calls.push(params);
      if (params.name === "boom") return { ok: false, text: "kernel is not published" };
      if (params.name === "bad") return { protocolError: "unknown tool: bad" };
      return { ok: true, text: "ok " + (params.arguments && params.arguments.q) };
    },
  };
  let stamp = "s1";
  const panel = Object.assign(
    {
      remember: (meta, params) => {
        calls.push({ remember: meta, params });
        return meta && meta.session_id;
      },
      panel: async () => ({ ok: true, data: "<html>panel</html>" }),
      version: async (key) => (key === "missing" ? { ok: false, error: "unknown session: missing" } : { ok: true, data: { v: 1, key: key || "k1", stamp } }),
      snapshot: async (key) => (key === "missing" ? { ok: false, error: "unknown session: missing" } : { ok: true, data: { v: 1, key: key || "k1", hello: "世界" } }),
      sessions: async () => ({ ok: true, data: { v: 1, sessions: [{ key: "k1" }] } }),
      message: async () => ({ ok: false, error: "unknown message: x" }),
      block: async () => ({ ok: true, data: { id: "b1" } }),
    },
    overrides || {},
  );
  const server = createServer({ handler, panel, write: (s) => out.push(JSON.parse(s)), version: "9.9.9", watchMs: 5 });
  const ask = async (id, method, params) => {
    const before = out.length;
    await server.onMessage({ jsonrpc: "2.0", id, method, params });
    const mine = out.slice(before).find((m) => m.id === id);
    assert.ok(mine, "请求 " + id + " 应有回应");
    return mine;
  };
  return { server, out, ask, calls, setStamp: (s) => (stamp = s) };
}

test("握手：协议版本照回或落到兜底，声明工具与可订阅的资源", async () => {
  const { ask } = harness();
  const init = await ask(1, "initialize", { protocolVersion: "2025-11-25" });
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal(init.result.serverInfo.name, "switchman");
  assert.equal(init.result.serverInfo.version, "9.9.9");
  assert.equal(init.result.capabilities.resources.subscribe, true);
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.equal((await ask(2, "initialize", {})).result.protocolVersion, "2025-06-18");
  assert.equal((await ask(3, "initialize", { protocolVersion: "garbage" })).result.protocolVersion, "2025-06-18");
  const discover = await ask(4, "server/discover");
  assert.deepEqual(discover.result.supportedVersions, ["2025-11-25", "2025-06-18", "2025-03-26"]);
  assert.deepEqual((await ask(5, "ping")).result, {});
});

test("工具：清单与调用沿用 handler，失败是 isError 结果，协议错误是 -32602，并记住会话", async () => {
  const { ask, calls } = harness();
  assert.deepEqual((await ask(1, "tools/list")).result.tools, [{ name: "acp_status" }]);
  const meta = { session_id: "sess_abc" };
  const ok = await ask(2, "tools/call", { name: "acp_status", arguments: { q: 1 }, _meta: meta });
  assert.deepEqual(ok.result, { content: [{ type: "text", text: "ok 1" }], isError: false });
  const failed = await ask(3, "tools/call", { name: "boom", arguments: {} });
  assert.deepEqual(failed.result, { content: [{ type: "text", text: "kernel is not published" }], isError: true });
  const bad = await ask(4, "tools/call", { name: "bad", arguments: {} });
  assert.equal(bad.error.code, -32602);
  assert.equal(bad.error.message, "unknown tool: bad");
  assert.equal(calls.find((c) => c.name === "acp_status").arguments.q, 1);
  assert.ok(calls.some((c) => c.remember && c.remember.session_id === "sess_abc"), "tools/call 的 _meta 交给面板记会话");
});

test("资源：清单里有面板页面与模板；读取返回 HTML / JSON；不存在是 -32002", async () => {
  const { ask } = harness();
  const list = (await ask(1, "resources/list")).result;
  assert.deepEqual(
    list.resources.map((r) => r.uri),
    [PANEL_URI, SESSIONS_URI, STATE_URI, VERSION_URI],
  );
  const page = list.resources[0];
  assert.equal(page.mimeType, HTML_MIME);
  assert.deepEqual(page._meta, PANEL_META);
  assert.equal(list.resources[1].mimeType, JSON_MIME);
  assert.equal(list.resourceTemplates.length, 4);
  assert.ok(list.resourceTemplates.every((t) => typeof routeOf(t.uriTemplate.replace("{key}", "k1").replace("{id}", "b1")) === "object"));
  assert.equal((await ask(2, "resources/templates/list")).result.resourceTemplates.length, 4);

  const html = await ask(3, "resources/read", { uri: PANEL_URI });
  assert.equal(html.result.contents[0].mimeType, HTML_MIME);
  assert.equal(html.result.contents[0].text, "<html>panel</html>");
  assert.deepEqual(html.result.contents[0]._meta, PANEL_META);

  const state = await ask(4, "resources/read", { uri: STATE_URI, _meta: { session_id: "sess_abc" } });
  assert.equal(state.result.contents[0].mimeType, JSON_MIME);
  assert.deepEqual(JSON.parse(state.result.contents[0].text), { v: 1, key: "k1", hello: "世界" });

  const missing = await ask(5, "resources/read", { uri: "ui://switchman/state/missing.json" });
  assert.equal(missing.error.code, -32002);
  assert.equal(missing.error.message, "unknown session: missing");
  const unknown = await ask(6, "resources/read", { uri: "ui://nope/x.json" });
  assert.equal(unknown.error.code, -32002);
  assert.match(unknown.error.message, /resource not found/);
  assert.equal((await ask(7, "resources/read", {})).error.code, -32002);
  const detail = await ask(8, "resources/read", { uri: "ui://switchman/message/k1/h_1.json" });
  assert.equal(detail.error.message, "unknown message: x");
  assert.deepEqual(JSON.parse((await ask(9, "resources/read", { uri: "ui://switchman/block/k1/b1.json" })).result.contents[0].text), { id: "b1" });
});

test("页面文件缺失：给出可操作的 -32000，而不是崩溃", async () => {
  const { ask } = harness({ panel: async () => ({ ok: false, error: "ui/panel.html is missing — run npm run build" }) });
  const r = await ask(1, "resources/read", { uri: PANEL_URI });
  assert.equal(r.error.code, -32000);
  assert.match(r.error.message, /npm run build/);
});

test("订阅：有人订阅才巡检，版本变化时发 resources/updated，退订后停", async () => {
  const h = harness();
  await h.ask(1, "resources/subscribe", { uri: STATE_URI });
  await h.ask(2, "resources/subscribe", { uri: PANEL_URI });
  await h.ask(3, "resources/subscribe", { uri: "ui://nope/x.json" });
  assert.equal(h.out[2].error.code, -32002);
  assert.deepEqual(h.server.subscriptions(), [STATE_URI, PANEL_URI]);
  await sleep(40);
  assert.equal(h.out.length, 3, "没变化就没有通知");

  h.setStamp("s2");
  await sleep(40);
  const notes = h.out.filter((m) => m.method === "notifications/resources/updated");
  assert.deepEqual(
    notes.map((n) => n.params.uri).sort(),
    [PANEL_URI, STATE_URI],
  );
  assert.ok(notes.every((n) => n.id === undefined && n.jsonrpc === "2.0"));

  await h.ask(4, "resources/unsubscribe", { uri: STATE_URI });
  await h.ask(5, "resources/unsubscribe", { uri: PANEL_URI });
  assert.deepEqual(h.server.subscriptions(), []);
  const count = h.out.length;
  h.setStamp("s3");
  await sleep(40);
  assert.equal(h.out.length, count, "退订后不再有通知");
});

test("内部错误与未知方法：进程不崩，回应 -32603 / -32601", async () => {
  const { ask } = harness({ snapshot: async () => { throw new TypeError("bad state"); } });
  const r = await ask(1, "resources/read", { uri: STATE_URI });
  assert.equal(r.error.code, -32603);
  assert.equal(r.error.message, "internal error");
  assert.equal((await ask(2, "resources/read", { uri: PANEL_URI })).result.contents[0].text, "<html>panel</html>", "之后仍然可用");
  const unknown = await ask(3, "no/such/method");
  assert.equal(unknown.error.code, -32601);
  assert.equal(unknown.error.message, "method not found: no/such/method");
  assert.deepEqual((await ask(4, "prompts/list")).result, { prompts: [] });
});

test("真实进程：stdio 上的握手、资源、坏行与通知都不会卡住，stdin 关闭后退出", async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-server-"));
  try {
    const child = spawn(process.execPath, [path.join(HERE, "mcp", "server.mjs")], {
      env: Object.assign({}, process.env, { SWITCHMAN_DATA_DIR: data, SWITCHMAN_KERNEL_DIR: path.join(data, "kernel"), SWITCHMAN_SESSIONS_DIR: path.join(data, "sessions") }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      "not json",
      { jsonrpc: "2.0", id: 2, method: "resources/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: VERSION_URI } },
      { jsonrpc: "2.0", id: 5, method: "nope" },
    ];
    for (const l of lines) child.stdin.write((typeof l === "string" ? l : JSON.stringify(l)) + "\n");
    child.stdin.end();
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    const msgs = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(
      msgs.map((m) => m.id),
      [1, 2, 3, 4, 5],
    );
    assert.equal(msgs[0].result.serverInfo.version, JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8")).version);
    assert.ok(msgs[1].result.resources.some((r) => r.uri === PANEL_URI));
    assert.ok(msgs[2].result.tools.length >= 4);
    // 没有任何会话：可读的错误，而不是崩溃
    assert.equal(msgs[3].error.code, -32002);
    assert.match(msgs[3].error.message, /nothing has been written|kernel is not published/);
    assert.equal(msgs[4].error.code, -32601);
    assert.equal(stderr, "", "没开 SWITCHMAN_DEBUG 就不写诊断");
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});
