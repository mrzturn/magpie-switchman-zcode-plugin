// 插件的工具执行：用网关（magpie-switchman）真实写出的会话数据当输入，把四个工具串起来跑一遍。
// 这是两个项目之间的接缝——会话绑定、状态读写、内核加载有任何一边改坏了格式，这里都会红。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHandler, baseName, sessionIdOf, NO_SESSION } from "../lib/handle.mjs";
import { resetKernelCache, kernelRoot, sessionsRoot } from "../lib/kernel.mjs";
import { FALLBACK_TOOLS } from "../lib/tools-fallback.mjs";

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
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-plugin-"));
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

const T = (n) => "mcp__plugin_switchman_switchman__" + n;
const TOOLS = FALLBACK_TOOLS.map((t) => ({ name: T(t.name), description: t.name, input_schema: t.inputSchema }));
const SESSION = "6a0fcff8-4bdc-4a95-a382-c303ae1f2226";
const meta = { session_id: "sess_" + SESSION, runtime_scope: "main" };
const call = (handler, name, args, extra) => handler.call(Object.assign({ name: T(name), arguments: args || {}, _meta: meta }, extra || {}));

/** 一段有足够可压缩量的对话 */
function body(turns, size) {
  const messages = [{ role: "user", content: "first user task" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "Bash", input: { command: "echo " + i } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + i, content: toolText(size, "t" + i) }] });
  }
  messages.push({ role: "assistant", content: "done" });
  return { model: "zhipu/glm-5.4", max_tokens: 1000, system: [{ type: "text", text: "sys" }], messages, tools: TOOLS.slice(), stream: true };
}

test("工具名与会话 id 的归一化", () => {
  assert.equal(baseName("mcp__plugin_switchman_switchman__compress"), "compress");
  assert.equal(baseName("compress"), "compress");
  assert.equal(sessionIdOf({ session_id: "sess_abc-123" }, {}), "abc-123");
  assert.equal(sessionIdOf({ "com.zcode/request-context": { session_id: "sess_xyz" } }, {}), "xyz");
  assert.equal(sessionIdOf({}, { session: "q-1" }), "q-1");
  assert.equal(sessionIdOf({}, {}), null);
});

test("内核未发布时：工具清单用兜底定义，调用给出可操作的提示", async () => {
  const empty = fileIn(tmpDir(), "data");
  setEnv("SWITCHMAN_DATA_DIR", empty);
  resetKernelCache();
  const handler = createHandler();
  assert.deepEqual(
    (await handler.listTools()).map((t) => t.name),
    ["compress", "decompress", "search_context", "acp_status"],
  );
  const out = await call(handler, "acp_status");
  assert.equal(out.ok, false);
  assert.match(out.text, /kernel is not published/);
  assert.match(out.text, /magpie plugin list/);
  assert.equal(kernelRoot(), fileIn(empty, "kernel"));
  assert.equal(sessionsRoot(), fileIn(empty, "sessions"));
});

test("兜底工具定义：四个工具、名称与参数形状和内核一致", { skip: !hasGateway }, async () => {
  const kernel = await import(new URL("file://" + path.join(GATEWAY, "switchman.acp.index.js")).href);
  assert.deepEqual(
    FALLBACK_TOOLS.map((t) => [t.name, t.inputSchema.required || []]),
    kernel.ACP_TOOLS.map((t) => [t.name, t.inputSchema.required || []]),
  );
  for (let i = 0; i < FALLBACK_TOOLS.length; i++) {
    assert.deepEqual(Object.keys(FALLBACK_TOOLS[i].inputSchema.properties || {}), Object.keys(kernel.ACP_TOOLS[i].inputSchema.properties || {}), FALLBACK_TOOLS[i].name);
  }
  // MCP 注解两边一致：四个工具都是只读、幂等、不访问外网。
  // 宿主（ZCode 的 build 模式）据此把风险降到 low，模型照 nudge 调 compress 时不必等人工审批
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  for (let i = 0; i < FALLBACK_TOOLS.length; i++) {
    assert.deepEqual(FALLBACK_TOOLS[i].annotations, readOnly, FALLBACK_TOOLS[i].name);
    assert.deepEqual(kernel.ACP_TOOLS[i].annotations, readOnly, kernel.ACP_TOOLS[i].name);
  }
});

test("插件清单：MCP 服务声明 alwaysLoad，四个工具才不会变成按需加载的延迟工具", () => {
  // 实测：桌面端把没有 alwaysLoad 的 MCP 工具全部延迟化，请求的 tools 里没有 compress，
  // 网关认不出压缩工具，摘要模式永远不启动
  const manifest = JSON.parse(fs.readFileSync(path.join(HERE, ".zcode-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.mcpServers[manifest.name].alwaysLoad, true);
});

test("拿不到会话 id、或这个会话网关还没见过：明确报错，不猜", { skip: !hasGateway }, async () => {
  const data = fileIn(tmpDir(), "data");
  setEnv("SWITCHMAN_DATA_DIR", data);
  resetKernelCache();
  await seed(data);
  const handler = createHandler();
  const noMeta = await call(handler, "acp_status", {}, { _meta: {} });
  assert.equal(noMeta.ok, false);
  assert.equal(noMeta.text, NO_SESSION);
  const stranger = await call(handler, "acp_status", {}, { _meta: { session_id: "sess_00000000-0000-0000-0000-000000000000" } });
  assert.equal(stranger.ok, false);
  assert.match(stranger.text, /no compression state yet/);
  const unknown = await handler.call({ name: T("nope"), arguments: {}, _meta: meta });
  assert.match(unknown.protocolError, /unknown tool/);
});

test("端到端：网关建立会话 → acp_status → compress 写回 → 下一个请求的视图里出现摘要", { skip: !hasGateway }, async () => {
  const data = fileIn(tmpDir(), "data");
  setEnv("SWITCHMAN_DATA_DIR", data);
  resetKernelCache();
  const o = await seed(data);
  const handler = createHandler();
  // 工具清单来自已发布的内核
  const tools = await handler.listTools();
  assert.deepEqual(
    tools.map((t) => t.name),
    ["compress", "decompress", "search_context", "acp_status"],
  );
  assert.ok(tools[0].description.length > FALLBACK_TOOLS[0].description.length, "内核里的描述更完整");

  const status = await call(handler, "acp_status");
  assert.equal(status.ok, true);
  assert.match(status.text, /ACP Status:/);
  assert.match(status.text, /FRONTIER/);

  // 严格前沿追加：只折部分区间（留尾）会被拒绝且状态不变。
  // 内核默认保留最近 3 步（结尾的 "done" 与第 59、60 轮，m00117–m00121），前沿是 m00001–m00116
  const before = readState(data).blocks.length;
  const snapBefore = fs.readFileSync(fileIn(data, "sessions", SESSION, "state.json"), "utf8");
  const partial = await call(handler, "compress", { content: "m00001–m00040 早期调研\n- 试图部分折叠" + "\n- 细节".repeat(12) });
  assert.equal(partial.ok, false, "前沿追加模式应拒绝留尾的局部折叠");
  assert.match(partial.text, /ENTIRE frontier range m00001–m00116/);
  assert.equal(fs.readFileSync(fileIn(data, "sessions", SESSION, "state.json"), "utf8"), snapBefore, "局部拒绝不改状态");

  // compress：覆盖全部前沿（m00001–m00116），最近 3 步留着不折
  const c = await call(handler, "compress", { content: "m00001–m00116 早期调研\n- 用户要做的东西\n- 试过什么\n- 结论" + "\n- 细节".repeat(12) });
  assert.equal(c.ok, true, c.text);
  assert.match(c.text, /1 block\(s\)/);
  const st = readState(data);
  assert.equal(st.blocks.length, before + 1, "新状态已写回会话目录");
  assert.equal(st.blocks[st.blocks.length - 1].tier, 1);

  // 网关的下一个请求：被盖住的消息不见了，原位是摘要
  const ctx = { agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session: SESSION };
  const out = gw.runSummaryRequest({ body: body(60, 900), ctx, o, protocol: "anthropic", pluginDir: GATEWAY });
  assert.ok(out, "仍是摘要模式");
  const all = out.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }])).map((b) => (b.type === "text" ? b.text : b.type === "tool_result" && typeof b.content === "string" ? b.content : ""));
  assert.ok(all.some((t) => t.includes("[Compressed conversation section] — 早期调研")), "视图里有摘要");
  assert.ok(!all.some((t) => /^<acp [^>]*>m0000[1-9]<\/acp>/.test(t)), "被盖住的消息不再可见");
  assert.equal(out.info.blocks, 1);

  // 拒绝：摘要过短 → 状态不变
  const snapshot = fs.readFileSync(fileIn(data, "sessions", SESSION, "state.json"), "utf8");
  const bad = await call(handler, "compress", { content: "m00001–m00116\nshort" });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /Summary too short/);
  assert.equal(fs.readFileSync(fileIn(data, "sessions", SESSION, "state.json"), "utf8"), snapshot, "失败不改状态");
});

test("端到端：search_context 找块，decompress 取回原文，expand 把块展开", { skip: !hasGateway }, async () => {
  const data = fileIn(tmpDir(), "data");
  setEnv("SWITCHMAN_DATA_DIR", data);
  resetKernelCache();
  const o = await seed(data);
  const handler = createHandler();
  const c = await call(handler, "compress", { content: "m00001–m00121 token 认证流程\n- 刷新 token 的做法\n- 结论" + "\n- 细节".repeat(12) });
  assert.equal(c.ok, true, c.text);

  const s = await call(handler, "search_context", { query: "token 认证" });
  assert.equal(s.ok, true);
  assert.match(s.text, /b1/);

  const d = await call(handler, "decompress", { blockId: "b1" });
  assert.equal(d.ok, true);
  assert.match(d.text, /\[m00001 assistant Bash\]/);
  assert.match(d.text, /truncated at m\d+/, "超长会截断并说明续读位置");
  assert.equal(readState(data).blocks[0].active, true, "只读 decompress 不改状态");

  const x = await call(handler, "decompress", { blockId: "b1", expand: true });
  assert.equal(x.ok, true);
  assert.equal(readState(data).blocks[0].active, false, "expand 把块设为未激活");
  const ctx = { agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session: SESSION };
  const out = gw.runSummaryRequest({ body: body(60, 900), ctx, o, protocol: "anthropic", pluginDir: GATEWAY });
  assert.equal(out.info.blocks, 0);
  assert.ok(out.body.messages.length > 60, "消息都回来了");
});

test("端到端：用块 id 做边界的 compress 把两个连续追加的 T1 块蒸馏成一个 T2 块", { skip: !hasGateway }, async () => {
  const data = fileIn(tmpDir(), "data");
  setEnv("SWITCHMAN_DATA_DIR", data);
  resetKernelCache();
  const o = optsMod.resolveOptions({ archiveDir: fileIn(data, "archive"), sessionsDir: fileIn(data, "sessions"), kernelDir: fileIn(data, "kernel") });
  const ctx = { agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session: SESSION };
  // 阶段 1：30 轮对话 → 折叠全部前沿成 b1（最近 3 步 m00057–m00061 留着）
  const b = body(30, 900);
  assert.ok(gw.runSummaryRequest({ body: b, ctx, o, protocol: "anthropic", pluginDir: GATEWAY }));
  const handler = createHandler();
  const c1 = await call(handler, "compress", { content: "m00001–m00056 登录态排查\n- 复现与定位\n- 结论" + "\n- 细节".repeat(12) });
  assert.equal(c1.ok, true, c1.text);
  // 阶段 2：继续追加 30 轮 → 折叠新增全部前沿成 b2（上一轮留下的 m00057 起并入；新的最近 3 步 m00119–m00123 留着）
  moreRounds(b, 30, 900, "next phase");
  assert.ok(gw.runSummaryRequest({ body: b, ctx, o, protocol: "anthropic", pluginDir: GATEWAY }));
  const c2 = await call(handler, "compress", { content: "m00057–m00118 导出超时排查\n- 复现与定位\n- 结论" + "\n- 细节".repeat(12) });
  assert.equal(c2.ok, true, c2.text);
  assert.deepEqual(
    readState(data).blocks.map((x) => x.tier),
    [1, 1],
  );

  const t2 = await call(handler, "compress", {
    content: "b1–b2 前两轮排查汇总\n- 登录态：token 迁到 localStorage，登出走广播，因为 sessionStorage 跨标签页拿不到\n- 导出超时：改成分页流式导出，因为一次性组装大报表会超时\n- 约束：后端刷新接口保持不变",
  });
  assert.equal(t2.ok, true, t2.text);
  const st = readState(data);
  assert.equal(st.blocks.length, 3);
  assert.equal(st.blocks[2].tier, 2, "块边界的调用产出上一层");
  assert.equal(st.blocks[2].blockId, "b3");
  assert.deepEqual(st.blocks[2].directBlockIds, ["b1", "b2"]);
  assert.equal(st.blocks.filter((x) => x.active).length, 1, "两个 T1 块都已并入 T2");

  // 下一个请求（同一份历史）：视图里只剩 T2 的摘要，T1 摘要不再重复出现
  const out = gw.runSummaryRequest({ body: b, ctx, o, protocol: "anthropic", pluginDir: GATEWAY });
  const all = out.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }])).map((p) => p.text || "");
  assert.equal(all.filter((t) => t.includes("[Compressed conversation section]")).length, 1);
  assert.ok(all.some((t) => t.includes("前两轮排查汇总")));

  const s = await call(handler, "search_context", { query: "localStorage" });
  assert.match(s.text, /b3/);
  const d = await call(handler, "decompress", { blockId: "b3" });
  assert.equal(d.ok, true);
  assert.match(d.text, /\[m00001 assistant Bash\]/, "T2 块的取回一直追到最初的原文");
});

/** 让网关处理一个请求，建立会话数据并发布内核；返回网关用的配置 */
async function seed(data) {
  const o = optsMod.resolveOptions({ archiveDir: fileIn(data, "archive"), sessionsDir: fileIn(data, "sessions"), kernelDir: fileIn(data, "kernel") });
  const ctx = { agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session: SESSION };
  const out = gw.runSummaryRequest({ body: body(60, 900), ctx, o, protocol: "anthropic", pluginDir: GATEWAY });
  assert.ok(out, "网关应走摘要模式");
  return o;
}

function readState(data) {
  return JSON.parse(fs.readFileSync(fileIn(data, "sessions", SESSION, "state.json"), "utf8"));
}

/** 在请求体后面再接若干轮工具往返（历史只追加，和真实会话一样），可以夹一条新的用户消息 */
function moreRounds(b, count, size, lead) {
  if (lead) b.messages.push({ role: "user", content: lead });
  for (let i = 0; i < count; i++) {
    const n = "x" + b.messages.length + "_" + i;
    b.messages.push({ role: "assistant", content: [{ type: "tool_use", id: n, name: "Bash", input: { command: "echo " + n } }] });
    b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: n, content: toolText(size, n) }] });
  }
  b.messages.push({ role: "assistant", content: "done again" });
  return b;
}

test("端到端：摘要模式默认关闭原地 CCR 折叠以保护前缀缓存；显式开启 ccrInSummaries 时大结果出新鲜区也不重置会话", { skip: !hasGateway }, async () => {
  // 1. 默认配置：摘要模式下不跑 CCR（避免原地改写旧工具结果打穿前缀缓存）
  const dataDef = fileIn(tmpDir(), "data-def");
  setEnv("SWITCHMAN_DATA_DIR", dataDef);
  resetKernelCache();
  const oDef = optsMod.resolveOptions({ archiveDir: fileIn(dataDef, "archive"), sessionsDir: fileIn(dataDef, "sessions"), kernelDir: fileIn(dataDef, "kernel") });
  const ctx = { agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session: SESSION };
  const bDef = moreRounds(moreRounds(body(1, 6000), 10, 600, "please continue"), 30, 700, "go on");
  const defOut = gw.runSummaryRequest({ body: bDef, ctx, o: oDef, protocol: "anthropic", pluginDir: GATEWAY });
  assert.equal(defOut.info.folded, 0, "默认摘要模式不应原地 CCR 折叠旧结果");

  // 2. 显式开启 ccrInSummaries：占位符改写工具结果时，内容 id 按改写前原文算，会话不重置、块保留
  const data = fileIn(tmpDir(), "data");
  setEnv("SWITCHMAN_DATA_DIR", data);
  resetKernelCache();
  const o = optsMod.resolveOptions({ archiveDir: fileIn(data, "archive"), sessionsDir: fileIn(data, "sessions"), kernelDir: fileIn(data, "kernel"), ccrInSummaries: true });
  const send = (b) => gw.runSummaryRequest({ body: b, ctx, o, protocol: "anthropic", pluginDir: GATEWAY });
  const b = moreRounds(body(1, 6000), 10, 600, "please continue");
  const first = send(b);
  assert.equal(first.info.folded, 0, "新鲜区里的大结果不被 CCR 折");
  const handler = createHandler();
  const c = await call(handler, "compress", { content: "m00001–m00025 大结果排查\n- 结论" + "\n- 细节".repeat(12) });
  assert.equal(c.ok, true, c.text);
  assert.equal(readState(data).blocks.length, 1);
  // 历史继续追加三十轮：大结果离开新鲜区，CCR 把它换成占位符
  moreRounds(b, 30, 700, "go on");
  const next = send(b);
  assert.ok(next.info.folded >= 1, "显式开启 ccrInSummaries 时，大结果离开新鲜区后应被 CCR 折叠");
  assert.equal(next.info.generation, "continue", "内容 id 按改写前的原文算，不该被当成新会话");
  assert.equal(next.info.blocks, 1, "块保留");
  assert.equal(readState(data).blocks.length, 1, "会话数据里的块保留");
  const wire = JSON.stringify(next.body);
  assert.equal(wire.includes("t0 000001"), false, "被盖住的原文不再发送");
  assert.equal(next.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }])).filter((p) => (p.text || "").includes("[Compressed conversation section]")).length, 1, "摘要仍在视图里");
});
