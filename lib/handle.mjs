// 工具执行：把一次 MCP 调用变成对内核的一次调用。
//
// 会话绑定：ZCode 在每次 tools/call 的 _meta 里盖上 session_id（sess_<uuid>），
// 去掉 sess_ 前缀就是 magpie 那边 ctx.session 里的同一个会话 id——两边据此定位同一个会话目录。
// 拿不到会话 id 就明确报错，不猜。
//
// 执行流程（compress）：读会话 → 在状态副本上重做网关上一请求做过的 ref 分配（openSession）
// → applyCompression → 成功则把新状态原子写回。网关下一个请求读到新状态，视图随之变小。

import { loadKernel as loadKernelDefault } from "./kernel.mjs";
import { makeSessionIo as makeSessionIoDefault } from "./session.mjs";
import { FALLBACK_TOOLS } from "./tools-fallback.mjs";

export const NOT_PUBLISHED =
  "switchman: the compression kernel is not published yet. Is the magpie plugin magpie-switchman installed and enabled in magpie (check `magpie plugin list`)? It publishes the kernel the first time it handles a request.";
export const NO_SESSION = "switchman: cannot tell which conversation this call belongs to (no session id on the tool call).";

/** ZCode 给插件工具加前缀（mcp__plugin_<市场>_<插件>__compress）；只认最后一段 */
export function baseName(name) {
  const s = String(name || "");
  const at = s.lastIndexOf("__");
  return at >= 0 ? s.slice(at + 2) : s;
}

/** 从调用的 _meta 或参数里取会话 id，并去掉 ZCode 的 sess_ 前缀 */
export function sessionIdOf(meta, args) {
  const rc = meta && meta["com.zcode/request-context"];
  const raw = (meta && meta.session_id) || (rc && rc.session_id) || (args && args.session) || "";
  const s = String(raw).trim();
  return s === "" ? null : s.startsWith("sess_") ? s.slice(5) : s;
}

/**
 * 创建处理器。deps 全部可注入（测试时不碰真实文件）：
 *   loadKernel  () => Promise<kernelModule | null>
 *   sessionIo   { readSession(key, kernel), writeState(dir, state) }
 */
export function createHandler(deps) {
  const d = deps || {};
  const loadKernel = d.loadKernel || loadKernelDefault;
  const sessionIo = d.sessionIo || makeSessionIoDefault();
  const log = d.log || (() => {});
  const now = d.now || (() => Date.now());

  async function call(params) {
    try {
      const name = baseName(params.name);
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
      const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
      if (!FALLBACK_TOOLS.some((t) => t.name === name)) return { protocolError: "unknown tool: " + name };

      const kernel = await loadKernel();
      if (!kernel) return { ok: false, text: NOT_PUBLISHED };
      const sessionId = sessionIdOf(meta, args);
      if (!sessionId) return { ok: false, text: NO_SESSION };
      const key = kernel.sessionKeyOf(sessionId);
      const sess = sessionIo.readSession(key, kernel);
      if (sess.error) return { ok: false, text: sess.error };

      const info = sess.meta || {};
      const extra = { config: kernel.resolveAcpConfig(info.config || {}), compressToolName: info.compressToolName || null, now: now() };
      const session = kernel.openSession({
        state: sess.state,
        messages: sess.messages,
        config: extra.config,
        limit: info.limit,
        compressToolName: extra.compressToolName,
      });

      let out;
      let persist = false;
      if (name === "compress") {
        out = kernel.runCompress(session, args, extra);
        persist = out.ok;
      } else if (name === "decompress") {
        out = kernel.runDecompress(session, args, extra);
        persist = out.ok && args.expand === true;
      } else if (name === "search_context") {
        out = kernel.runSearch(session, args);
      } else {
        out = kernel.runStatus(session, extra);
      }
      if (persist) sessionIo.writeState(sess.dir, out.state);
      log(`${name} session=${key} ok=${out.ok}`);
      return { ok: out.ok, text: out.text };
    } catch (e) {
      return { ok: false, text: "switchman: internal error — " + (e && e.message ? e.message : String(e)) };
    }
  }

  return {
    /** 工具清单：内核已发布就用内核里的完整定义，否则用兜底的那份 */
    async listTools() {
      const kernel = await loadKernel();
      return kernel && Array.isArray(kernel.ACP_TOOLS) ? kernel.ACP_TOOLS : FALLBACK_TOOLS;
    },
    call,
  };
}
