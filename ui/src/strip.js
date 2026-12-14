// 上下文条带：按模型阅读顺序把整个上下文平铺成一条，每段宽度正比于 token
import { h } from "./dom.js";
import { cssVar } from "./theme.js";
import { CAT_ORDER, CAT_LABEL, stripSegments, segmentAt } from "./scale.js";
import { fmtInt, fmtPct, clamp } from "./format.js";

const FIXED_H = 8; // 上面一行：系统提示 + 工具声明
const GAP = 4;
const MAIN_H = 38; // 下面一行：视图里的每一条
export const STRIP_H = FIXED_H + GAP + MAIN_H;

export class StripChart {
  constructor(root, opts = {}) {
    this.onSelect = opts.onSelect || null;
    this.data = { fixed: [], items: [], total: 0, scaleTotal: 0 };
    this.segs = [];
    this.hover = -1;
    this.canvas = h("canvas", {
      class: "strip-canvas",
      role: "img",
      tabindex: "0",
      "aria-label": "上下文阅读顺序条带",
    });
    this.tip = h("div", { class: "chart-tip", hidden: true });
    root.classList.add("strip");
    root.append(this.canvas, this.tip);
    this.canvas.addEventListener("pointermove", (e) => {
      const y = e.offsetY;
      this.setHover(y >= FIXED_H + GAP ? segmentAt(this.segs, e.offsetX) : -1, e.offsetX);
    });
    this.canvas.addEventListener("pointerleave", () => this.setHover(-1));
    this.canvas.addEventListener("click", () => {
      if (this.hover >= 0 && this.onSelect) this.onSelect(this.segs[this.hover].item);
    });
    this.canvas.addEventListener("keydown", (e) => this.onKey(e));
    this.ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => this.draw()) : null;
    if (this.ro) this.ro.observe(root);
  }

  /** fixed = [{cat, v}]；items = 视图条目；scaleTotal = 两行共用的满宽基准（系统提示 + 工具声明 + 视图总量） */
  setData({ fixed, items, scaleTotal }) {
    this.data = { fixed: fixed || [], items: items || [], total: (items || []).reduce((s, it) => s + (it.tokens || 0), 0), scaleTotal: scaleTotal || 0 };
    if (this.hover >= this.data.items.length) this.hover = -1;
    this.draw();
  }

  setHover(i, pointerX) {
    if (i === this.hover) return;
    this.hover = i;
    this.draw();
    if (i < 0 || !this.segs[i]) {
      this.tip.hidden = true;
      return;
    }
    const it = this.segs[i].item;
    const lines = tipLines(it, this.data.total);
    this.tip.replaceChildren(
      h("div", { class: "tip-head", text: lines.head }),
      h("div", { class: "tip-meta", text: lines.meta }),
      h("div", { class: "tip-preview", text: lines.preview, hidden: !lines.preview }),
    );
    this.tip.hidden = false;
    const w = this.width || 0;
    const left = clamp((pointerX || this.segs[i].x0) + 12, 4, Math.max(4, w - this.tip.offsetWidth - 4));
    this.tip.style.left = left + "px";
    this.tip.style.top = STRIP_H + 6 + "px";
  }

  onKey(e) {
    const n = this.segs.length;
    if (!n) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const next = e.key === "ArrowRight" ? Math.min(n - 1, this.hover + 1) : Math.max(0, this.hover - 1);
      this.setHover(next, this.segs[next] ? (this.segs[next].x0 + this.segs[next].x1) / 2 : 0);
    } else if ((e.key === "Enter" || e.key === " ") && this.hover >= 0 && this.onSelect) {
      e.preventDefault();
      this.onSelect(this.segs[this.hover].item);
    }
  }

  draw() {
    const c = this.canvas;
    const w = Math.floor(c.clientWidth || (c.parentElement && c.parentElement.clientWidth) || 0);
    if (w <= 0) return;
    this.width = w;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(w * dpr);
    const ph = Math.round(STRIP_H * dpr);
    if (c.width !== pw || c.height !== ph) {
      c.width = pw;
      c.height = ph;
    }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, STRIP_H);
    const col = palette();
    const mainY = FIXED_H + GAP;
    const scale = this.data.scaleTotal > 0 ? w / this.data.scaleTotal : 0;

    // 上面一行：固定开销，与下面同一比例尺
    let x = 0;
    for (const f of this.data.fixed) {
      const fw = (f.v || 0) * scale;
      if (fw <= 0) continue;
      g.fillStyle = col.cat[f.cat] || col.cat.other;
      g.fillRect(x, 0, fw, FIXED_H);
      x += fw;
    }

    g.fillStyle = col.track;
    g.fillRect(0, mainY, w, MAIN_H);
    this.segs = stripSegments(this.data.items, w);
    const hatch = this.data.items.some((it) => it.cat === "folded") ? hatchPattern(col.cat.foldedLine, col.cat.folded) : null;
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i];
      const it = s.item;
      const x0 = Math.round(s.x0);
      const x1 = Math.max(x0 + 1, Math.round(s.x1));
      const fill = col.cat[it.cat] || col.cat.other;
      if (it.cat === "folded" && hatch) {
        g.fillStyle = hatch;
        g.fillRect(x0, mainY, x1 - x0, MAIN_H);
      } else {
        g.fillStyle = fill;
        g.fillRect(x0, mainY, x1 - x0, MAIN_H);
      }
      if (it.cat === "summary") {
        if (i > 0) {
          // 相邻摘要块之间留 1px 缝，能看出是几块
          g.fillStyle = col.surface;
          g.fillRect(x0, mainY, 1, MAIN_H);
        }
        if (x1 - x0 >= 30) {
          g.fillStyle = col.onSummary;
          g.font = "600 12px " + col.mono;
          g.textAlign = "center";
          g.textBaseline = "middle";
          g.fillText("T" + (it.tier || 1), (x0 + x1) / 2, mainY + MAIN_H / 2 + 0.5);
        }
      }
    }

    if (this.hover >= 0 && this.segs[this.hover]) {
      const s = this.segs[this.hover];
      const x0 = Math.round(s.x0);
      const x1 = Math.max(x0 + 1, Math.round(s.x1));
      g.fillStyle = "rgba(255,255,255,0.28)";
      g.fillRect(x0, mainY, x1 - x0, MAIN_H);
      g.fillStyle = col.fg;
      g.fillRect(Math.max(0, x0 - 1), 0, 1, STRIP_H);
      g.fillRect(Math.min(w - 1, x1), 0, 1, STRIP_H);
    }
    const counts = {};
    for (const it of this.data.items) counts[it.cat] = (counts[it.cat] || 0) + 1;
    const parts = Object.keys(counts).map((cat) => (CAT_LABEL[cat] || cat) + " " + counts[cat] + " 条");
    this.canvas.setAttribute("aria-label", "上下文条带，共 " + this.data.items.length + " 条：" + parts.join("，"));
  }

  destroy() {
    if (this.ro) this.ro.disconnect();
  }
}

function tipLines(it, total) {
  let head;
  if (it.cat === "summary") head = (it.blockId || "摘要块") + " · 摘要块 T" + (it.tier || 1) + (it.n ? " · " + it.n + " 条消息" : "");
  else head = (it.ref || "—") + " · " + (CAT_LABEL[it.cat] || it.cat) + (it.tool ? " · " + it.tool : "");
  const meta = [fmtInt(it.tokens) + " tok", fmtPct(total > 0 ? it.tokens / total : 0, 1)];
  if (it.cat === "summary" && it.orig) meta.push("压缩前 " + fmtInt(it.orig));
  if (it.cat === "folded" && it.orig) meta.push("原文 " + fmtInt(it.orig));
  if (it.inj) meta.push("含注入 " + fmtInt(it.inj));
  return { head, meta: meta.join(" · "), preview: it.preview && it.cat !== "summary" ? it.preview : "" };
}

let paletteCache = null;

function palette() {
  if (paletteCache) return paletteCache;
  const cat = {};
  for (const c of CAT_ORDER) cat[c] = cssVar("--cat-" + c);
  paletteCache = {
    cat,
    foldedLine: cssVar("--cat-folded-line"),
    onSummary: cssVar("--on-summary"),
    track: cssVar("--strip-track"),
    surface: cssVar("--surface"),
    fg: cssVar("--fg"),
    mono: cssVar("--z-mono"),
  };
  return paletteCache;
}

/** 主题变化后清掉缓存，下一次绘制重新取色 */
export function resetPalette() {
  paletteCache = null;
}

function hatchPattern(line, bg) {
  const p = document.createElement("canvas");
  p.width = 6;
  p.height = 6;
  const g = p.getContext("2d");
  g.fillStyle = bg;
  g.fillRect(0, 0, 6, 6);
  g.strokeStyle = line;
  g.lineWidth = 1.2;
  g.beginPath();
  g.moveTo(-1, 7);
  g.lineTo(7, -1);
  g.moveTo(-1, 1);
  g.lineTo(1, -1);
  g.moveTo(5, 7);
  g.lineTo(7, 5);
  g.stroke();
  const ctx = document.createElement("canvas").getContext("2d");
  return ctx.createPattern(p, "repeat");
}
