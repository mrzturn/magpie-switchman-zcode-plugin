// 内核还没发布时用的工具定义：只保证工具名和参数形状正确，描述从简。
// 内核发布之后一律以内核里的定义为准（switchman.acp.tools.js 的 ACP_TOOLS）——
// 系统提示词、nudge 文案里引用的工具说明都在内核那一侧，不在插件里重复维护。
// 首次安装的那一个会话里，ZCode 在网关处理第一个请求之前就来问工具清单，这时用的就是这份兜底。

export const FALLBACK_TOOLS = [
  {
    name: "compress",
    description:
      "Replace consumed conversation ranges with self-contained summaries you write. content = ONE plain string holding ALL ranges — each block starts with its 'm00150–m00220 optional topic' header line followed by that block's summary. Use when content is genuinely consumed.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "ONE plain string holding ALL ranges to compress — each block starts with its 'm00150–m00220 optional topic' header line followed by that block's summary markdown. Batch multiple ranges into ONE call.",
        },
      },
      required: ["content"],
    },
  },
  {
    name: "decompress",
    description: "Restores previously compressed content by returning it as this tool's result (read-only). Pass blockId for a whole block, or startId/endId for a message range.",
    inputSchema: {
      type: "object",
      properties: {
        blockId: { type: "string", description: "Block ID to restore (e.g. b5)" },
        startId: { type: "string", description: "First message ref of a range (e.g. m00150)" },
        endId: { type: "string", description: "Last message ref of a range (e.g. m00220)" },
        expand: { type: "boolean", description: "With blockId: also unfold the block back into the conversation permanently" },
      },
    },
  },
  {
    name: "search_context",
    description: "Search through compressed block summaries and folded-away originals by keyword. Use BEFORE decompressing to find the right block.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number", description: "Max results (default 5)" },
      },
      required: ["query"],
    },
  },
  {
    name: "acp_status",
    description: "Show context usage and compressible ranges. No args = overview.",
    inputSchema: { type: "object", properties: {} },
  },
];

// MCP 工具注解，与内核的 ACP_TOOLS 保持一致：ZCode 对没有 readOnlyHint 的 MCP 工具每次调用都要人工审批，
// 而 compress 是 nudge 之后必须立刻执行的动作
export const FALLBACK_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
for (const tool of FALLBACK_TOOLS) tool.annotations = FALLBACK_ANNOTATIONS;
