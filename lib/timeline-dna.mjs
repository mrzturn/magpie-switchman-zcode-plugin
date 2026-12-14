// 把会话的 messages.jsonl + state.json + turns.jsonl 投影成时间线每一步的纵轴 DNA（纯函数，不碰文件）。
//
// 为什么不扩展 turns.jsonl：
//   turns.jsonl 已经记录了每步的 msgs、活动摘要块清单 blocks、全部折叠桩 folds、以及按类别汇总的 est。
//   结合会话当前的 messages.jsonl 和 state.json，可以精确还原历史每一步的模型阅读顺序视图（含老会话）。
//
// 紧凑编码（避免 300 步 × 200 条膨胀）：
//   catalog: 去重后的 DNA 块词典，每个唯一逻辑块（系统提示、工具声明、摘要块、核心消息、压缩提示）占一项；
//            一条消息在未折叠（toolResult）与被 CCR 折叠（folded）之间切换时共享同一个 catalogIdx，
//            面板悬停它即可在所有柱子上同步高亮同一块并观察其大小/形态变化。
//   steps[t]: 扁平整数数组 [code0, tok0, code1, tok1, ...]（按模型阅读顺序自底向上）：
//            code >= 0 → catalog[code]，类别取 catalog[code].cat；
//            code <  0 → catalog[-code - 1]，本步类别覆写为 "folded"（CCR 已折叠）。

const CAT_ORDER = [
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

const PREVIEW_CHARS = 120;
const BLOCK_PREVIEW_CHARS = 160;
const DEFAULT_STUB_TOKENS = 190;
const DEFAULT_RETIRED_COMPRESS_TOKENS = 48;
const DEFAULT_TAG_TOKENS = 15;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function previewOf(text, n) {
  if (typeof text !== "string" || text === "") return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
}

function refNum(ref) {
  if (typeof ref !== "string" || ref.length < 2 || ref[0] !== "m") return -1;
  const n = parseInt(ref.slice(1), 10);
  return Number.isFinite(n) ? n : -1;
}

function refOf(state, m) {
  const byRaw = state && state.messageRefs && state.messageRefs.byRaw;
  const r = byRaw ? byRaw[m.id] : null;
  return typeof r === "string" && r !== "" && r !== "BLOCKED" ? r : null;
}

function isCompressName(name, kernel) {
  if (typeof name !== "string" || !name) return false;
  if (kernel && typeof kernel.baseToolName === "function") return kernel.baseToolName(name) === "compress";
  return /(?:^|__)compress$/.test(name);
}

function isMetaToolName(name, kernel) {
  if (typeof name !== "string" || !name) return false;
  if (kernel && typeof kernel.baseToolName === "function" && kernel.TOOL_NAMES) {
    const base = kernel.baseToolName(name);
    return kernel.TOOL_NAMES.has ? kernel.TOOL_NAMES.has(base) : Array.isArray(kernel.TOOL_NAMES) && kernel.TOOL_NAMES.includes(base);
  }
  return /(?:^|__)(?:compress|decompress|search_context|acp_status)$/.test(name);
}

/** 玩具内核或 censusOf 返回条数与 messages 不一致时的兜底逐条分类 */
function fallbackClassify(messages, state, kernel) {
  const count = kernel && typeof kernel.countMessageTokens === "function" ? kernel.countMessageTokens : (m) => Math.ceil(String((m && m.text) || "").length / 4);
  const stubOf = kernel && typeof kernel.stubInfoOf === "function" ? kernel.stubInfoOf : null;
  return messages.map((m) => {
    const ref = refOf(state, m);
    const tokens = Math.max(0, Math.round(num(count(m))));
    const kind = (m && m.contentType) || "text";
    if (m.role === "system") return { cat: "system", ref, tokens, tool: null, orig: null };
    if (kind === "opaque") return { cat: "other", ref, tokens, tool: null, orig: null };
    if (kind === "reasoning") return { cat: "reasoning", ref, tokens, tool: null, orig: null };
    if (kind === "tool-call") {
      const cat = isMetaToolName(m.toolName, kernel) ? "meta" : "toolCall";
      return { cat, ref, tokens, tool: m.toolName || null, orig: null };
    }
    if (kind === "tool-result") {
      const st = stubOf ? stubOf(m.text || "") : null;
      if (st) return { cat: "folded", ref, tokens, tool: m.toolName || null, orig: num(st.orig) || null, what: st.what || null, arc: st.ref || null };
      return { cat: "toolResult", ref, tokens, tool: m.toolName || null, orig: null };
    }
    if (m.role === "assistant") return { cat: "assistant", ref, tokens, tool: null, orig: null };
    if (m.role === "user") return { cat: "user", ref, tokens, tool: null, orig: null };
    return { cat: "other", ref, tokens, tool: null, orig: null };
  });
}

/** 一次性计算全部核心消息的基线类别与 token（O(M)） */
function analyzeMessages(messages, state, kernel) {
  if (!messages.length) return [];
  let items = null;
  if (kernel && typeof kernel.censusOf === "function") {
    try {
      const c = kernel.censusOf({ view: messages, state });
      if (c && Array.isArray(c.items) && c.items.length === messages.length) items = c.items;
    } catch {
      items = null;
    }
  }
  if (!items) return fallbackClassify(messages, state, kernel);
  return items.map((it, i) => {
    const m = messages[i];
    return {
      cat: it.cat || "other",
      ref: it.ref || refOf(state, m),
      tokens: Math.max(0, Math.round(num(it.tokens))),
      tool: it.tool || (m && m.toolName) || null,
      orig: it.orig != null ? num(it.orig) : null,
      what: it.what || null,
      arc: it.arc || null,
    };
  });
}

/**
 * 把 step 内某类别的一组段按比例整数校准到目标合计 target，
 * 使 DNA 视图每一根柱的类别合计与总高度都与 turns.jsonl 严格一致（切换 DNA ↔ 类别零跳动）。
 */
function reconcileCategory(segs, idxs, target) {
  if (idxs.length === 0) return;
  let sum = 0;
  for (let i = 0; i < idxs.length; i++) sum += segs[idxs[i]].tokens;
  if (sum === target) return;
  if (target <= 0) {
    for (let i = 0; i < idxs.length; i++) segs[idxs[i]].tokens = 0;
    return;
  }
  if (sum <= 0) {
    const each = Math.floor(target / idxs.length);
    let rem = target - each * idxs.length;
    for (let i = 0; i < idxs.length; i++) {
      segs[idxs[i]].tokens = each + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    }
    return;
  }
  const scale = target / sum;
  let acc = 0;
  let maxPos = idxs[0];
  let maxVal = -1;
  for (let i = 0; i < idxs.length; i++) {
    const pos = idxs[i];
    const v = Math.max(0, Math.round(segs[pos].tokens * scale));
    segs[pos].tokens = v;
    acc += v;
    if (v > maxVal) {
      maxVal = v;
      maxPos = pos;
    }
  }
  const diff = target - acc;
  if (diff !== 0) segs[maxPos].tokens = Math.max(0, segs[maxPos].tokens + diff);
}

/** 构造时间线纵轴 DNA：共享词典 + 每步扁平段数组 */
export function buildTimelineDna({ kernel, state, messages, turns }) {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const cores = Array.isArray(messages) ? messages : [];
  const stateBlocks = Array.isArray(state && state.blocks) ? state.blocks : [];
  const blockMap = new Map();
  const blockByCallKey = new Map();
  for (const b of stateBlocks) {
    if (!b || !b.blockId) continue;
    blockMap.set(b.blockId, b);
    if (b.callKey) {
      let arr = blockByCallKey.get(b.callKey);
      if (!arr) {
        arr = [];
        blockByCallKey.set(b.callKey, arr);
      }
      arr.push(b.blockId);
    }
  }

  const baseInfo = analyzeMessages(cores, state, kernel);
  const callKeyOf = kernel && typeof kernel.callKeyOfContent === "function" ? kernel.callKeyOfContent : null;
  const compressCallMeta = cores.map((m) => {
    if (!m || m.contentType !== "tool-call" || !isCompressName(m.toolName, kernel)) return null;
    const content = m.input && typeof m.input.content === "string" ? m.input.content : "";
    const key = callKeyOf && content ? callKeyOf(content) : null;
    return { key };
  });
  // 压缩工具在这份会话里的真实名字（内核的 droppedCompressTurns 按工具名认 compress 调用）
  const compressNames = new Set();
  for (let i = 0; i < cores.length; i++) if (compressCallMeta[i]) compressNames.add(cores[i].toolName);
  const canDropTurns = kernel && typeof kernel.droppedCompressTurns === "function";

  // 共享词典：按稳定 key 去重
  const catalog = [];
  const keyToIdx = new Map();
  function intern(key, make) {
    let idx = keyToIdx.get(key);
    if (idx !== undefined) return idx;
    idx = catalog.length;
    keyToIdx.set(key, idx);
    catalog.push(make());
    return idx;
  }

  // 消息归档哈希回查（仅作 rec.folds 缺 m-ref 时的兜底）
  const arcToMsgIdx = new Map();
  for (let i = 0; i < baseInfo.length; i++) {
    if (baseInfo[i].arc) arcToMsgIdx.set(baseInfo[i].arc, i);
  }

  // 若会话中途发生过 reset（gen === "reset" 或数值代号切换），之前的步属于上一代已覆盖的历史消息，只能按类别兜底渲染
  let lastReset = -1;
  const lastGen = turns.length > 0 ? turns[turns.length - 1] && turns[turns.length - 1].gen : null;
  const numericGen = typeof lastGen === "number";
  for (let i = turns.length - 1; i >= 0; i--) {
    const g = turns[i] && turns[i].gen;
    if (g === "reset") {
      lastReset = i;
      break;
    }
    if (numericGen && typeof g === "number" && g !== lastGen) {
      lastReset = i + 1;
      break;
    }
  }

  const steps = new Array(turns.length);
  // 到当前步为止出现过的块（v2 起：块承接过的 compress 调用退出视图，被 expand 停用的块也算）
  const seenBlockIds = new Set();

  for (let t = 0; t < turns.length; t++) {
    const rec = turns[t] || {};
    const est = rec.est || {};
    const rawSegs = [];

    // 判断这一步能否用当前 cores 精确重建
    const canReconstruct = t >= lastReset && cores.length > 0 && num(rec.msgs) > 0;

    if (!canReconstruct) {
      // 兜底：无消息正文或属于 reset 前的废弃代，按类别直接建段
      for (const cat of CAT_ORDER) {
        const v = Math.round(num(est[cat]));
        if (v <= 0) continue;
        const idx =
          cat === "system"
            ? intern("sys", () => ({ key: "sys", cat: "system", label: "系统提示" }))
            : cat === "tools"
              ? intern("tools", () => ({ key: "tools", cat: "tools", label: "工具声明" }))
              : cat === "nudge"
                ? intern("nudge", () => ({ key: "nudge", cat: "nudge", label: "压缩提示" }))
                : intern("cat:" + cat, () => ({ key: "cat:" + cat, cat, synthetic: true }));
        rawSegs.push({ idx, cat, tokens: v, folded: false });
      }
      steps[t] = encodeSegs(rawSegs);
      continue;
    }

    const n = Math.min(num(rec.msgs), cores.length);
    const stepBlocks = Array.isArray(rec.blocks) ? rec.blocks : [];
    const stepFolds = Array.isArray(rec.folds) ? rec.folds : [];

    // 1. 构造本步的摘要块归属表（复刻 switchman.acp.view.js 的 buildView）
    const ledgerById = new Map();
    const ownerOf = new Map();
    const fallbackRangeBlocks = [];
    for (const lb of stepBlocks) {
      if (!lb || !lb.id) continue;
      ledgerById.set(lb.id, lb);
      const full = blockMap.get(lb.id);
      if (full && Array.isArray(full.effectiveMessageIds) && full.effectiveMessageIds.length > 0) {
        for (const mid of full.effectiveMessageIds) {
          if (!ownerOf.has(mid)) ownerOf.set(mid, lb.id);
        }
      } else {
        const sIdx = refNum(lb.from);
        const eIdx = refNum(lb.to);
        if (sIdx >= 0 && eIdx >= sIdx) fallbackRangeBlocks.push({ id: lb.id, sIdx, eIdx });
      }
    }

    // 2. 构造本步的折叠桩集合（按 ACP m-ref 与归档哈希双索引）
    const foldByRef = new Map();
    const foldByMsgIdx = new Map();
    for (const f of stepFolds) {
      if (!f) continue;
      if (typeof f.m === "string" && f.m) foldByRef.set(f.m, f);
      else if (f.ref && arcToMsgIdx.has(f.ref)) foldByMsgIdx.set(arcToMsgIdx.get(f.ref), f);
    }

    // 3. 本步要退出视图的 compress 轮（v2 起网关不再发送已完成的 compress 轮：调用 + 结果 + 写摘要的思考）；
    //    v1 的历史步与旧内核仍按旧规则还原（下面的旧调用换成短指针）
    for (const lb of stepBlocks) if (lb && lb.id) seenBlockIds.add(lb.id);
    const dropped = num(rec.v) >= 2 && canDropTurns ? kernel.droppedCompressTurns(cores.slice(0, n), compressNames, state, seenBlockIds) : null;

    // 找本步内最后一次 compress 调用的 key（v1 步骤：复刻旧的 rewriteCompressCall）
    let latestCompressKey = null;
    for (let i = n - 1; i >= 0; i--) {
      const cm = compressCallMeta[i];
      if (cm) {
        latestCompressKey = cm.key;
        break;
      }
    }
    const activeBlockIds = new Set(ledgerById.keys());

    // 4. 固定头部：system（扣除对话内 role==="system" 消息后的固定部分）与 tools
    const msgSegs = [];
    const emitted = new Set();
    let sysInView = 0;

    function makeBlockIdx(blockId) {
      const lb = ledgerById.get(blockId);
      const full = blockMap.get(blockId);
      return intern("blk:" + blockId, () => {
        const from = (lb && lb.from) || (full && full.startRef) || null;
        const to = (lb && lb.to) || (full && full.endRef) || null;
        const tier = lb && typeof lb.tier === "number" ? lb.tier : full && typeof full.tier === "number" ? full.tier : 1;
        const count = lb ? num(lb.n) : full && Array.isArray(full.effectiveMessageIds) ? full.effectiveMessageIds.length : 0;
        const was = lb ? num(lb.was) : full ? num(full.compressedTokens) : 0;
        const topic = full && full.topic ? full.topic : null;
        const preview = full && full.summary ? previewOf(full.summary, BLOCK_PREVIEW_CHARS) : blockId + (from && to ? " · " + from + "–" + to : "");
        return {
          key: "blk:" + blockId,
          cat: "summary",
          blockId,
          tier,
          ref: from,
          to,
          n: count,
          was,
          topic,
          preview,
        };
      });
    }

    for (let i = 0; i < n; i++) {
      const m = cores[i];
      if (!m) continue;
      if (dropped && dropped.has(m.id)) continue; // 已完成的 compress 轮：网关从这一步起不再发送它
      let ownerId = ownerOf.get(m.id);
      if (!ownerId && fallbackRangeBlocks.length > 0) {
        const rn = refNum(baseInfo[i].ref);
        if (rn >= 0) {
          for (const fb of fallbackRangeBlocks) {
            if (rn >= fb.sIdx && rn <= fb.eIdx) {
              ownerId = fb.id;
              break;
            }
          }
        }
      }
      if (ownerId) {
        if (!emitted.has(ownerId)) {
          emitted.add(ownerId);
          const lb = ledgerById.get(ownerId);
          const full = blockMap.get(ownerId);
          const tok = Math.max(0, Math.round(num(lb ? lb.tok : full && full.summaryTokens)));
          msgSegs.push({ idx: makeBlockIdx(ownerId), cat: "summary", tokens: tok, folded: false, endRef: (lb && lb.to) || null });
        }
        continue;
      }

      const info = baseInfo[i];
      const ref = info.ref;
      const fold = (ref && foldByRef.get(ref)) || foldByMsgIdx.get(i) || null;
      const isToolResult = m.contentType === "tool-result";
      // 核心消息在 catalog 中保留其原始类别（tool-result 即使 messages.jsonl 里已存成桩也记作 toolResult）
      const defaultCat = isToolResult && info.cat === "folded" ? "toolResult" : info.cat;
      const idx = intern("msg:" + m.id, () => {
        const entry = {
          key: "msg:" + m.id,
          cat: defaultCat,
          id: m.id,
          ref: ref || null,
          role: m.role || null,
          kind: m.contentType || "text",
        };
        if (info.tool) entry.tool = info.tool;
        if (m.opaque) entry.opaque = String(m.opaque).slice(0, 40);
        if (info.orig != null) entry.orig = info.orig;
        else if (fold && fold.orig != null) entry.orig = num(fold.orig);
        if (info.what) entry.what = info.what;
        else if (fold && fold.what) entry.what = fold.what;
        entry.preview = previewOf(m.text, PREVIEW_CHARS);
        return entry;
      });

      let segCat = defaultCat;
      let folded = false;
      let tok = info.tokens;

      if (fold) {
        segCat = "folded";
        folded = true;
        tok = info.cat === "folded" && info.tokens > 0 ? info.tokens : DEFAULT_STUB_TOKENS;
        // 若该消息在前面步骤以原文先建入词典，补充回填折叠原大小与工具标签
        const entry = catalog[idx];
        if (entry) {
          if (entry.orig == null && fold.orig != null) entry.orig = num(fold.orig);
          if (!entry.what && fold.what) entry.what = fold.what;
        }
      } else if (isToolResult && info.cat === "folded") {
        // messages.jsonl 中存的是折叠后桩，但本步尚未被折叠 → 用原长度 orig 还原
        segCat = "toolResult";
        tok = info.orig && info.orig > 0 ? info.orig : info.tokens;
      } else if (compressCallMeta[i]) {
        // 退役的 compress 调用换成短指针
        const cm = compressCallMeta[i];
        const created = cm.key && blockByCallKey.get(cm.key);
        const hasActiveBlock = created && created.some((bid) => activeBlockIds.has(bid));
        const isLatestPending = !hasActiveBlock && cm.key === latestCompressKey;
        if (!isLatestPending) tok = DEFAULT_RETIRED_COMPRESS_TOKENS;
      }

      // 加上 <acp> 标签注入开销，便于各条相对比例更精准
      if (ref && !folded && segCat !== "system" && segCat !== "meta") tok += DEFAULT_TAG_TOKENS;
      if (segCat === "system") sysInView += tok;

      msgSegs.push({ idx, cat: segCat, tokens: Math.max(0, Math.round(tok)), folded, ref });
    }

    // 未落位的活动块（其覆盖消息不在当前前缀内）按 endRef 序插回
    const unplaced = [];
    for (const lb of stepBlocks) {
      if (lb && lb.id && !emitted.has(lb.id)) unplaced.push(lb);
    }
    if (unplaced.length > 0) {
      unplaced.sort((a, b) => refNum(a.to) - refNum(b.to));
      for (const lb of unplaced) {
        const target = refNum(lb.to);
        let at = msgSegs.length;
        if (target >= 0) {
          for (let j = 0; j < msgSegs.length; j++) {
            const r = refNum(msgSegs[j].ref || msgSegs[j].endRef);
            if (r >= 0 && r > target) {
              at = j;
              break;
            }
          }
        }
        msgSegs.splice(at, 0, {
          idx: makeBlockIdx(lb.id),
          cat: "summary",
          tokens: Math.max(0, Math.round(num(lb.tok))),
          folded: false,
          endRef: lb.to || null,
        });
      }
    }

    // 固定 system + tools 放最底层，接消息视图，顶层放 nudge
    const fixedSys = Math.max(0, Math.round(num(est.system)) - sysInView);
    if (fixedSys > 0) {
      rawSegs.push({
        idx: intern("sys", () => ({ key: "sys", cat: "system", label: "系统提示" })),
        cat: "system",
        tokens: fixedSys,
        folded: false,
      });
    }
    const fixedTools = Math.round(num(est.tools));
    if (fixedTools > 0) {
      rawSegs.push({
        idx: intern("tools", () => ({ key: "tools", cat: "tools", label: "工具声明" })),
        cat: "tools",
        tokens: fixedTools,
        folded: false,
      });
    }
    for (let i = 0; i < msgSegs.length; i++) rawSegs.push(msgSegs[i]);

    const nudgeTok = Math.round(num(est.nudge));
    if (nudgeTok > 0) {
      rawSegs.push({
        idx: intern("nudge", () => ({ key: "nudge", cat: "nudge", label: "压缩提示" })),
        cat: "nudge",
        tokens: nudgeTok,
        folded: false,
      });
    }

    // 5. 按类别把本步段合计严格对齐 rec.est[cat]
    const byCat = new Map();
    for (let i = 0; i < rawSegs.length; i++) {
      const c = rawSegs[i].cat;
      let arr = byCat.get(c);
      if (!arr) {
        arr = [];
        byCat.set(c, arr);
      }
      arr.push(i);
    }
    for (const cat of CAT_ORDER) {
      const target = Math.round(num(est[cat]));
      const idxs = byCat.get(cat);
      if (idxs && idxs.length > 0) {
        reconcileCategory(rawSegs, idxs, target);
      } else if (target > 0) {
        // 某类别 est > 0 但重建没命中具体消息（例如数据不完整）时补一个兜底段，不丢柱高
        const idx =
          cat === "system"
            ? intern("sys", () => ({ key: "sys", cat: "system", label: "系统提示" }))
            : cat === "tools"
              ? intern("tools", () => ({ key: "tools", cat: "tools", label: "工具声明" }))
              : cat === "nudge"
                ? intern("nudge", () => ({ key: "nudge", cat: "nudge", label: "压缩提示" }))
                : intern("cat:" + cat, () => ({ key: "cat:" + cat, cat, synthetic: true }));
        rawSegs.push({ idx, cat, tokens: target, folded: false });
      }
    }

    steps[t] = encodeSegs(rawSegs);
  }

  return { catalog, steps };
}

function encodeSegs(segs) {
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!(s.tokens > 0)) continue;
    out.push(s.folded ? -s.idx - 1 : s.idx, s.tokens);
  }
  return out;
}
