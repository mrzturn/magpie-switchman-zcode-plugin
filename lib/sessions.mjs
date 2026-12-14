// 会话清单：面板顶部的会话切换，以及「请求没带会话 id」时挑最近活跃的会话，都从这里拿。
// 只读 meta.json / usage.json，不碰 state.json 和消息库——清单要轻。

import fs from "node:fs";
import path from "node:path";
import { sessionsRoot } from "./kernel.mjs";
import { TURNS_FILE } from "./turns.mjs";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function countLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return 0;
  }
  let n = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue;
    if (text.slice(start, i).trim() !== "") n++;
    start = i + 1;
  }
  if (text.slice(start).trim() !== "") n++;
  return n;
}

/**
 * 列出所有写过压缩状态的会话，最近活跃的在前。
 * 每项：{ key, model, limit, protocol, updatedAt, at, input, output, turns }
 *   at / input / output 是上游对最近一次响应实报的用量；turns 是每步明细的条数
 */
export function listSessions(root = sessionsRoot()) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    // 符号链接不算（目录必须是真实目录，key 才能直接拼路径）
    if (!ent.isDirectory()) continue;
    const dir = path.join(root, ent.name);
    const stateFile = path.join(dir, "state.json");
    if (!fs.existsSync(stateFile)) continue;
    const meta = readJson(path.join(dir, "meta.json")) || {};
    const usage = readJson(path.join(dir, "usage.json")) || {};
    let updatedAt = typeof meta.updatedAt === "number" ? meta.updatedAt : 0;
    if (!updatedAt) {
      try {
        updatedAt = fs.statSync(stateFile).mtimeMs;
      } catch (e) {
        updatedAt = 0;
      }
    }
    out.push({
      key: ent.name,
      model: typeof meta.model === "string" ? meta.model : null,
      limit: typeof meta.limit === "number" ? meta.limit : 0,
      protocol: typeof meta.protocol === "string" ? meta.protocol : null,
      updatedAt,
      at: typeof usage.at === "number" ? usage.at : 0,
      input: typeof usage.input === "number" ? usage.input : null,
      output: typeof usage.output === "number" ? usage.output : null,
      turns: countLines(path.join(dir, TURNS_FILE)),
    });
  }
  out.sort((a, b) => Math.max(b.updatedAt, b.at) - Math.max(a.updatedAt, a.at));
  return out;
}

/** 最近活跃的会话；一个都没有返回 null */
export function newestSession(root = sessionsRoot()) {
  const list = listSessions(root);
  return list.length > 0 ? list[0] : null;
}

/** 从请求的会话 id 得到目录名；这个会话还没有数据时返回 null */
export function knownSession(sessionId, kernel, root = sessionsRoot()) {
  if (!sessionId || !kernel) return null;
  const key = kernel.sessionKeyOf(sessionId);
  const list = listSessions(root);
  for (const s of list) if (s.key === key) return s;
  return null;
}
