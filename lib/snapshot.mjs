// 把一个会话的运行数据投影成面板要的快照（纯函数，不碰文件）。
//
// 数据来自三处：
//   state.json + messages.jsonl → 内核 openSession 给出的视图，也就是模型上一次看到的上下文
//   turns.jsonl                → 网关每一步落下的类别拆分、折叠、事件、上游实报用量
//   usage.json                 → 上游对最近一次响应实报的用量（读进来挂在 state.usage），用来校准估算
//
// token 口径：逐条目的类别是估算（内核的 estimateTokens），上游实报只有每步的总量。
// 时间线里每一步都有自己的估算拆分和实报总量，可以直接对照；
// 当前视图还没有实报（它要多等一次响应），只能给估算——context.ratio 是最近几步「实报 / 估算」
// 的中位数，context.calibrated 是按它等比缩放后的拆分。

import { eventsOf, stepOf } from "./turns.mjs";
import { buildTimelineDna } from "./timeline-dna.mjs";

export const SNAPSHOT_VERSION = 1;
export const DETAIL_MAX_CHARS = 200000;
const PREVIEW_CHARS = 160;
const BLOCK_PREVIEW_CHARS = 220;
const FOLD_EVENT_LIMIT = 400;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function previewOf(text, n) {
  if (typeof text !== "string" || text === "") return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
}

function blockNumberOf(id) {
  const n = parseInt(String(id).slice(1), 10);
  return Number.isFinite(n) ? n : 0;
}

/** 这条消息的 ACP ref；没分配（BLOCKED 或不在台账里）返回 null */
export function refOf(state, m) {
  const byRaw = state && state.messageRefs && state.messageRefs.byRaw;
  const r = byRaw ? byRaw[m.id] : null;
  return typeof r === "string" && r !== "" && r !== "BLOCKED" ? r : null;
}

/**
 * 把各类估算等比缩放到 actual。四舍五入的误差记在最大的一类上，保证合计严格等于 actual。
 * 估算合计为 0 时无从缩放，返回 null。
 */
export function calibrate(est, actual) {
  const keys = Object.keys(est);
  let total = 0;
  for (const k of keys) total += num(est[k]);
  if (!(total > 0) || !(actual > 0)) return null;
  const scale = actual / total;
  const out = {};
  let sum = 0;
  let big = keys[0];
  for (const k of keys) {
    const v = Math.max(0, Math.round(num(est[k]) * scale));
    out[k] = v;
    sum += v;
    if (v > out[big]) big = k;
  }
  out[big] += actual - sum;
  return out;
}

/** 最后一条带实报用量的步记录（没有明细、或最后一步还没回填时为 null） */
function lastTurnWithUsage(turns) {
  for (let i = turns.length - 1; i >= 0; i--) {
    const rec = turns[i];
    if (rec && rec.usage && typeof rec.usage.input === "number" && num(rec.estTotal) > 0) return rec;
  }
  return null;
}

/**
 * 校准系数：最近几步「实报 / 估算」的中位数。每一步拿自己的实报比自己的估算，
 * 反映估算器偏高或偏低多少；面板用它把当前视图的估算折成更接近上游计数的值。没有实报返回 null。
 */
export function ratioOf(turns, windowSize = 5) {
  const rs = [];
  for (let i = turns.length - 1; i >= 0 && rs.length < windowSize; i--) {
    const rec = turns[i];
    if (rec && rec.usage && typeof rec.usage.input === "number" && num(rec.estTotal) > 0) {
      rs.push(rec.usage.input / num(rec.estTotal));
    }
  }
  if (rs.length === 0) return null;
  rs.sort((a, b) => a - b);
  const mid = rs.length >> 1;
  return rs.length % 2 ? rs[mid] : (rs[mid - 1] + rs[mid]) / 2;
}

/**
 * 投影出一个会话的快照。input:
 *   kernel  已加载的内核模块命名空间（lib/kernel.mjs 的 loadKernel）
 *   sess    sessionIo.readSession 的结果：{ state, messages, meta }
 *   turns   每步明细（lib/turns.mjs 的 readTurns().turns）
 *   key     会话目录名；partial = turns.jsonl 末尾不完整
 */
export function buildSnapshot(input) {
  const kernel = input.kernel;
  const sess = input.sess;
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const key = input.key;
  const now = typeof input.now === "number" ? input.now : Date.now();
  const state = sess.state;
  const messages = Array.isArray(sess.messages) ? sess.messages : [];
  const meta = sess.meta || {};
  const last = turns.length > 0 ? turns[turns.length - 1] : null;
  const limit = typeof meta.limit === "number" && meta.limit > 0 ? meta.limit : 200000;
  const config = kernel.resolveAcpConfig(meta.config || {});
  const usage =
    state.usage && typeof state.usage.input === "number"
      ? { input: state.usage.input, output: num(state.usage.output), at: num(state.usage.at) }
      : null;

  const snap = {
    v: SNAPSHOT_VERSION,
    key,
    now,
    session: {
      key,
      model: typeof meta.model === "string" ? meta.model : null,
      protocol: typeof meta.protocol === "string" ? meta.protocol : null,
      limit,
      updatedAt: num(meta.updatedAt),
      kernel: typeof meta.kernel === "string" ? meta.kernel : null,
      toolCount: typeof meta.toolsCount === "number" ? meta.toolsCount : null,
      toolBytes: typeof meta.toolsBytes === "number" ? meta.toolsBytes : null,
      messages: messages.length,
      steps: turns.length,
    },
    usage,
    limits: {
      limit,
      nudge: Math.round(limit * config.maxContextLimitPct),
      emergency: Math.round(limit * config.emergencyThresholdPct),
    },
    tokenCount: null,
    tokenCountSource: null,
    view: null,
    context: null,
    decision: null,
    blocks: [],
    timeline: [],
    timelineDna: null,
    events: [],
    source: { turns: turns.length, partial: input.partial === true, census: false, error: null },
  };

  // 折叠块台账：全部块（含已停用的），按创建顺序
  const blocks = Array.isArray(state.blocks) ? state.blocks : [];
  snap.blocks = blocks
    .map((b) => ({
      id: b.blockId,
      tier: typeof b.tier === "number" ? b.tier : 1,
      from: b.startRef,
      to: b.endRef,
      n: Array.isArray(b.effectiveMessageIds) ? b.effectiveMessageIds.length : 0,
      was: num(b.compressedTokens),
      tok: num(b.summaryTokens),
      kids: Array.isArray(b.directBlockIds) ? b.directBlockIds.slice() : [],
      active: b.active !== false,
      createdAt: typeof b.createdAt === "number" ? b.createdAt : null,
      deactivatedAt: typeof b.deactivatedAt === "number" ? b.deactivatedAt : null,
      topic: b.topic || null,
      chars: typeof b.summary === "string" ? b.summary.length : 0,
      preview: previewOf(b.summary || "", BLOCK_PREVIEW_CHARS),
    }))
    .sort((a, b) => blockNumberOf(a.id) - blockNumberOf(b.id));

  // 视图与决策：内核按当前状态重放一遍 processTurn（不注入提示），得到模型上一次看到的上下文
  let session = null;
  if (typeof kernel.openSession === "function") {
    try {
      session = kernel.openSession({ state, messages, config, limit, compressToolName: meta.compressToolName || null });
    } catch (e) {
      snap.source.error = "openSession failed: " + (e && e.message ? e.message : e);
    }
  }
  if (session) {
    const d = session.decision || {};
    snap.tokenCount = num(session.tokenCount);
    snap.tokenCountSource = session.tokenCountSource || null;
    const b = d.breakdown;
    snap.decision = {
      tier: d.tier === undefined ? null : d.tier,
      reason: d.reason === undefined ? null : d.reason,
      contextUsage: typeof d.contextUsage === "number" ? d.contextUsage : null,
      growthSinceReference: typeof d.growthSinceReference === "number" ? d.growthSinceReference : null,
      nudgeGrowthTokens: typeof d.nudgeGrowthTokens === "number" ? d.nudgeGrowthTokens : null,
      growthFloor: typeof d.growthFloor === "number" ? d.growthFloor : null,
      tierThresholds: d.tierThresholds || null,
      breakdown: b
        ? {
            t1Eff: num(b.t1Eff),
            t2Pen: num(b.t2Pen),
            t3Pen: num(b.t3Pen),
            overLimit: b.overLimit === true,
            emergencyOverride: b.emergencyOverride === true,
            escalationBand: b.escalationBand === true,
          }
        : null,
    };
  }

  // DNA：逐条目的类别与 token（内核 census）。系统提示与工具声明不在会话数据里（它们在请求体里），
  // 取网关上一步落下的实测；没有明细的老会话这两类只能记 0，面板会标出来。
  if (session && Array.isArray(session.view) && typeof kernel.censusOf === "function") {
    let census = null;
    try {
      census = kernel.censusOf({ view: session.view, state });
    } catch (e) {
      snap.source.error = "census failed: " + (e && e.message ? e.message : e);
    }
    if (census) {
      snap.source.census = true;
      const byId = new Map();
      for (const u of session.view) if (u && u.id != null && !byId.has(u.id)) byId.set(u.id, u);
      const items = census.items.map((it, i) => {
        const u = byId.get(it.id) || {};
        const item = { i, cat: it.cat, ref: it.ref || null, id: it.id, tokens: num(it.tokens) };
        if (it.role) item.role = it.role; // 角色 / 内容类型只在有值时带上，面板用它们区分「其它」里的块类型
        if (it.kind) item.kind = it.kind;
        if (u.opaque) item.opaque = String(u.opaque).slice(0, 40); // 不透明块（图片、文档等）的类型，面板里标出来
        if (it.inj) item.inj = it.inj;
        if (it.orig != null) item.orig = it.orig;
        if (it.what) item.what = it.what;
        if (it.arc) item.arc = it.arc;
        if (it.tool) item.tool = it.tool;
        if (it.blockId) {
          item.blockId = it.blockId;
          item.tier = it.tier;
          item.to = it.to;
          item.n = it.n;
        }
        // 摘要条目预览写它盖住了什么（正文走块详情）；其余条目预览正文开头
        item.preview = it.blockId ? it.blockId + " · " + (it.ref || "") + "–" + (it.to || "") : previewOf(u.text, PREVIEW_CHARS);
        return item;
      });
      const est = Object.assign({}, census.totals);
      const hasSystem = !!(last && last.est);
      if (hasSystem) {
        est.system = num(last.est.system);
        est.tools = num(last.est.tools);
      }
      const messageTokens = num(census.total);
      const total = est.system + est.tools + messageTokens;
      snap.view = {
        items,
        total: messageTokens,
        count: items.length,
        counts: census.counts,
        overlays: {
          injected: num(census.overlays && census.overlays.injected),
          metaTools: num(census.overlays && census.overlays.metaTools),
        },
        opaque: items.filter((it) => it.opaque).length, // 图片、文档等按字符量不出 token 的块数
        systemKnown: hasSystem,
      };

      // 水位。实报 usage.input 是上游对某一步请求提示的计数，只对应那一步；
      // 当前视图已经多出最后一步的回复，所以当前只能给估算：原始值 + 按近几步实报校准的值
      const lastWithUsage = lastTurnWithUsage(turns);
      const ratio = ratioOf(turns);
      const actual = lastWithUsage
        ? { input: num(lastWithUsage.usage.input), output: num(lastWithUsage.usage.output), at: num(lastWithUsage.at), seq: lastWithUsage.seq }
        : usage
          ? { input: usage.input, output: usage.output, at: usage.at, seq: null }
          : null;
      const changedAfter =
        !!actual &&
        actual.at > 0 &&
        snap.blocks.some((b) => (b.createdAt != null && b.createdAt > actual.at) || (b.deactivatedAt != null && b.deactivatedAt > actual.at));
      snap.context = {
        est,
        total,
        ratio,
        calibrated: ratio != null ? calibrate(est, Math.round(total * ratio)) : null,
        actual,
        drift: lastWithUsage ? num(lastWithUsage.usage.input) - num(lastWithUsage.estTotal) : null,
        stale: changedAfter,
        source: last ? last.src || null : null,
      };
    }
  }

  snap.timeline = turns.map(stepOf);
  snap.timelineDna = buildTimelineDna({ kernel, state, messages, turns });
  // 折叠事件太多时只带最新的一段，总数记在 source.folds 里
  const events = eventsOf(turns, { foldLimit: FOLD_EVENT_LIMIT });
  snap.events = events.events;
  snap.source.folds = { total: events.foldTotal, shown: events.foldShown };
  return snap;
}

/** 一条消息的全文（面板展开条目时按需取）；超长截断 */
export function messageDetail(sess, kernel, id) {
  const messages = Array.isArray(sess.messages) ? sess.messages : [];
  const m = messages.find((x) => x && x.id === id);
  if (!m) return null;
  const text = typeof m.text === "string" ? m.text : "";
  return {
    id: m.id,
    role: m.role,
    contentType: m.contentType || "text",
    toolName: m.toolName || null,
    toolCallId: m.toolCallId || null,
    input: m.input === undefined ? null : m.input,
    ref: refOf(sess.state, m),
    tokens: typeof kernel.countMessageTokens === "function" ? num(kernel.countMessageTokens(m)) : null,
    chars: text.length,
    truncated: text.length > DETAIL_MAX_CHARS,
    text: text.slice(0, DETAIL_MAX_CHARS),
  };
}

/** 一个折叠块的全文摘要与它盖住的消息清单 */
export function blockDetail(sess, id) {
  const state = sess.state;
  const blocks = Array.isArray(state.blocks) ? state.blocks : [];
  const b = blocks.find((x) => x && x.blockId === id);
  if (!b) return null;
  const byId = new Map((Array.isArray(sess.messages) ? sess.messages : []).map((m) => [m.id, m]));
  const ids = Array.isArray(b.effectiveMessageIds) ? b.effectiveMessageIds : [];
  return {
    id: b.blockId,
    tier: typeof b.tier === "number" ? b.tier : 1,
    from: b.startRef,
    to: b.endRef,
    topic: b.topic || null,
    was: num(b.compressedTokens),
    tok: num(b.summaryTokens),
    active: b.active !== false,
    createdAt: typeof b.createdAt === "number" ? b.createdAt : null,
    deactivatedAt: typeof b.deactivatedAt === "number" ? b.deactivatedAt : null,
    kids: Array.isArray(b.directBlockIds) ? b.directBlockIds.slice() : [],
    summary: typeof b.summary === "string" ? b.summary : "",
    chars: typeof b.summary === "string" ? b.summary.length : 0,
    messages: ids.map((mid) => {
      const m = byId.get(mid);
      return m
        ? { id: mid, ref: refOf(state, m), role: m.role, contentType: m.contentType || "text", toolName: m.toolName || null }
        : { id: mid, missing: true };
    }),
  };
}
