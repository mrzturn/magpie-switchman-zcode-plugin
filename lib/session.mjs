// 读写网关写下的会话数据（只读消息库；compress 成功后写回 state.json）。
//
// 目录里的文件与格式见 magpie-switchman 的 switchman.session.js：
//   state.json / history.json / messages.jsonl / meta.json / usage.json

import fs from "node:fs";
import path from "node:path";
import { sessionsRoot, under } from "./kernel.mjs";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function fileIn(root, ...parts) {
  return under(root, path.join(root, ...parts));
}

export const NO_STATE =
  "switchman: this conversation has no compression state yet. The magpie gateway creates it on the first request that carries the compress tool — send one more message and try again.";
export const NO_GATEWAY =
  "switchman: nothing has been written for this conversation. Make sure requests go through magpie with the magpie-switchman plugin enabled.";

/** 创建会话数据的读写器；roots 可注入（测试用），默认取环境变量或约定位置 */
export function makeSessionIo(roots) {
  const root = (roots && roots.sessions) || sessionsRoot();
  return {
    /**
     * 读出一个会话。成功返回 { dir, state, messages, meta }；失败返回 { error }。
     * kernel 是已加载的内核模块（用它的 isAcpState 校验状态文件）。
     */
    readSession(key, kernel) {
      const dir = under(root, path.join(root, key));
      if (!dir) return { error: NO_STATE };
      const stateFile = fileIn(dir, "state.json");
      const state = readJson(stateFile);
      if (!kernel.isAcpState(state)) return { error: NO_STATE };
      const history = readJson(fileIn(dir, "history.json"));
      if (!history || !Array.isArray(history.ids)) return { error: NO_STATE };
      // messages.jsonl 只追加：逐行读进 Map，再按 history 的顺序排好
      const byId = new Map();
      let raw = "";
      try {
        raw = fs.readFileSync(fileIn(dir, "messages.jsonl"), "utf8");
      } catch (e) {
        raw = "";
      }
      let start = 0;
      for (let i = 0; i < raw.length; i++) {
        if (raw.charCodeAt(i) !== 10) continue;
        const line = raw.slice(start, i);
        start = i + 1;
        if (line === "") continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.id && rec.m) byId.set(rec.id, rec.m);
        } catch (e) {
          // 坏行跳过
        }
      }
      const messages = [];
      for (let i = 0; i < history.ids.length; i++) {
        const m = byId.get(history.ids[i]);
        if (m) messages.push(m);
      }
      const usage = readJson(fileIn(dir, "usage.json"));
      if (usage && typeof usage.input === "number") state.usage = usage;
      const meta = readJson(fileIn(dir, "meta.json")) || {};
      return { dir, state, messages, meta };
    },

    /** 把新的压缩状态原子写回（先写临时文件再改名） */
    writeState(dir, state) {
      const target = under(root, dir);
      if (!target) throw new Error("session dir escapes root");
      const file = fileIn(target, "state.json");
      const tmp = file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
  };
}
