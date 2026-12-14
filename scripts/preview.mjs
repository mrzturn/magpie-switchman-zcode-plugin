// 生成脱离 ZCode 也能打开的面板预览页：把真实会话的数据注入构建产物（只写输出文件，不改 ui/panel.html）。
// 用法：npm run preview [-- 会话key [输出路径]]
// 不给会话 key 时取最近活跃的会话；默认输出到系统临时目录下的 switchman-panel-preview.html。
// 预览页支持 ?tab=overview|timeline|items|events 与 ?theme=light|dark，方便用无头浏览器逐屏截图核对；
// 页面里的 JS 报错会收集到 window.__errs，并作为红条贴在页面底部。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPanel } from "../lib/panel.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_FILE = path.join(ROOT, "ui", "panel.html");
const MESSAGE_DETAILS = 8; // 预览里带上前几条消息的全文，够展开核对
const BLOCK_DETAILS = 60;

const wantKey = process.argv[2] || null;
const outFile = process.argv[3] || path.join(os.tmpdir(), "switchman-panel-preview.html");

const panel = createPanel({});
const list = await panel.sessions();
if (!list.ok) throw new Error(list.error);
const sessions = list.data.sessions;
const key = (wantKey && sessions.some((it) => it.key === wantKey) ? wantKey : null) || (sessions[0] ? sessions[0].key : null);

let state = null;
const details = {};
if (key) {
  const st = await panel.snapshot(key);
  if (!st.ok) throw new Error(st.error);
  state = st.data;
  const route = (kind, id) => kind + "/" + encodeURIComponent(key) + "/" + encodeURIComponent(id) + ".json";
  const plain = state.view ? state.view.items.filter((it) => it.cat !== "summary") : [];
  for (const it of plain.slice(0, MESSAGE_DETAILS)) {
    const m = await panel.message(key, it.id);
    if (m.ok) details[route("message", it.id)] = m.data;
  }
  for (const b of state.blocks.slice(0, BLOCK_DETAILS)) {
    const bl = await panel.block(key, b.id);
    if (bl.ok) details[route("block", b.id)] = bl.data;
  }
}

const json = JSON.stringify({ sessions, bound: null, state, details }).replace(/<\/script/gi, "<\\/script");
const catcher =
  '<script>window.__errs=[];window.addEventListener("error",function(e){window.__errs.push(String(e.message||e));' +
  'var d=document.createElement("div");d.className="preview-error";d.textContent="JS 错误："+(e.message||e)+" @ "+(e.filename||"")+":"+e.lineno;document.documentElement.appendChild(d);});' +
  'window.addEventListener("unhandledrejection",function(e){window.__errs.push(String(e.reason&&e.reason.message||e.reason));' +
  'var d=document.createElement("div");d.className="preview-error";d.textContent="未处理的 Promise 拒绝："+(e.reason&&e.reason.message||e.reason);document.documentElement.appendChild(d);});' +
  // 载入后量一遍横向溢出：视口宽度、文档滚动宽度，以及越出视口右缘的元素（隐藏在 #preview-layout 里，供 --dump-dom 读取）
  'window.addEventListener("load",function(){setTimeout(function(){var vw=document.documentElement.clientWidth;' +
  'var out=["viewport="+vw+" scrollWidth="+document.documentElement.scrollWidth];var els=document.querySelectorAll("body *");' +
  'for(var i=0;i<els.length;i++){var el=els[i],r=el.getBoundingClientRect();' +
  'if(r.width>0&&r.right>vw+0.5){out.push(el.tagName.toLowerCase()+(el.className&&typeof el.className==="string"?"."+el.className.trim().split(/\\s+/).join("."):"")+" right="+Math.round(r.right)+" w="+Math.round(r.width));if(out.length>16)break;}}' +
  'var d=document.createElement("div");d.id="preview-layout";d.style.display="none";d.textContent=out.join("\\n");document.documentElement.appendChild(d);},2500);});</script>' +
  '<style>.preview-error{position:fixed;left:0;right:0;bottom:0;z-index:9999;background:#e03131;color:#fff;font:12px/1.5 ui-monospace,Menlo,monospace;padding:6px 10px;white-space:pre-wrap}</style>';

const html = fs.readFileSync(PANEL_FILE, "utf8");
const at = html.indexOf("<script>");
if (at < 0) throw new Error("ui/panel.html 里没有找到 <script>，请先 npm run build");
const page = html.slice(0, at) + catcher + '<script>window.__SWITCHMAN_PREVIEW__ = ' + json + ";</script>" + html.slice(at);
fs.writeFileSync(outFile, page, "utf8");

const size = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : (n / 1024).toFixed(0) + " KB");
console.log(
  "预览页：" +
    outFile +
    "（" +
    size(Buffer.byteLength(page)) +
    "）\n" +
    (key
      ? "会话 " + key + " · " + (state.timeline ? state.timeline.length + " 步" : "") + " · " + (state.view ? state.view.items.length + " 条目" : "") + " · 明细 " + Object.keys(details).length + " 条"
      : "没有任何会话数据（预览的是空状态）"),
);
