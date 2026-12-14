// 时间线：每个完成的模型请求一根堆叠柱（默认按模型阅读顺序展示纵轴 DNA，可切按类别堆叠），
// 悬停在任意 DNA 块上时在所有柱子上同步突出显示同一块的位置与跨步轨迹。
import { h } from "./dom.js";
import { cssVar } from "./theme.js";
import {
  CAT_ORDER,
  CAT_LABEL,
  catTotals,
  sumValues,
  niceScale,
  limitScale,
  barLayout,
  dnaBarLayout,
  dnaSegmentAt,
  dnaBlockStats,
  stepLabelStride,
  deltas,
} from "./scale.js";
import { fmtInt, fmtK, fmtTime, fmtDur, fmtSigned, clamp } from "./format.js";

const PAD = { l: 48, r: 14, t: 24, b: 50 };
const DELTA_H = 18; // 柱子下方的「较上一步增减」条带
const NUDGE_Y = 6;
const MARK_Y = 15;
const MIN_HIGHLIGHT_H = 3; // 极窄块高亮时的最小可见像素高度，确保跨柱清晰可见

export class TimelineChart {
  constructor(root, opts = {}) {
    this.onHover = opts.onHover || null;
    this.onPin = opts.onPin || null;
    this.steps = [];
    this.dna = null;
    this.keyToIdx = new Map();
    this.limits = null;
    this.range = "all"; // "all" | 50 | 20
    this.scaleMode = "auto"; // "auto" | "limit"
    this.stackMode = "dna"; // "dna" | "category"
    this.hover = -1;
    this.hoverBlockIdx = -1;
    this.hoverSegIdx = -1;
    this.pinned = -1;
    this.lockedBlockIdx = -1;
    this.geom = null;
    this.baseCanvas = null; // 离屏底图层：避免 mousemove 时重画数万个 DNA 块
    this.hatch = null;
    this.canvas = h("canvas", { class: "timeline-canvas", role: "img", tabindex: "0", "aria-label": "上下文时间线" });
    // 悬停卡停靠在画布正下方（常规文档流），不跟随鼠标，也就不会盖住柱子
    this.tip = h("div", { class: "chart-tip chart-tip-wide chart-tip-dock" });
    root.classList.add("timeline");
    root.append(this.canvas, this.tip);
    this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
    // 指针在画布与停靠卡之间移动时保持当前悬停（卡内可滚动、可选中），离开两者才清掉
    const leave = (e) => {
      if (e.relatedTarget !== this.tip && e.relatedTarget !== this.canvas) this.setHover(-1, -1, -1);
    };
    this.canvas.addEventListener("pointerleave", leave);
    this.tip.addEventListener("pointerleave", leave);
    this.canvas.addEventListener("click", () => this.togglePin());
    this.canvas.addEventListener("keydown", (e) => this.onKey(e));
    this.ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => this.draw()) : null;
    if (this.ro) this.ro.observe(root);
  }

  setData({ steps, dna, limits }) {
    this.steps = steps || [];
    this.dna = dna && Array.isArray(dna.catalog) && Array.isArray(dna.steps) ? dna : null;
    this.keyToIdx = new Map();
    if (this.dna) {
      for (let i = 0; i < this.dna.catalog.length; i++) {
        const e = this.dna.catalog[i];
        if (e && e.key != null) this.keyToIdx.set(e.key, i);
      }
    }
    this.limits = limits || null;
    if (this.hover >= this.steps.length) {
      this.hover = -1;
      this.hoverBlockIdx = -1;
      this.hoverSegIdx = -1;
    }
    if (this.pinned >= this.steps.length) this.pinned = -1;
    if (!this.dna || this.lockedBlockIdx >= this.dna.catalog.length) this.lockedBlockIdx = -1;
    this.draw();
  }

  /** 由稳定块键（如 "blk:b1" / "msg:..." / "sys"）反查当前 catalog 下标 */
  blockIndexOf(key) {
    if (key == null || !this.keyToIdx.has(key)) return -1;
    return this.keyToIdx.get(key);
  }

  setRange(mode) {
    this.range = mode;
    this.draw();
  }

  setScale(mode) {
    this.scaleMode = mode;
    this.draw();
  }

  setStackMode(mode) {
    this.stackMode = mode === "category" ? "category" : "dna";
    if (this.stackMode !== "dna") {
      this.hoverBlockIdx = -1;
      this.hoverSegIdx = -1;
      this.lockedBlockIdx = -1;
    }
    this.draw();
  }

  invalidateTheme() {
    paletteCache = null;
    this.hatch = null;
    this.draw();
  }

  setPinned(i, lockedBlockIdx) {
    this.pinned = i;
    if (lockedBlockIdx !== undefined) this.lockedBlockIdx = lockedBlockIdx;
    else if (i < 0) this.lockedBlockIdx = -1;
    this.drawOverlay();
  }

  setLockedBlock(idx) {
    this.lockedBlockIdx = typeof idx === "number" ? idx : -1;
    this.drawOverlay();
  }

  togglePin() {
    if (this.hover < 0) {
      this.pinned = -1;
      this.lockedBlockIdx = -1;
      this.drawOverlay();
      if (this.onPin) this.onPin(null, null);
      return;
    }
    const wantBlock = this.geom && this.geom.isDna ? this.hoverBlockIdx : -1;
    // 点到同一柱的同一块才取消固定；点到同柱的另一块则切换高亮块
    if (this.hover === this.pinned && wantBlock === this.lockedBlockIdx) {
      this.pinned = -1;
      this.lockedBlockIdx = -1;
      this.drawOverlay();
      if (this.onPin) this.onPin(null, null);
      return;
    }
    this.pinned = this.hover;
    this.lockedBlockIdx = wantBlock;
    this.drawOverlay();
    if (this.onPin) this.onPin(this.steps[this.pinned] || null, this.blockInfoFor(this.pinned, wantBlock));
  }

  /** 为 stepDetail 构造选中 DNA 块的元信息与跨步统计 */
  blockInfoFor(stepIdx, blockIdx) {
    if (!this.geom || !this.geom.isDna || !this.dna || blockIdx < 0) return null;
    const entry = this.dna.catalog[blockIdx];
    if (!entry) return null;
    const { L, a, view } = this.geom;
    const localIdx = stepIdx - a;
    const bar = localIdx >= 0 && localIdx < L.bars.length ? L.bars[localIdx] : null;
    const occs = L.occByIdx.get(blockIdx) || [];
    const seg = bar ? bar.segs.find((s) => s.idx === blockIdx) || null : null;
    const stats = dnaBlockStats(occs, view);
    return { idx: blockIdx, entry, seg, stats };
  }

  /** 当前显示的 steps 下标区间（含两端） */
  window() {
    const n = this.steps.length;
    if (this.range === "all" || n <= this.range) return [0, Math.max(0, n - 1)];
    return [n - this.range, n - 1];
  }

  onMove(e) {
    if (!this.geom) return;
    const { L, a, plot, isDna } = this.geom;
    const x = e.offsetX;
    const y = e.offsetY;
    const inside = x >= plot.x0 && x <= plot.x1 && y >= plot.y0 - 22 && y <= plot.y1 + DELTA_H + 14;
    if (!inside) {
      this.setHover(-1, -1, -1);
      return;
    }
    const i = L.iOf(x);
    if (i < 0) {
      this.setHover(-1, -1, -1);
      return;
    }
    let blockIdx = -1;
    let segIdx = -1;
    if (isDna) {
      const bar = L.bars[i];
      // 稀疏柱图要求鼠标落在柱体附近才命中 DNA 块，避免空白区误触；密集柱图整槽可命中
      const xHit = L.slot <= 36 || Math.abs(x - bar.cx) <= bar.w / 2 + 6;
      if (bar && xHit && bar.segs.length > 0 && y >= bar.top - 2 && y <= plot.y1 + 1) {
        const cy = clamp(y, bar.top, plot.y1);
        segIdx = dnaSegmentAt(bar.segs, cy);
        if (segIdx >= 0 && bar.segs[segIdx].idx >= 0) blockIdx = bar.segs[segIdx].idx;
      }
    }
    this.setHover(a + i, blockIdx, segIdx);
  }

  setHover(i, blockIdx, segIdx) {
    const changed = i !== this.hover || blockIdx !== this.hoverBlockIdx || segIdx !== this.hoverSegIdx;
    this.hover = i;
    this.hoverBlockIdx = blockIdx;
    this.hoverSegIdx = segIdx;
    if (!changed) return;
    this.drawOverlay();
    this.canvas.style.cursor = i >= 0 ? "pointer" : "";
    this.renderTip();
    if (this.onHover) this.onHover(i >= 0 && this.steps[i] ? i : -1);
  }

  /** 把当前悬停渲染进停靠卡（没有悬停时显示占位提示）；悬停、数据或几何变化后调用 */
  renderTip() {
    const g = this.geom;
    const i = this.hover;
    const kind = tipKind(i, this.steps.length, !!g, !!(g && g.isDna), this.hoverBlockIdx);
    // 占位态靠这个修饰类把提示居中（见 styles.css 的 .chart-tip-dock.is-idle）
    this.tip.classList.toggle("is-idle", kind === "idle");
    if (kind === "idle") {
      this.tip.replaceChildren(h("div", { class: "tip-idle", text: TIP_IDLE_TEXT }));
      return;
    }
    const step = this.steps[i];
    if (kind === "block") {
      const bar = g.L.bars[i - g.a];
      const seg = bar && this.hoverSegIdx >= 0 ? bar.segs[this.hoverSegIdx] : null;
      const entry = this.dna ? this.dna.catalog[this.hoverBlockIdx] : null;
      const occs = g.L.occByIdx.get(this.hoverBlockIdx) || [];
      this.tip.replaceChildren(...dnaBlockTip(step, entry, seg, dnaBlockStats(occs, g.view)).filter(Boolean));
    } else {
      this.tip.replaceChildren(...stepTip(step).filter(Boolean));
    }
  }

  onKey(e) {
    const n = this.steps.length;
    if (!n) return;
    if (e.key === "Escape") {
      this.pinned = -1;
      this.lockedBlockIdx = -1;
      this.drawOverlay();
      if (this.onPin) this.onPin(null, null);
      return;
    }
    // DNA 模式下支持 ↑ / ↓ 在当前柱内逐个切换 DNA 块，方便定位极细的块
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && this.geom && this.geom.isDna) {
      const targetStep = this.hover >= 0 ? this.hover : this.pinned >= 0 ? this.pinned : n - 1;
      const bar = this.geom.L.bars[targetStep - this.geom.a];
      if (!bar || !bar.segs.length) return;
      e.preventDefault();
      let nextSeg = this.hoverSegIdx;
      if (nextSeg < 0 || targetStep !== this.hover) nextSeg = e.key === "ArrowUp" ? 0 : bar.segs.length - 1;
      else nextSeg = clamp(nextSeg + (e.key === "ArrowUp" ? 1 : -1), 0, bar.segs.length - 1);
      const seg = bar.segs[nextSeg];
      this.setHover(targetStep, seg.idx, nextSeg);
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
    if (g) this.setHover(next, -1, -1);
  }

  /** 重绘离屏底图层 + 叠加交互层（数据、范围、刻度、堆叠模式、主题或尺寸变化时调用） */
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
    if (!this.baseCanvas) this.baseCanvas = document.createElement("canvas");
    if (this.baseCanvas.width !== pw || this.baseCanvas.height !== ph) {
      this.baseCanvas.width = pw;
      this.baseCanvas.height = ph;
    }

    const col = palette();
    const plot = { x0: PAD.l, x1: W - PAD.r, y0: PAD.t, y1: H - PAD.b };
    this.geom = null;
    this.renderTip();

    const g = this.baseCanvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    const n = this.steps.length;
    if (n === 0) {
      g.fillStyle = col.fg2;
      g.font = "14px " + col.sans;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText("还没有完成的步骤", W / 2, (plot.y0 + plot.y1) / 2);
      this.canvas.setAttribute("aria-label", "上下文时间线：还没有完成的步骤");
      this.blitBase(W, H, dpr);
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
      let top = maxV * 1.12 || 1;
      if (lim.nudge > 0 && lim.nudge <= maxV * 1.3) top = Math.max(top, lim.nudge * 1.04);
      if (lim.emergency > 0 && lim.emergency <= maxV * 1.3) top = Math.max(top, lim.emergency * 1.04);
      scale = niceScale(top, 5);
    }
    const yMax = scale.max;
    const isDna = this.stackMode === "dna" && !!(this.dna && this.dna.steps.length === this.steps.length);
    const dnaView = isDna ? this.dna.steps.slice(a, b + 1) : null;
    const L = isDna
      ? dnaBarLayout(view, dnaView, this.dna.catalog, plot.x0, plot.x1, plot.y0, plot.y1, yMax)
      : barLayout(view, plot.x0, plot.x1, plot.y0, plot.y1, yMax);
    this.geom = { L, a, b, view, plot, W, H, dpr, yMax, isDna, col };

    const yOf = (v) => plot.y1 - (v / yMax) * (plot.y1 - plot.y0);

    // 纵轴网格与刻度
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

    // 提示线与紧急线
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
      const above = y - plot.y0 > 26;
      g.textBaseline = above ? "bottom" : "top";
      g.fillText(label, plot.x1, above ? y - 4 : y + 4);
      g.textBaseline = "middle";
    };
    threshold(lim.nudge, col.fg2, "提示线 " + fmtK(lim.nudge));
    threshold(lim.emergency, col.danger, "紧急线 " + fmtK(lim.emergency));

    // 重置分隔线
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

    // 堆叠柱（DNA 纵轴顺序 或 类别汇总顺序）
    const hasFolded = view.some((s) => s.est && s.est.folded > 0);
    this.hatch = hasFolded ? hatchPattern(col.cat.foldedLine, col.cat.folded) : null;
    const drawSeps = isDna && L.barW >= 3;

    for (const bar of L.bars) {
      const segs = bar.segs;
      if (segs.length) {
        // 用统一整数边界填柱，避免浮点缝隙；DNA 模式下对足够高的块画细分隔线呈现纵轴条纹质感
        let prevY = Math.round(segs[0].y1);
        for (let k = 0; k < segs.length; k++) {
          const seg = segs[k];
          const yTop = Math.round(seg.y0);
          const yBot = prevY;
          if (yBot - yTop > 0) {
            g.fillStyle = seg.cat === "folded" && this.hatch ? this.hatch : col.cat[seg.cat] || col.cat.other;
            g.fillRect(bar.x, yTop, bar.w, yBot - yTop);
            if (drawSeps && yBot - yTop >= 3 && k < segs.length - 1) {
              g.save();
              g.fillStyle = col.surface;
              g.globalAlpha = 0.42;
              g.fillRect(bar.x, yTop, bar.w, 0.75);
              g.restore();
            }
            prevY = yTop;
          }
        }
      }
      if (view[bar.i].ccr > 0) {
        g.fillStyle = col.cat.foldedLine;
        g.fillRect(bar.x, plot.y1 - 3, bar.w, 3);
      }
    }

    // 上游实报用量折线
    const pts = L.bars.filter((bar) => bar.actualY != null);
    if (pts.length) {
      g.strokeStyle = col.fg;
      g.lineWidth = 1.2;
      g.lineJoin = "round";
      g.beginPath();
      pts.forEach((bar, k) => (k ? g.lineTo(bar.cx, bar.actualY) : g.moveTo(bar.cx, bar.actualY)));
      g.stroke();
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

    // 顶部事件标记
    for (const bar of L.bars) {
      const s = view[bar.i];
      const has = (t) => (s.events || []).some((e) => e.t === t);
      if (has("nudge")) dot(g, bar.cx, NUDGE_Y, 3, col.cat.nudge);
      if (has("block")) triangle(g, bar.cx, MARK_Y, 5, col.cat.summary, true);
      if (has("distill")) diamond(g, bar.cx, MARK_Y, 4.5, col.cat.summary, false);
      if (has("expand")) triangle(g, bar.cx, MARK_Y, 5, col.cat.summary, false, true);
    }

    // 底部 Δ 增减条带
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

    // 横轴步号
    g.fillStyle = col.fg2;
    g.textAlign = "center";
    const stride = stepLabelStride(view.length, L.slot);
    for (let i = 0; i < view.length; i++) {
      if (i % stride !== 0) continue;
      g.fillText(String(view[i].seq), L.bars[i].cx, H - 8);
    }
    this.canvas.setAttribute(
      "aria-label",
      "上下文时间线（" + (isDna ? "纵轴 DNA" : "按类别堆叠") + "）：共 " + n + " 步，显示第 " + view[0].seq + " 到 " + view[view.length - 1].seq + " 步",
    );

    this.drawOverlay();
    this.renderTip();
  }

  blitBase(W, H, dpr) {
    const g = this.canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    if (this.baseCanvas) g.drawImage(this.baseCanvas, 0, 0, W, H);
    return g;
  }

  /** 叠加交互层（< 1ms）：复制底图 → DNA 跨柱同块高亮 + 轨迹带 → 固定柱 / 悬停准线 */
  drawOverlay() {
    if (!this.geom) return;
    const { L, a, b, plot, W, H, dpr, isDna, col } = this.geom;
    const g = this.blitBase(W, H, dpr);

    // 固定柱背景带（放在底图之上、高亮块之下，避免遮盖文字）
    if (this.pinned >= a && this.pinned <= b) {
      const bar = L.bars[this.pinned - a];
      if (bar) {
        g.save();
        g.fillStyle = col.hoverBg;
        g.globalAlpha = 0.5;
        g.fillRect(bar.x, plot.y0, bar.w, plot.y1 - plot.y0);
        g.restore();
      }
    }

    const activeIdx = isDna ? (this.hoverBlockIdx >= 0 ? this.hoverBlockIdx : this.lockedBlockIdx) : -1;

    if (activeIdx >= 0) {
      const occs = L.occByIdx.get(activeIdx) || [];
      if (occs.length > 0) {
        // 1. 柔化全部柱子的非匹配区域，保留网格、坐标轴与实报折线清晰度
        g.save();
        g.fillStyle = col.surface;
        g.globalAlpha = 0.64;
        for (const bar of L.bars) {
          if (bar.segs.length === 0) continue;
          g.fillRect(bar.x - 0.5, bar.top - 0.5, bar.w + 1, plot.y1 - bar.top + 1);
        }
        g.restore();

        // 计算每个匹配块的可视纵坐标范围（薄块至少抬高到 MIN_HIGHLIGHT_H）
        const rects = occs.map((occ) => {
          const bar = L.bars[occ.barIdx];
          const rawH = Math.max(0, occ.y1 - occ.y0);
          const hgt = Math.max(MIN_HIGHLIGHT_H, rawH);
          const mid = (occ.y0 + occ.y1) / 2;
          const ry0 = clamp(mid - hgt / 2, plot.y0, plot.y1 - hgt);
          const ry1 = ry0 + hgt;
          return { occ, bar, ry0, ry1, hgt };
        });

        // 2. 跨柱轨迹带：相邻柱同块之间画半透明连带（一眼看出水平对齐还是向下错位）
        if (rects.length > 1) {
          g.save();
          for (let k = 1; k < rects.length; k++) {
            const p = rects[k - 1];
            const q = rects[k];
            const color = col.cat[q.occ.cat] || col.cat.other;
            const px = p.bar.x + p.bar.w;
            const qx = q.bar.x;
            if (q.occ.barIdx === p.occ.barIdx + 1) {
              if (qx > px + 0.2) {
                g.fillStyle = color;
                g.globalAlpha = 0.24;
                g.beginPath();
                g.moveTo(px, p.ry0);
                g.lineTo(qx, q.ry0);
                g.lineTo(qx, q.ry1);
                g.lineTo(px, p.ry1);
                g.closePath();
                g.fill();
              }
              // 上下缘细轨迹线：即使密集无缝也能看出块顶与块底的走向
              g.strokeStyle = color;
              g.globalAlpha = 0.6;
              g.lineWidth = 1;
              g.beginPath();
              g.moveTo(p.bar.cx, p.ry0);
              g.lineTo(q.bar.cx, q.ry0);
              g.moveTo(p.bar.cx, p.ry1);
              g.lineTo(q.bar.cx, q.ry1);
              g.stroke();
            } else {
              // 中途消失后再次出现（如展开块）：虚线连接中心
              g.save();
              g.strokeStyle = color;
              g.globalAlpha = 0.7;
              g.setLineDash([3, 3]);
              g.lineWidth = 1.2;
              g.beginPath();
              g.moveTo(px, (p.ry0 + p.ry1) / 2);
              g.lineTo(qx, (q.ry0 + q.ry1) / 2);
              g.stroke();
              g.restore();
            }
          }
          g.restore();
        }

        // 3. 在每一根包含该块的柱子上以高饱和度与高对比描边突出显示该块
        const dense = L.barW < 4;
        for (const { occ, bar, ry0, hgt } of rects) {
          const isCurrentBar = a + occ.barIdx === this.hover || (this.hoverBlockIdx < 0 && a + occ.barIdx === this.pinned);
          const rx = dense ? bar.x - 0.5 : bar.x;
          const rw = dense ? bar.w + 1 : bar.w;

          g.fillStyle = occ.cat === "folded" && this.hatch ? this.hatch : col.cat[occ.cat] || col.cat.other;
          g.fillRect(rx, ry0, rw, hgt);

          if (!dense) {
            // 外圈浅底光晕 + 高对比边框，亮暗主题下均锐利可辨
            g.strokeStyle = col.surface;
            g.lineWidth = isCurrentBar ? 3.2 : 2.2;
            g.strokeRect(rx - 0.5, ry0 - 0.5, rw + 1, hgt + 1);
            g.strokeStyle = isCurrentBar ? col.accent : col.fg;
            g.lineWidth = isCurrentBar ? 2 : 1.25;
            g.strokeRect(rx - 0.5, ry0 - 0.5, rw + 1, hgt + 1);
          } else {
            // 超密集柱图：上下缘高亮线 + 当前柱强调框
            g.fillStyle = isCurrentBar ? col.accent : col.fg;
            g.fillRect(rx, ry0 - 1, rw, 1);
            g.fillRect(rx, ry0 + hgt, rw, 1);
            if (isCurrentBar) {
              g.strokeStyle = col.accent;
              g.lineWidth = 1.8;
              g.strokeRect(rx - 1, ry0 - 1, rw + 2, hgt + 2);
            }
          }
        }
        g.lineWidth = 1;
      }
    }

    // 固定柱边框
    if (this.pinned >= a && this.pinned <= b) {
      const bar = L.bars[this.pinned - a];
      if (bar) {
        g.strokeStyle = col.accent;
        g.lineWidth = 2;
        g.strokeRect(bar.x - 1, plot.y0 - 1, bar.w + 2, plot.y1 - plot.y0 + 2);
        g.lineWidth = 1;
      }
    }

    // 悬停竖向准线
    if (this.hover >= a && this.hover <= b) {
      const bar = L.bars[this.hover - a];
      if (bar) {
        const x = Math.round(bar.cx) + 0.5;
        g.strokeStyle = col.fg3;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x, plot.y0 - 20);
        g.lineTo(x, plot.y1 + 10);
        g.stroke();
      }
    }
  }

  destroy() {
    if (this.ro) this.ro.disconnect();
  }
}

/** 生成 DNA 块的短标题（供悬停提示与固定步明细共用） */
export function dnaBlockTitle(entry, cat) {
  if (!entry) return CAT_LABEL[cat] || "未知块";
  const c = cat || entry.cat;
  if (entry.key === "sys") return "系统提示（固定前缀）";
  if (entry.key === "tools") return "工具声明（固定前缀）";
  if (entry.key === "nudge") return "压缩提示（Nudge）";
  if (entry.blockId) {
    const range = entry.ref && entry.to ? entry.ref + "–" + entry.to : "";
    return "摘要块 " + entry.blockId + "（T" + (entry.tier || 1) + (range ? " · " + range : "") + "）";
  }
  const base = CAT_LABEL[c] || c;
  const tool = entry.tool ? " · " + shortName(entry.tool) : entry.what ? " · " + shortName(entry.what) : "";
  const op = entry.opaque ? " · " + entry.opaque : "";
  const prefix = entry.ref ? entry.ref + " · " : "";
  return prefix + base + tool + op;
}

/** 停靠卡没有悬停时的占位提示 */
export const TIP_IDLE_TEXT = "把鼠标移到柱子上，这里显示该步的明细；停在 DNA 块上显示该块的跨步轨迹。";

/** 停靠卡该显示什么：idle（没有悬停）/ block（纵轴 DNA 模式下命中具体块）/ step（柱子概览） */
export function tipKind(hover, stepCount, hasGeom, isDna, blockIdx) {
  if (!(hover >= 0) || hover >= stepCount || !hasGeom) return "idle";
  if (isDna && blockIdx >= 0) return "block";
  return "step";
}

/** 悬停具体 DNA 块时的组合提示卡：上方高亮当前块与跨柱稳定性，下方附该步概览 */
function dnaBlockTip(s, entry, seg, stats) {
  const cat = seg ? seg.cat : entry ? entry.cat : "other";
  const estTotal = s.estTotal || sumValues(s.est || {});
  const tok = seg ? seg.v : 0;
  const posText = seg ? "位于 " + fmtK(seg.startTok) + "–" + fmtK(seg.endTok) : "";
  const origText = seg && seg.folded && entry && entry.orig ? "（原文 " + fmtInt(entry.orig) + "）" : "";

  let spanText = "";
  let alignBadge = null;
  if (stats) {
    spanText =
      stats.count === 1
        ? "仅出现在第 " + stats.firstSeq + " 步"
        : "第 " + stats.firstSeq + "–" + stats.lastSeq + " 步（共 " + stats.count + " 柱" + (stats.contiguous ? "" : "，含中断") + "）";
    if (stats.count > 1) {
      if (stats.offsetDrift === 0) {
        alignBadge = h("span", { class: "dna-badge is-ok", text: "前缀对齐 ✓" });
      } else if (stats.offsetDrift <= 200) {
        alignBadge = h("span", { class: "dna-badge", text: "偏移 ±" + fmtInt(stats.offsetDrift) });
      } else {
        alignBadge = h("span", { class: "dna-badge is-warn", text: "位移 Δ " + fmtK(stats.offsetDrift) });
      }
    }
  }
  const foldShiftText =
    stats && stats.hasFoldTransition
      ? "含折叠状态变化：未折 " + stats.rawSteps + " 步 / 已折 " + stats.foldedSteps + " 步"
      : "";

  let usage;
  if (s.usage && s.usage.input) usage = "实报 " + fmtInt(s.usage.input);
  else if (s.abandoned) usage = "无响应";
  else usage = "实报待回填";

  const events = (s.events || [])
    .map((e) => eventLabel(e))
    .filter(Boolean)
    .join("；");

  return [
    h(
      "div",
      { class: "tip-dna" },
      h(
        "div",
        { class: "tip-dna-head" },
        h("span", { class: "sw", style: { background: "var(--cat-" + cat + ")" } }),
        h("span", { class: "tip-dna-title", text: dnaBlockTitle(entry, cat) }),
      ),
      h("div", { class: "tip-meta", text: fmtInt(tok) + " tok" + origText + (posText ? " · " + posText : "") }),
      spanText ? h("div", { class: "tip-dna-span" }, h("span", { text: spanText }), alignBadge) : null,
      foldShiftText ? h("div", { class: "tip-dna-shift", text: foldShiftText }) : null,
      entry && entry.preview ? h("div", { class: "tip-preview", text: entry.preview }) : null,
    ),
    h("div", { class: "tip-step-sub", text: "第 " + s.seq + " 步 · " + fmtTime(s.at) + " · 估算 " + fmtInt(estTotal) + " · " + usage }),
    events ? h("div", { class: "tip-events", text: events }) : null,
  ];
}

/** 悬停柱空白区或类别模式下的步概览提示卡 */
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
