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

/**
 * 时间线纵轴 DNA 布局：按模型阅读顺序自底向上逐块堆叠，并建立 catalogIdx → 全图出现位置的倒排索引。
 * dnaSteps[i] 为扁平数组 [code0, tok0, ...]：code >= 0 取 catalog[code] 默认类别；code < 0 取 catalog[-code - 1] 且类别覆写为 "folded"。
 */
export function dnaBarLayout(steps, dnaSteps, catalog, x0, x1, y0, y1, yMax) {
  const n = steps.length;
  const plotW = Math.max(0, x1 - x0);
  const slot = n > 0 ? plotW / n : plotW;
  const barW = slot < 4 ? slot : Math.max(2, Math.min(slot * 0.66, 28));
  const span = Math.max(1, y1 - y0);
  const occByIdx = new Map();
  const catList = Array.isArray(catalog) ? catalog : [];

  const bars = steps.map((s, i) => {
    const cx = x0 + slot * (i + 0.5);
    const raw = Array.isArray(dnaSteps && dnaSteps[i]) ? dnaSteps[i] : null;
    const segs = [];
    let cumTok = 0;
    let top = y1;

    if (raw && raw.length >= 2) {
      for (let j = 0; j + 1 < raw.length; j += 2) {
        const code = raw[j];
        const v = Number(raw[j + 1]) || 0;
        if (v <= 0) continue;
        const folded = code < 0;
        const idx = folded ? -code - 1 : code;
        const entry = catList[idx];
        const cat = folded ? "folded" : (entry && entry.cat) || "other";
        const startTok = cumTok;
        const endTok = cumTok + v;
        cumTok = endTok;
        const yBot = y1 - Math.min(span, (startTok / yMax) * span);
        const yTop = y1 - Math.min(span, (endTok / yMax) * span);
        top = yTop;
        const seg = { idx, cat, folded, v, startTok, endTok, y0: yTop, y1: yBot };
        const segIdx = segs.length;
        segs.push(seg);
        let list = occByIdx.get(idx);
        if (!list) {
          list = [];
          occByIdx.set(idx, list);
        }
        list.push({ barIdx: i, segIdx, idx, cat, folded, v, startTok, endTok, y0: yTop, y1: yBot });
      }
    } else {
      // 无 DNA 明细时退化为按类别堆叠（idx = -1，不触发跨柱同块高亮）
      for (const cat of CAT_ORDER) {
        const v = Number(s.est && s.est[cat]) || 0;
        if (v <= 0) continue;
        const startTok = cumTok;
        const endTok = cumTok + v;
        cumTok = endTok;
        const yBot = y1 - Math.min(span, (startTok / yMax) * span);
        const yTop = y1 - Math.min(span, (endTok / yMax) * span);
        top = yTop;
        segs.push({ idx: -1, cat, folded: cat === "folded", v, startTok, endTok, y0: yTop, y1: yBot });
      }
    }

    const input = s.usage && Number(s.usage.input);
    return {
      i,
      x: cx - barW / 2,
      w: barW,
      cx,
      top,
      totalTok: cumTok,
      segs,
      actualY: input > 0 ? y1 - Math.min(span, (input / yMax) * span) : null,
    };
  });

  return {
    bars,
    occByIdx,
    slot,
    barW,
    xOf: (i) => x0 + slot * (i + 0.5),
    iOf: (x) => (n === 0 ? -1 : Math.min(n - 1, Math.max(0, Math.floor((x - x0) / slot)))),
  };
}

/** 在柱内纵坐标 y 处定位 DNA 段（segs 自底向上排列，y1 递减，二分 O(log K)） */
export function dnaSegmentAt(segs, y) {
  if (!Array.isArray(segs) || segs.length === 0) return -1;
  const last = segs.length - 1;
  if (y > segs[0].y1 || y < segs[last].y0) return -1;
  let lo = 0;
  let hi = last;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = segs[mid];
    if (y > s.y1) hi = mid - 1;
    else if (y < s.y0) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** 统计同一个 DNA 块在当前时间线窗口内跨柱分布与前缀偏移稳定性 */
export function dnaBlockStats(occs, steps) {
  if (!Array.isArray(occs) || occs.length === 0) return null;
  let minOffset = Infinity;
  let maxOffset = -Infinity;
  let minTok = Infinity;
  let maxTok = -Infinity;
  let foldedSteps = 0;
  let rawSteps = 0;
  for (let i = 0; i < occs.length; i++) {
    const o = occs[i];
    if (o.startTok < minOffset) minOffset = o.startTok;
    if (o.startTok > maxOffset) maxOffset = o.startTok;
    if (o.v < minTok) minTok = o.v;
    if (o.v > maxTok) maxTok = o.v;
    if (o.folded) foldedSteps++;
    else rawSteps++;
  }
  const first = occs[0];
  const last = occs[occs.length - 1];
  const firstStep = steps && steps[first.barIdx];
  const lastStep = steps && steps[last.barIdx];
  return {
    count: occs.length,
    firstSeq: firstStep ? firstStep.seq : first.barIdx + 1,
    lastSeq: lastStep ? lastStep.seq : last.barIdx + 1,
    contiguous: occs.length === last.barIdx - first.barIdx + 1,
    minOffset,
    maxOffset,
    offsetDrift: maxOffset - minOffset,
    minTok,
    maxTok,
    foldedSteps,
    rawSteps,
    hasFoldTransition: foldedSteps > 0 && rawSteps > 0,
  };
}

