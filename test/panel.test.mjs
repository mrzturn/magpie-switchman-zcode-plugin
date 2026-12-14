// 面板数据层：资源路由、会话绑定顺序、快照缓存，以及和网关真实写出的会话数据对接。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPanel, routeOf, HTML_MIME, JSON_MIME, PANEL_URI, SESSIONS_URI, STATE_URI, VERSION_URI } from "../lib/panel.mjs";
import { resetKernelCache } from "../lib/kernel.mjs";
import { NO_GATEWAY } from "../lib/session.mjs";

const HERE = path.resolve(new URL("..", import.meta.url).pathname);
// 网关项目是本仓库的兄弟目录；不在就跳过需要它的用例
const GATEWAY = path.resolve(HERE, "..", "magpie-switchman");
const hasGateway = fs.existsSync(path.join(GATEWAY, "switchman.gateway.js"));
const gw = hasGateway ? await import(new URL("file://" + path.join(GATEWAY, "switchman.gateway.js")).href) : null;
const optsMod = hasGateway ? await import(new URL("file://" + path.join(GATEWAY, "switchman.options.js")).href) : null;
const { toolText } = hasGateway ? await import(new URL("file://" + path.join(GATEWAY, "test", "fixtures.js")).href) : { toolText: () => "" };

const tmpDirs = [];
const savedEnv = {};
after(() => {
  for (const k of ["SWITCHMAN_DATA_DIR", "SWITCHMAN_KERNEL_DIR", "SWITCHMAN_SESSIONS_DIR"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetKernelCache();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-panel-"));
  tmpDirs.push(d);
  return d;
}
function setEnv(k, v) {
  if (!(k in savedEnv)) savedEnv[k] = process.env[k];
  process.env[k] = v;
}
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}

test("资源路由：面板页面与四类数据各归各的，key / id 只放行安全字符", () => {
  assert.equal(routeOf(PANEL_URI), null); // 页面不走数据路由，由服务单独处理
  assert.deepEqual(routeOf(SESSIONS_URI), { what: "sessions" });
  assert.deepEqual(routeOf(VERSION_URI), { what: "version", key: null });
  assert.deepEqual(routeOf("ui://switchman/version/abc-123_x.json"), { what: "version", key: "abc-123_x" });
  assert.deepEqual(routeOf("ui://switchman/state.json"), { what: "state", key: null });
  assert.deepEqual(routeOf("ui://switchman/state/k1.json"), { what: "state", key: "k1" });
  assert.deepEqual(routeOf("ui://switchman/message/k1/h_0123abcd_1.json"), { what: "message", key: "k1", id: "h_0123abcd_1" });
  assert.deepEqual(routeOf("ui://switchman/block/k1/b12.json"), { what: "block", key: "k1", id: "b12" });
  for (const bad of ["ui://switchman/state/../x.json", "ui://switchman/state/a%2Fb.json", "ui://switchman/state/a/b.json", "ui://other/state.json", "", null]) {
    assert.equal(routeOf(bad), null, String(bad));
  }
  assert.equal(HTML_MIME, "text/html;profile=mcp-app");
  assert.equal(JSON_MIME, "application/json");
});

/** 假依赖：记录每次读文件 / 构建快照的次数 */
function fakePanel(dir, overrides) {
  const stats = { reads: 0, builds: 0 };
  const sessions = [
    { key: "s-new", model: "m", updatedAt: 200 },
    { key: "s-old", model: "m", updatedAt: 100 },
  ];
  const deps = {
    loadKernel: async () => ({ sessionKeyOf: (s) => "s-" + s }),
    readSession: (key) => ({ key, state: {}, messages: [], meta: { model: "m" } }),
    list: () => sessions,
    readTurns: () => {
      stats.reads++;
      return { turns: [{ seq: 1 }], partial: false, missing: false };
    },
    build: (input) => {
      stats.builds++;
      return { v: 1, key: input.key, steps: input.turns.length };
    },
    sessionsRoot: () => dir,
    panelFile: fileIn(dir, "ui", "panel.html"),
  };
  return { panel: createPanel(Object.assign(deps, overrides || {})), stats, sessions };
}

test("会话绑定顺序：显式 key → 当前会话 → 最近活跃 → 没有会话就明说", async () => {
  const dir = tmpDir();
  const { panel } = fakePanel(dir);

  assert.deepEqual(await panel.version("nope"), { ok: false, error: "unknown session: nope" });
  assert.equal((await panel.version()).data.key, "s-new");
  assert.equal((await panel.version()).data.bind, "newest");

  // 工具调用带来了会话 id：之后不带 key 的读取都认这个会话
  assert.equal(panel.remember({ session_id: "sess_old" }, {}), "old");
  assert.equal((await panel.version()).data.key, "s-old");
  assert.equal((await panel.version()).data.bind, "session");
  // 绑定的会话网关没见过（目录不存在）：退到最近活跃的会话
  panel.remember({ "com.zcode/request-context": { session_id: "sess_stranger" } }, {});
  assert.equal((await panel.version()).data.bind, "newest");
  // 没有任何会话：不猜
  assert.equal((await panel.snapshot("nope")).error, "unknown session: nope");

  const empty = fakePanel(fileIn(tmpDir(), "data"), { list: () => [] });
  assert.equal((await empty.panel.version()).error, NO_GATEWAY);
  const noKernel = fakePanel(dir, { loadKernel: async () => null });
  assert.match((await noKernel.panel.version()).error, /kernel is not published/);
});

test("快照缓存：会话文件没变就直接复用，变了才重算", async () => {
  const dir = fileIn(tmpDir(), "sessions", "s-new");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fileIn(dir, "state.json"), "{}");
  const { panel, stats } = fakePanel(path.dirname(dir));

  const first = await panel.snapshot();
  assert.equal(first.ok, true);
  assert.equal(first.data.key, "s-new");
  assert.equal(first.data.bind, "newest");
  assert.equal(typeof first.data.stamp, "string");
  assert.equal(stats.reads, 1);
  assert.equal(stats.builds, 1);

  const again = await panel.snapshot();
  assert.equal(again.data, first.data);
  assert.equal(stats.builds, 1);

  fs.writeFileSync(fileIn(dir, "usage.json"), '{"input":1,"output":2,"at":3}');
  const third = await panel.snapshot();
  assert.notEqual(third.data, first.data);
  assert.equal(stats.builds, 2);
  assert.notEqual(third.data.stamp, first.data.stamp);

  // 构建或读取出错：变成一条可读的错误，不抛
  const broken = fakePanel(path.dirname(dir), { build: () => { throw new Error("boom"); } });
  assert.equal((await broken.panel.snapshot()).error, "snapshot failed: boom");
  const unreadable = fakePanel(path.dirname(dir), { readSession: () => { throw new Error("locked"); } });
  assert.equal((await unreadable.panel.snapshot()).error, "session read failed: locked");
  const errored = fakePanel(path.dirname(dir), { readSession: () => ({ error: "no compression state yet" }) });
  assert.equal((await errored.panel.snapshot()).error, "no compression state yet");
});

test("明细与页面：未知 id 报错，页面读不到时提示先构建", async () => {
  const dir = tmpDir();
  const realKernel = {
    openSession: () => ({}),
    resolveAcpConfig: () => ({}),
    censusOf: () => ({ totals: {}, items: [] }),
  };
  const { panel } = fakePanel(dir, {
    readSession: () => ({ key: "s-old", state: { blocks: [] }, messages: [], meta: {}, kernel: realKernel }),
    build: () => ({}),
  });
  assert.equal((await panel.sessions()).data.sessions.length, 2);
  assert.equal((await panel.message(null, "h_x")).ok, false);
  assert.equal((await panel.block(null, "b1")).ok, false);

  const missing = await panel.panel();
  assert.equal(missing.ok, false);
  assert.match(missing.error, /npm run build/);
  fs.mkdirSync(fileIn(dir, "ui"), { recursive: true });
  fs.writeFileSync(fileIn(dir, "ui", "panel.html"), "<html>ok</html>");
  assert.deepEqual(await panel.panel(), { ok: true, data: "<html>ok</html>" });
});

test("端到端：网关写出的会话（含每步明细）→ 面板绑定当前会话 → 快照、明细、版本变化", { skip: !hasGateway }, async () => {
  const data = fileIn(tmpDir(), "data");
  const o = optsMod.resolveOptions({ archiveDir: fileIn(data, "archive"), sessionsDir: fileIn(data, "sessions"), kernelDir: fileIn(data, "kernel") });
  const SESSION = "6a0fcff8-4bdc-4a95-a382-c303ae1f2226";
  const ctx = { agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session: SESSION };
  const messages = [{ role: "user", content: "first user task" }];
  const addRounds = (count, size) => {
    for (let i = 0; i < count; i++) {
      const n = "c" + messages.length + "_" + i;
      messages.push({ role: "assistant", content: [{ type: "tool_use", id: n, name: "Bash", input: { command: "echo " + n } }] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: n, content: toolText(size, n) }] });
    }
    messages.push({ role: "assistant", content: "done" });
  };
  const TOOLS = ["compress", "decompress", "search_context", "acp_status"].map((n) => ({
    name: "mcp__plugin_switchman_switchman__" + n,
    description: n,
    input_schema: { type: "object", properties: {} },
  }));
  const body = () => ({ model: "zhipu/glm-5.4", max_tokens: 1000, system: [{ type: "text", text: "sys" }], messages, tools: TOOLS.slice(), stream: true });
  const send = () => gw.runSummaryRequest({ body: body(), ctx, o, protocol: "anthropic", pluginDir: GATEWAY });

  addRounds(20, 1500);
  assert.ok(send());
  gw.recordUsage({ body: { usage: { input_tokens: 21000, output_tokens: 300 } }, ctx, o, protocol: "anthropic" });
  addRounds(3, 1500);
  assert.ok(send());

  setEnv("SWITCHMAN_DATA_DIR", data);
  setEnv("SWITCHMAN_KERNEL_DIR", fileIn(data, "kernel"));
  resetKernelCache();
  const panel = createPanel({ sessionsRoot: () => fileIn(data, "sessions") });

  // 不带会话信息：退到最近活跃的会话（这时只有它）
  assert.equal((await panel.version()).data.bind, "newest");
  panel.remember({ session_id: "sess_" + SESSION }, {});
  const v = await panel.version();
  assert.equal(v.ok, true);
  assert.equal(v.data.bind, "session");
  assert.equal(v.data.key, SESSION);

  const snap = await panel.snapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.data.key, SESSION);
  assert.equal(snap.data.bind, "session");
  assert.equal(snap.data.source.turns, 2);
  assert.equal(snap.data.source.census, true);
  assert.equal(snap.data.source.error, null);
  assert.equal(snap.data.timeline.length, 2);
  // 实报是响应回来才补的：第一步已回填，最新一步还等着它的响应
  assert.equal(snap.data.timeline[0].usage.input, 21000);
  assert.equal(snap.data.timeline[1].usage, null);
  assert.ok(snap.data.view.items.length > 20);
  assert.ok(snap.data.context.total > 0);
  assert.equal(snap.data.context.actual.input, 21000, "最近一次实报来自第一步");
  const estTotal = Object.values(snap.data.timeline[0].est).reduce((a, b) => a + b, 0);
  assert.equal(snap.data.context.ratio, 21000 / estTotal, "校准系数 = 实报 / 那一步的估算");
  assert.equal(snap.data.blocks.length, 0);
  assert.equal(snap.data.events[0].t, "start");
  assert.equal((await panel.snapshot()).data, snap.data, "文件没变：复用缓存");

  // 条目明细：工具结果的全文
  const item = snap.data.view.items.find((it) => it.cat === "toolResult");
  const msg = await panel.message(null, item.id);
  assert.equal(msg.ok, true);
  assert.equal(msg.data.id, item.id);
  assert.ok(msg.data.text.length > 1000);

  // 又一个请求：版本标记变化，快照重算，时间线多一步
  addRounds(2, 1500);
  assert.ok(send());
  const after = await panel.version();
  assert.notEqual(after.data.stamp, v.data.stamp);
  const snap2 = await panel.snapshot();
  assert.notEqual(snap2.data, snap.data);
  assert.equal(snap2.data.timeline.length, 3);

  // 显式 key 与未知 key
  assert.equal((await panel.snapshot(SESSION)).data.key, SESSION);
  assert.equal((await panel.snapshot("nope")).ok, false);
  assert.equal((await panel.message(SESSION, item.id)).ok, true);
});
