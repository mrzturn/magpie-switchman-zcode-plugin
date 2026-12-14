// 读网关写的每步明细：turns.jsonl，一行一个主线请求（格式见 magpie-switchman 的 switchman.turns.js）。
// 时间线、事件流、每一步的类别拆分都从这里来；老会话没有这个文件，面板退回「只有总量」。

import fs from "node:fs";
import path from "node:path";
import { under } from "./kernel.mjs";

export const TURNS_FILE = "turns.jsonl";

/** 解析文本：坏行、没有 seq 的行丢弃；最后一行不完整（读到时网关正在追加）记为 partial */
export function parseTurns(text) {
  const turns = [];
  let partial = false;
  if (typeof text !== "string" || text === "") return { turns, partial };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    let rec = null;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      rec = null;
    }
    if (!rec || typeof rec !== "object" || typeof rec.seq !== "number") {
      // 只有最后一行才可能是「写了一半」；中间的坏行就是坏行
      if (i === lines.length - 1) partial = true;
      continue;
    }
    turns.push(rec);
  }
  return { turns, partial };
}

/** 读一个会话目录的明细。目录为空、文件不存在、读不了，都按「没有明细」处理，不抛错 */
export function readTurns(dir) {
  const empty = { turns: [], partial: false, missing: true };
  if (typeof dir !== "string" || dir === "") return empty;
  const file = under(dir, path.join(dir, TURNS_FILE));
  if (!file) return empty;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return empty;
  }
  return Object.assign(parseTurns(text), { missing: false });
}

/** 一条记录在面板里的精简形态：数组只留条数，逐条内容需要时再从 turns.jsonl 取 */
export function stepOf(rec) {
  return {
    seq: rec.seq,
    at: rec.at,
    ms: rec.ms,
    gen: rec.gen,
    ctx: rec.ctx,
    src: rec.src,
    est: rec.est,
    estTotal: rec.estTotal,
    msgs: rec.msgs,
    view: rec.view,
    blocks: Array.isArray(rec.blocks) ? rec.blocks.length : 0,
    folds: Array.isArray(rec.folds) ? rec.folds.length : 0,
    ccr: Array.isArray(rec.ccr) ? rec.ccr.length : 0,
    ops: rec.ops || null,
    growth: typeof rec.growth === "number" ? rec.growth : null,
    floor: typeof rec.floor === "number" ? rec.floor : null,
    thr: rec.thr || null,
    usage: rec.usage && typeof rec.usage.input === "number" ? { input: rec.usage.input, output: rec.usage.output || 0 } : null,
    abandoned: rec.abandoned === true,
    events: Array.isArray(rec.events) ? rec.events : [],
  };
}

// 明细记录里会重复记的块事件：块的增减改为从两步的块清单比出来，这几种不再直接采用
const BLOCK_EVENTS = new Set(["block", "distill", "expand"]);

/**
 * 把各步的事件摊平成一条事件流，最新的在前。CCR 新折叠的工具结果也是事件（t = "fold"）。
 * 折叠事件量很大（一步几十条，长会话几千条），只保留最新 foldLimit 条；
 * 结构性事件（建块、蒸馏、展开、提示、重置）条数有限，全部保留。
 */
export function eventsOf(turns, opts) {
  const foldLimit = opts && typeof opts.foldLimit === "number" ? opts.foldLimit : 400;
  const all = [];
  const folds = [];
  let ord = 0;
  const push = (list, e) => list.push({ k: [e.at, e.seq, ord++], e });
  for (let r = 0; r < turns.length; r++) {
    const rec = turns[r];
    // 块的增减以每一步记下的块清单为准：拿这一步和上一步的清单比，新的就是这一步之前建的、少的就是被停用的。
    // compress / decompress 是在两次请求之间由插件进程改状态的，所以事件记在「变化之后的第一步」上。
    // 明细里记下的 block / distill / expand 不再用（同一件事会重复）；start / reset / nudge 照用。
    const events = Array.isArray(rec.events) ? rec.events : [];
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (!e || BLOCK_EVENTS.has(e.t)) continue;
      push(all, Object.assign({ at: rec.at, seq: rec.seq }, e));
    }
    const blocks = Array.isArray(rec.blocks) ? rec.blocks : [];
    const fresh = rec.gen === "new" || rec.gen === "reset" || r === 0;
    if (!fresh) {
      const prev = Array.isArray(turns[r - 1].blocks) ? turns[r - 1].blocks : [];
      const prevIds = new Set(prev.map((b) => b && b.id));
      const nowIds = new Set(blocks.map((b) => b && b.id));
      const consumed = new Set();
      for (const b of blocks) {
        if (!b || prevIds.has(b.id)) continue;
        for (const kid of Array.isArray(b.kids) ? b.kids : []) consumed.add(kid);
        push(all, { at: rec.at, seq: rec.seq, t: b.kids && b.kids.length ? "distill" : "block", id: b.id, tier: b.tier, from: b.from, to: b.to, n: b.n, was: b.was, tok: b.tok, kids: Array.isArray(b.kids) ? b.kids.slice() : [] });
      }
      for (const b of prev) if (b && !nowIds.has(b.id) && !consumed.has(b.id)) push(all, { at: rec.at, seq: rec.seq, t: "expand", id: b.id });
    }
    const ccr = Array.isArray(rec.ccr) ? rec.ccr : [];
    for (let i = 0; i < ccr.length; i++) {
      const f = ccr[i];
      folds.push({ t: "fold", at: rec.at, seq: rec.seq, ref: f.ref || null, orig: f.orig == null ? null : f.orig, what: f.what || null });
    }
  }
  // 丢最旧的折叠事件，留下的按时间归位
  const kept = folds.slice(Math.max(0, folds.length - foldLimit));
  for (let i = 0; i < kept.length; i++) push(all, kept[i]);
  all.sort((a, b) => b.k[0] - a.k[0] || b.k[1] - a.k[1] || b.k[2] - a.k[2]);
  return { events: all.map((x) => x.e), foldTotal: folds.length, foldShown: kept.length };
}
