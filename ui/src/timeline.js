// 时间线：每个完成的模型请求一根堆叠柱，标出折叠、生成摘要块、蒸馏、内核提示等事件
import { h } from "./dom.js";
import { cssVar } from "./theme.js";
import { CAT_ORDER, CAT_LABEL, catTotals, sumValues, niceScale, limitScale, barLayout, stepLabelStride, deltas } from "./scale.js";
import { fmtInt, fmtK, fmtTime, fmtDur, fmtSigned, clamp } from "./format.js";

const PAD = { l: 48, r: 14, t: 24, b: 50 };
const DELTA_H = 18; // 柱子下方的「较上一步增减」条带
const NUDGE_Y = 6;
const MARK_Y = 15;

export class TimelineChart {
  constructor(root, opts = {}) {
    this.onHover = opts.onHover || null;
    this.onPin = opts.onPin || null;
    this.steps = [];
    this.limits = null;
    this.range = "all"; // "all" | 50 | 20
    this.scaleMode = "auto"; // "auto" | "limit"
    this.hover = -1;
    this.pinned = -1;
    this.geom = null;
    this.canvas = h("canvas", { class: "timeline-canvas", role: "img", tabindex: "0", "aria-label": "上下文时间线" });
    this.tip = h("div", { class: "chart-tip chart-tip-wide", hidden: true });
    root.classList.add("timeline");
    root.append(this.canvas, this.tip);
    this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
    this.canvas.addEventListener("pointerleave", () => this.setHover(-1));
    this.canvas.addEventListener("click", () => this.togglePin());
    this.canvas.addEventListener("keydown", (e) => this.onKey(e));
    this.ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => this.draw()) : null;
    if (this.ro) this.ro.observe(root);
  }

  setData({ steps, limits }) {
    this.steps = steps || [];
    this.limits = limits || null;
    if (this.hover >= this.steps.length) this.hover = -1;
    if (this.pinned >= this.steps.length) this.pinned = -1;
    this.draw();
  }

  setRange(mode) {
    this.range = mode;
    this.draw();
  }

  setScale(mode) {
    this.scaleMode = mode;
    this.draw();
  }

  setPinned(i) {
    this.pinned = i;
    this.draw();
    if (this.onPin) this.onPin(i >= 0 && this.steps[i] ? this.steps[i] : null);
  }

  togglePin() {
    if (this.hover < 0) {
      this.setPinned(-1);
      return;
    }
    this.setPinned(this.hover === this.pinned ? -1 : this.hover);
  }

  /** 当前显示的 steps 下标区间（含两端） */
  window() {
    const n = this.steps.length;
    if (this.range === "all" || n <= this.range) return [0, Math.max(0, n - 1)];
    return [n - this.range, n - 1];
  }

  onMove(e) {
    if (!this.geom) return;
    const { L, a, plot } = this.geom;
    const x = e.offsetX;
    const y = e.offsetY;
    const inside = x >= plot.x0 && x <= plot.x1 && y >= plot.y0 - 22 && y <= plot.y1 + DELTA_H + 14;
    if (!inside) {
      this.setHover(-1);
      return;
    }
    const i = L.iOf(x);
    this.setHover(i < 0 ? -1 : a + i, x, y);
  }

  setHover(i, x, y) {
    if (i === this.hover) return;
    this.hover = i;
    this.draw();
    if (i < 0 || !this.steps[i]) {
      this.tip.hidden = true;
      if (this.onHover) this.onHover(-1);
      return;
    }
    this.tip.replaceChildren(...stepTip(this.steps[i]).filter(Boolean));
    this.tip.hidden = false;
    const { W, H } = this.geom;
    const tw = this.tip.offsetWidth;
    const th = this.tip.offsetHeight;
    this.tip.style.left = clamp(x + 16 - (x + 16 + tw > W - 4 ? tw + 24 : 0), 4, Math.max(4, W - tw - 4)) + "px";
    this.tip.style.top = clamp(y + 14, 4, Math.max(4, H - th - 4)) + "px";
    if (this.onHover) this.onHover(i);
  }

  onKey(e) {
    const n = this.steps.length;
    if (!n) return;
    if (e.key === "Escape") {
      this.setPinned(-1);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    let next = this.hover < 0 ? n - 1 : this.hover + (e.key === "ArrowRight" ? 1 : -1);
    next = clamp(next, 0, n - 1);
    const [a] = this.window();
    if (next < a) this.range = "all"; // 键盘走到窗口之外就把范围放开
    this.geom = null;
    this.draw();
    const g = this.geom;
    if (g) {
      const bar = g.L.bars[next - g.a];
      this.setHover(next, bar ? bar.cx : g.plot.x0, bar ? bar.top : g.plot.y0);
    }
  }

  draw() {
    const c = this.canvas;
    const W = Math.floor(c.clientWidth || 0);
    const H = Math.floor(c.clientHeight || 0);
    if (W < 60 || H < 60) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(W * dpr);
    const ph = Math.round(H * dpr);
    if (c.width !== pw || c.height !== ph) {
      c.width = pw;
      c.height = ph;
    }
    const g = c.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const col = palette();
    const plot = { x0: PAD.l, x1: W - PAD.r, y0: PAD.t, y1: H - PAD.b };
    this.geom = null;
    this.tip.hidden = true;
    const n = this.steps.length;
    if (n === 0) {
      g.fillStyle = col.fg2;
      g.font = "14px " + col.sans;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText("还没有完成的步骤", W / 2, (plot.y0 + plot.y1) / 2);
      this.canvas.setAttribute("aria-label", "上下文时间线：还没有完成的步骤");
      return;
    }
    const [a, b] = this.window();
    const view = this.steps.slice(a, b + 1);
    const lim = this.limits || {};
    let maxV = 0;
    for (const s of view) maxV = Math.max(maxV, s.estTotal || 0, s.usage ? s.usage.input || 0 : 0);
    let scale;
    if (this.scaleMode === "limit" && lim.limit > 0) {
      scale = limitScale(lim.limit, 5);
    } else {
      // 提示线、紧急线离数据不远时纳入纵轴，「还剩多少」一眼可见（太远就不纳入，免得柱子被压扁）
      let top = maxV * 1.12 || 1;
      if (lim.nudge > 0 && lim.nudge <= maxV * 1.3) top = Math.max(top, lim.nudge * 1.04);
      if (lim.emergency > 0 && lim.emergency <= maxV * 1.3) top = Math.max(top, lim.emergency * 1.04);
      scale = niceScale(top, 5);
    }
    const yMax = scale.max;
    const L = barLayout(view, plot.x0, plot.x1, plot.y0, plot.y1, yMax);
    this.geom = { L, a, b, plot, W, H };
    const yOf = (v) => plot.y1 - (v / yMax) * (plot.y1 - plot.y0);

    g.font = "12px " + col.sans;
    g.textBaseline = "middle";
    g.lineWidth = 1;
    for (const t of scale.ticks) {
      const y = Math.round(yOf(t)) + 0.5;
      g.strokeStyle = t === 0 ? col.borderStrong : col.border;
      g.beginPath();
      g.moveTo(plot.x0, y);
      g.lineTo(plot.x1, y);
      g.stroke();
      g.fillStyle = col.fg2;
      g.textAlign = "right";
      g.fillText(fmtK(t), plot.x0 - 8, y);
    }

    const threshold = (v, color, label) => {
      if (!(v > 0) || v > yMax * 0.999) return;
      const y = Math.round(yOf(v)) + 0.5;
      g.save();
      g.strokeStyle = color;
      g.setLineDash([4, 4]);
      g.beginPath();
      g.moveTo(plot.x0, y);
      g.lineTo(plot.x1, y);
      g.stroke();
      g.restore();
      g.fillStyle = color;
      g.textAlign = "right";
      // 标签默认画在线的上方；线太靠上时改画在下方，免得压到顶部的提示点和摘要块标记
      const above = y - plot.y0 > 26;
      g.textBaseline = above ? "bottom" : "top";
      g.fillText(label, plot.x1, above ? y - 4 : y + 4);
      g.textBaseline = "middle";
    };
    threshold(lim.nudge, col.fg2, "提示线 " + fmtK(lim.nudge));
    threshold(lim.emergency, col.danger, "紧急线 " + fmtK(lim.emergency));

    for (const bar of L.bars) {
      if (!(view[bar.i].events || []).some((e) => e.t === "reset")) continue;
      const x = Math.round(bar.cx) + 0.5;
      g.save();
      g.strokeStyle = col.borderStrong;
      g.setLineDash([2, 4]);
      g.beginPath();
      g.moveTo(x, plot.y0 - 18);
      g.lineTo(x, plot.y1);
      g.stroke();
      g.restore();
    }

    if (this.pinned >= a && this.pinned <= b) {
      const bar = L.bars[this.pinned - a];
      if (bar) {
        g.fillStyle = col.hoverBg;
        g.fillRect(bar.x, plot.y0, bar.w, plot.y1 - plot.y0);
      }
    }

    const hatch = view.some((s) => s.est && s.est.folded > 0) ? hatchPattern(col.cat.foldedLine, col.cat.folded) : null;
    for (const bar of L.bars) {
      if (bar.segs.length) {
        // 段与段之间用同一组整数边界，避免缩放下出现细缝
        const bounds = [bar.segs[0].y1];
        for (const seg of bar.segs) bounds.push(seg.y0);
        for (let k = 0; k < bar.segs.length; k++) {
          const yTop = Math.round(bounds[k + 1]);
          const yBot = Math.round(bounds[k]);
          if (yBot - yTop <= 0) continue;
          g.fillStyle = bar.segs[k].cat === "folded" && hatch ? hatch : col.cat[bar.segs[k].cat] || col.cat.other;
          g.fillRect(bar.x, yTop, bar.w, yBot - yTop);
        }
      }
      if (view[bar.i].ccr > 0) {
        // 这一步新折叠的工具结果：柱底一道绿边
        g.fillStyle = col.cat.foldedLine;
        g.fillRect(bar.x, plot.y1 - 3, bar.w, 3);
      }
    }

    const pts = L.bars.filter((bar) => bar.actualY != null);
    if (pts.length) {
      g.strokeStyle = col.fg;
      g.lineWidth = 1.2;
      g.lineJoin = "round";
      g.beginPath();
      pts.forEach((bar, k) => (k ? g.lineTo(bar.cx, bar.actualY) : g.moveTo(bar.cx, bar.actualY)));
      g.stroke();
      // 步数多、柱子细的时候只画线：圆点盖在细柱上会压过堆叠色
      if (L.slot >= 5) {
        for (const bar of pts) {
          g.fillStyle = col.fg;
          g.beginPath();
          g.arc(bar.cx, bar.actualY, 1.8, 0, Math.PI * 2);
          g.fill();
        }
      }
      g.lineWidth = 1;
    }

    for (const bar of L.bars) {
      const s = view[bar.i];
      const has = (t) => (s.events || []).some((e) => e.t === t);
      if (has("nudge")) dot(g, bar.cx, NUDGE_Y, 3, col.cat.nudge);
      if (has("block")) triangle(g, bar.cx, MARK_Y, 5, col.cat.summary, true);
      if (has("distill")) diamond(g, bar.cx, MARK_Y, 4.5, col.cat.summary, false);
      if (has("expand")) triangle(g, bar.cx, MARK_Y, 5, col.cat.summary, false, true);
    }

    if (this.pinned >= a && this.pinned <= b) {
      const bar = L.bars[this.pinned - a];
      if (bar) {
        g.strokeStyle = col.accent;
        g.lineWidth = 2;
        g.strokeRect(bar.x - 1, plot.y0 - 1, bar.w + 2, plot.y1 - plot.y0 + 2);
        g.lineWidth = 1;
      }
    }
    if (this.hover >= a && this.hover <= b) {
      const bar = L.bars[this.hover - a];
      if (bar) {
        const x = Math.round(bar.cx) + 0.5;
        g.strokeStyle = col.fg3;
        g.beginPath();
        g.moveTo(x, plot.y0 - 20);
        g.lineTo(x, plot.y1 + 10);
        g.stroke();
      }
    }

    // 增减条带：中线以上是增长，以下是回落
    const dy0 = plot.y1 + 14;
    const dyMid = dy0 + DELTA_H / 2;
    g.fillStyle = col.fg2;
    g.textAlign = "right";
    g.fillText("Δ", plot.x0 - 8, dyMid);
    const ds = deltas(view);
    let maxD = 1;
    for (const d of ds) maxD = Math.max(maxD, Math.abs(d.d || 0));
    for (const { i, d } of ds) {
      if (d == null) continue;
      const hgt = (Math.abs(d) / maxD) * (DELTA_H / 2 - 1);
      if (hgt < 0.5) continue;
      const bar = L.bars[i];
      if (d >= 0) {
        g.fillStyle = col.fg2;
        g.fillRect(bar.x, dyMid - hgt, bar.w, hgt);
      } else {
        g.fillStyle = col.cat.summary;
        g.fillRect(bar.x, dyMid, bar.w, hgt);
      }
    }
    g.strokeStyle = col.borderStrong;
    g.beginPath();
    g.moveTo(plot.x0, Math.round(dyMid) + 0.5);
    g.lineTo(plot.x1, Math.round(dyMid) + 0.5);
    g.stroke();

    g.fillStyle = col.fg2;
    g.textAlign = "center";
    const stride = stepLabelStride(view.length, L.slot);
    for (let i = 0; i < view.length; i++) {
      if (i % stride !== 0) continue;
      g.fillText(String(view[i].seq), L.bars[i].cx, H - 8);
    }
    this.canvas.setAttribute(
      "aria-label",
      "上下文时间线：共 " + n + " 步，显示第 " + view[0].seq + " 到 " + view[view.length - 1].seq + " 步",
    );
  }

  destroy() {
    if (this.ro) this.ro.disconnect();
  }
}

/** 悬停卡片：这一步的估算、实报、类别明细与事件 */
function stepTip(s) {
  const est = s.est || {};
  const rows = catTotals(est);
  const estTotal = s.estTotal || sumValues(est);
  let usage;
  if (s.usage && s.usage.input) usage = "实报 " + fmtInt(s.usage.input) + "（偏差 " + fmtSigned(s.usage.input - estTotal) + "）";
  else if (s.abandoned) usage = "这一步没有收到响应";
  else usage = "实报待回填";
  const events = (s.events || [])
    .map((e) => eventLabel(e))
    .filter(Boolean)
    .join("；");
  return [
    h("div", { class: "tip-head", text: "第 " + s.seq + " 步 · " + fmtTime(s.at) + (s.ms != null ? " · 耗时 " + fmtDur(s.ms) : "") }),
    h("div", { class: "tip-meta", text: "估算 " + fmtInt(estTotal) + " · " + usage }),
    h(
      "div",
      { class: "mini-bar" },
      ...rows.map((r) => h("span", { style: { width: (100 * r.v) / (estTotal || 1) + "%", background: "var(--cat-" + r.cat + ")" } })),
    ),
    h(
      "div",
      { class: "tip-rows" },
      ...rows.map((r) => [
        h("span", { class: "sw", style: { background: "var(--cat-" + r.cat + ")" } }),
        h("span", { class: "lbl", text: CAT_LABEL[r.cat] || r.cat }),
        h("span", { class: "num", text: fmtInt(r.v) }),
      ]),
    ),
    s.ccr > 0 ? h("div", { class: "tip-events", text: "这一步折叠了 " + s.ccr + " 条工具结果" }) : null,
    events ? h("div", { class: "tip-events", text: events }) : null,
  ];
}

/** 事件的短文案；不是这一步里的结构性事件时返回空串 */
export function eventLabel(e) {
  if (!e || !e.t) return "";
  const sign = (a, b) => (b >= a ? "+" : "−") + fmtInt(Math.abs(b - a));
  if (e.t === "start") return "会话开始";
  if (e.t === "reset") return "历史被重置，从第一步重新记录";
  if (e.t === "block") {
    const pct = e.was > 0 ? "（−" + Math.round((1 - e.tok / e.was) * 100) + "%）" : "";
    return "生成 " + e.id + "（T" + e.tier + "）· " + fmtInt(e.n) + " 条消息 · " + fmtInt(e.was) + " → " + fmtInt(e.tok) + " tok" + pct;
  }
  if (e.t === "distill") {
    const kids = e.kids || [];
    return "蒸馏 " + e.id + "（T" + e.tier + "）· " + kids.length + " 个块合成一个 · " + fmtInt(e.tok) + " tok";
  }
  if (e.t === "expand") return "展开 " + e.id + "，原文回到上下文";
  if (e.t === "nudge") return "内核提示压缩：T" + e.tier + " · " + nudgeText(e.reason);
  if (e.t === "fold") return "折叠" + (e.what ? " " + shortName(e.what) : "") + " · " + fmtInt(e.orig) + " tok";
  if (e.t === "delta") return "较上一步 " + sign(e.from, e.to);
  return "";
}

/** "tool result Bash" → "Bash"；别的写法原样返回 */
export function shortName(what) {
  if (typeof what !== "string") return "";
  const m = what.match(/tool result\s+(.+)$/i);
  return m ? m[1] : what;
}

const TIER_NAME = { 1: "一级", 2: "二级", 3: "三级" };

// 内核给的理由是一行英文（见网关 switchman.acp.nudge.js 的 inject 调用），这里换成面板里的说法；认不出的原样显示
export function nudgeText(reason) {
  const r = typeof reason === "string" ? reason : "";
  let m = r.match(/^mandatory-overdue T(\d) \(attempt #(\d+), pending (\d+)\)$/i);
  if (m) return "强制追打（第 " + m[2] + " 次）：上轮未执行" + (TIER_NAME[m[1]] || m[1] + "级") + "压缩，待压 " + fmtInt(+m[3]) + " tok";
  m = r.match(/^T1 effective (\d+) >= (\d+), growth (-?\d+)$/i);
  if (m) return "可压缩原文 " + fmtInt(+m[1]) + " ≥ 阈值 " + fmtInt(+m[2]) + "，自上次提示以来增长 " + fmtInt(+m[3]);
  m = r.match(/^T1 effective (\d+) >= pressure benefit (\d+)$/i);
  if (m) return "上下文吃紧：可压缩原文 " + fmtInt(+m[1]) + " ≥ 压缩收益 " + fmtInt(+m[2]);
  m = r.match(/^T(\d) distill: pending (\d+) >= pressure benefit (\d+)$/i);
  if (m) return "上下文吃紧：待蒸馏 " + fmtInt(+m[2]) + " ≥ 压缩收益 " + fmtInt(+m[3]);
  m = r.match(/^pressure-no-benefit: max pending (\d+) < (\d+)$/i);
  if (m) return "已到压力线，但可压缩的只有 " + fmtInt(+m[1]) + "（不到 " + fmtInt(+m[2]) + "），压了不划算";
  m = r.match(/^T2 distill ready: (\d+) tier-1 blocks \((\d+) tokens\)$/i);
  if (m) return m[1] + " 个一级块够了（" + fmtInt(+m[2]) + " tok），可以蒸馏成二级块";
  m = r.match(/^T3 condense ready: (\d+) tier-2 blocks \((\d+) tokens\)$/i);
  if (m) return m[1] + " 个二级块够了（" + fmtInt(+m[2]) + " tok），可以凝练成三级块";
  m = r.match(/^escalation-band T(\d) distill$/i);
  if (m) return "接近压力线，提前蒸馏成" + (TIER_NAME[m[1]] || m[1] + "级") + "块";
  if (/^pressure-deferred-no-usage-sample$/i.test(r)) return "已到压力线，但还没有上游实报的 token 数，先不压";
  return r || "达到了压缩条件";
}

let paletteCache = null;

function palette() {
  if (paletteCache) return paletteCache;
  const cat = {};
  for (const k of CAT_ORDER) cat[k] = cssVar("--cat-" + k);
  cat.foldedLine = cssVar("--cat-folded-line");
  paletteCache = {
    cat,
    fg: cssVar("--fg"),
    fg2: cssVar("--fg-2"),
    fg3: cssVar("--fg-3"),
    border: cssVar("--border"),
    borderStrong: cssVar("--border-strong"),
    surface: cssVar("--surface"),
    hoverBg: cssVar("--hover"),
    accent: cssVar("--accent"),
    danger: cssVar("--danger"),
    sans: cssVar("--z-sans"),
  };
  return paletteCache;
}

function dot(g, x, y, r, color) {
  g.fillStyle = color;
  g.beginPath();
  g.arc(x, y, r, 0, Math.PI * 2);
  g.fill();
}

function triangle(g, x, y, r, color, filled, down) {
  const dir = down ? 1 : -1;
  g.beginPath();
  g.moveTo(x, y + dir * r);
  g.lineTo(x - r, y - dir * r);
  g.lineTo(x + r, y - dir * r);
  g.closePath();
  if (filled) {
    g.fillStyle = color;
    g.fill();
  } else {
    g.strokeStyle = color;
    g.lineWidth = 1.4;
    g.stroke();
    g.lineWidth = 1;
  }
}

function diamond(g, x, y, r, color, filled) {
  g.beginPath();
  g.moveTo(x, y - r);
  g.lineTo(x + r, y);
  g.lineTo(x, y + r);
  g.lineTo(x - r, y);
  g.closePath();
  if (filled) {
    g.fillStyle = color;
    g.fill();
  } else {
    g.strokeStyle = color;
    g.lineWidth = 1.4;
    g.stroke();
    g.lineWidth = 1;
  }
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
  return document.createElement("canvas").getContext("2d").createPattern(p, "repeat");
}
