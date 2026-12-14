// 构建面板：把 ext-apps 运行时与页面代码打成单个自包含的 ui/panel.html。
// 用法：npm run build（产物入库，ZCode 通过 resources/read 读取它）。
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const pkg = JSON.parse(read("package.json"));

const result = await build({
  entryPoints: [path.join(root, "ui/src/main.js")],
  bundle: true,
  write: false,
  format: "iife",
  target: "es2020",
  platform: "browser",
  minify: !process.env.SWITCHMAN_PANEL_DEBUG, // 调试面板时设 SWITCHMAN_PANEL_DEBUG=1，保留可读的调用栈
  legalComments: "none",
  define: {
    __PANEL_VERSION__: JSON.stringify(pkg.version),
    "process.env.NODE_ENV": '"production"',
  },
});

// 内联 script 里不能出现真实的闭合标签
const js = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = read("ui/src/index.html")
  .replace("__SWITCHMAN_CSS__", () => read("ui/src/styles.css"))
  .replace("__SWITCHMAN_JS__", () => js);
const out = path.join(root, "ui/panel.html");
fs.writeFileSync(out, html);
console.log("ui/panel.html " + (Buffer.byteLength(html) / 1024).toFixed(1) + " KB (v" + pkg.version + ")");
