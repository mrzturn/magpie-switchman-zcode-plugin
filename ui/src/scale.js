// 图表的纯计算：类别顺序、条带分段、坐标轴刻度、柱状布局。不碰 DOM，可直接单测。

/** 堆叠与图例的固定顺序：固定开销在前，对话内容居中，提示类在后 */
export const CAT_ORDER = [
  "system",
  "tools",
  "summary",
  "user",
  "assistant",
  "reasoning",
  "toolCall",
  "toolResult",
  "folded",
  "meta",
  "nudge",
  "other",
];

export const CAT_LABEL = {
  system: "系统提示",
  tools: "工具声明",
  summary: "摘要块",
  user: "用户消息",
  assistant: "助手回复",
  reasoning: "模型推理",
  toolCall: "工具调用",
  toolResult: "工具结果",
  folded: "已折叠结果",
  meta: "压缩工具",
  nudge: "压缩提示",
  other: "其它",
};

/** 按 CAT_ORDER 取出大于 0 的类别，供堆叠条与图例使用 */
export function catTotals(est) {
  const out = [];
  if (!est) return out;
  for (const cat of CAT_ORDER) {
    const v = Number(est[cat]) || 0;
    if (v > 0) out.push({ cat, v });
  }
  return out;
}

export function sumValues(map) {
  let s = 0;
  if (!map) return s;
  for (const k of Object.keys(map)) s += Number(map[k]) || 0;
  return s;
}

/**
 * 把一串条目按 token 比例铺满 width。
 * 过窄的段抬到 minSeg，差额按比例从其余段扣除，保证每段都能被鼠标命中。
 */
export function stripSegments(items, width, minSeg = 1.5) {
  const total = items.reduce((s, it) => s + Math.max(0, it.tokens || 0), 0);
  if (total <= 0 || width <= 0) return [];
  const w = items.map((it) => (Math.max(0, it.tokens || 0) / total) * width);
  for (let pass = 0; pass < 2; pass++) {
    let deficit = 0;
    let flexible = 0;
    for (const x of w) {
      if (x < minSeg) deficit += minSeg - x;
      else flexible += x;
    }
    if (deficit <= 0 || flexible <= 0) break;
    const k = Math.max(0, flexible - deficit) / flexible;
    for (let i = 0; i < w.length; i++) w[i] = w[i] < minSeg ? minSeg : w[i] * k;
  }
  const sum = w.reduce((s, x) => s + x, 0);
  const out = [];
  let x = 0;
  for (let i = 0; i < items.length; i++) {
    const seg = sum > 0 ? (w[i] / sum) * width : 0;
    out.push({ item: items[i], x0: x, x1: x + seg });
    x += seg;
  }
  return out;
}

/** 在 x 处找段，找不到返回 -1（二分查找） */
export function segmentAt(segs, x) {
  let lo = 0;
  let hi = segs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (x < segs[mid].x0) hi = mid - 1;
    else if (x >= segs[mid].x1) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * 轴的上限与刻度。步长取 1 / 2 / 2.5 / 5 × 10^k 里第一个让区间数不超过 maxIntervals 的，
 * 上限 = 步长 × 区间数（≥ v）。固定四个区间时上限可能比数据高出近一倍（208K → 400K），柱子被压扁。
 */
export function niceScale(v, maxIntervals = 5) {
  if (!(v > 0)) return { max: 1, ticks: [0, 1] };
  const mag = Math.pow(10, Math.floor(Math.log10(v / maxIntervals)));
  let step = 10 * mag;
  for (const k of [1, 2, 2.5, 5, 10]) {
    if (v / (k * mag) <= maxIntervals + 1e-9) {
      step = k * mag;
      break;
    }
  }
  const n = Math.max(1, Math.ceil(v / step - 1e-9));
  const out = [];
  for (let i = 0; i <= n; i++) out.push(step * i);
  return { max: step * n, ticks: out };
}

/** 取一个「整齐」的上限（见 niceScale） */
export function niceCeil(v, maxIntervals = 5) {
  return niceScale(v, maxIntervals).max;
}

/** 上限固定为 limit 时的刻度：从 0 到 limit，步长同 niceScale，区间数不超过 maxIntervals */
export function limitScale(limit, maxIntervals = 5) {
  if (!(limit > 0)) return { max: 1, ticks: [0, 1] };
  const mag = Math.pow(10, Math.floor(Math.log10(limit / maxIntervals)));
  let step = 10 * mag;
  for (const k of [1, 2, 2.5, 5, 10]) {
    if (limit / (k * mag) <= maxIntervals + 1e-9) {
      step = k * mag;
      break;
    }
  }
  const out = [];
  for (let t = 0; t <= limit + 1e-9; t += step) out.push(t);
  if (out[out.length - 1] < limit - 1e-9) out.push(limit);
  return { max: limit, ticks: out };
}

/** 0 到 max 的刻度（每个区间等分，maxIntervals 个区间） */
export function ticks(max, maxIntervals = 5) {
  return niceScale(max, maxIntervals).ticks;
}

/** 步号标签隔几个画一个，保证标签之间至少 minGap 像素 */
export function stepLabelStride(count, slotWidth, minGap = 48) {
  if (count <= 0) return 1;
  return Math.max(1, Math.ceil(minGap / Math.max(slotWidth, 0.01)));
}

/**
 * 时间线柱状布局：每步占一个槽，柱宽不超过槽宽的 66%（最宽 28px）。
 * 返回每根柱的分段（自下而上按 CAT_ORDER 堆叠）以及槽位换算。
 */
export function barLayout(steps, x0, x1, y0, y1, yMax) {
  const n = steps.length;
  const plotW = Math.max(0, x1 - x0);
  const slot = n > 0 ? plotW / n : plotW;
  // 槽宽不足 4px 时柱子占满整槽：留缝只会出摩尔纹，密集时按面积图来读
  const barW = slot < 4 ? slot : Math.max(2, Math.min(slot * 0.66, 28));
  const span = Math.max(1, y1 - y0);
  const bars = steps.map((s, i) => {
    const cx = x0 + slot * (i + 0.5);
    let top = y1;
    const segs = [];
    for (const cat of CAT_ORDER) {
      const v = Number(s.est && s.est[cat]) || 0;
      if (v <= 0) continue;
      const hgt = Math.min(span, (v / yMax) * span);
      top -= hgt;
      segs.push({ cat, y0: top, y1: top + hgt, v });
    }
    const input = s.usage && Number(s.usage.input);
    return {
      i,
      x: cx - barW / 2,
      w: barW,
      cx,
      top,
      segs,
      actualY: input > 0 ? y1 - Math.min(span, (input / yMax) * span) : null,
    };
  });
  return {
    bars,
    slot,
    barW,
    xOf: (i) => x0 + slot * (i + 0.5),
    iOf: (x) => (n === 0 ? -1 : Math.min(n - 1, Math.max(0, Math.floor((x - x0) / slot)))),
  };
}

/** 相邻两步的总量差：正数为增长，负数为压缩带来的回落 */
export function deltas(steps) {
  const out = [];
  for (let i = 1; i < steps.length; i++) {
    const a = Number(steps[i - 1] && steps[i - 1].estTotal);
    const b = Number(steps[i] && steps[i].estTotal);
    out.push({ i, d: Number.isFinite(a) && Number.isFinite(b) ? b - a : null });
  }
  return out;
}
