import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { PANEL_URI, HTML_MIME } from "../lib/panel.mjs";

// 清单三处版本要一致，侧栏面板的声明要和服务端真正提供的资源对得上。

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const read = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, name), "utf8"));
const manifest = read(".zcode-plugin/plugin.json");
const marketplace = read("marketplace.json");
const pkg = read("package.json");
// ZCode 侧栏图标是一张固定表（取自官方 zcode.cjs）；不在表里的图标不会显示
const ICONS = new Set(["activity", "bell", "bot", "chart-bar", "chart-pie", "pie-chart", "clock", "cpu", "database", "eye", "file-text", "gauge", "git-branch", "git-merge", "git-pull-request", "globe", "info", "layers", "list", "log-in", "log-out", "message-square", "puzzle", "sparkles", "terminal", "timer", "zap"]);

test("三份清单的版本与名称一致", () => {
  assert.equal(manifest.version, pkg.version);
  const entry = marketplace.plugins.find((p) => p.name === manifest.name);
  assert.ok(entry, "市场清单里有这个插件");
  assert.equal(entry.version, manifest.version);
  assert.equal(entry.source, ".");
  assert.equal(marketplace.name, manifest.name);
});

test("MCP 服务键等于插件名，alwaysLoad 打开", () => {
  const server = manifest.mcpServers[manifest.name];
  assert.ok(server, "服务键必须等于插件名");
  assert.equal(server.alwaysLoad, true);
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, ["${CLAUDE_PLUGIN_ROOT}/mcp/server.mjs"]);
});

test("侧栏面板声明指向服务端真的提供的资源", () => {
  const surface = manifest.ui && manifest.ui.surfaces && manifest.ui.surfaces[0];
  assert.ok(surface, "清单里有 ui.surfaces");
  assert.equal(surface.id, "context-dna");
  assert.equal(surface.server, manifest.name);
  assert.equal(surface.resourceUri, PANEL_URI);
  assert.equal(surface.availability, "session");
  assert.ok(ICONS.has(surface.icon), "图标在 ZCode 的固定表里");
  assert.equal(surface.title["zh-CN"], "上下文 DNA");
  assert.equal(surface.title["en-US"], "Context DNA");
  assert.equal(HTML_MIME, "text/html;profile=mcp-app");
});

test("面板产物已构建、单文件、离线可用", () => {
  const html = fs.readFileSync(path.join(ROOT, "ui/panel.html"), "utf8");
  assert.ok(html.length > 200000, "产物是打包过 ext-apps 的完整页面");
  assert.ok(html.indexOf('<div id="app"></div>') >= 0);
  assert.ok(html.indexOf("__SWITCHMAN_JS__") < 0 && html.indexOf("__SWITCHMAN_CSS__") < 0, "占位符都已替换");
  // 不许有外链脚本与样式（宿主 CSP 不放行，面板也必须离线可用）
  assert.ok(!/<script[^>]+src=/i.test(html), "没有外链脚本");
  assert.ok(!/<link[^>]+rel="stylesheet"/i.test(html), "没有外链样式");
  assert.ok(!/@import\s+url\(/i.test(html), "没有 @import");
});
