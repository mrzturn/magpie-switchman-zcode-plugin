# Switchman for ZCode（magpie-switchman-zcode-plugin）

一个 ZCode 插件，给模型注册四个上下文管理工具，配合 magpie 网关插件 [magpie-switchman](https://github.com/mrzturn/magpie-switchman) 一起工作：**模型自己写摘要，把已经用不到的旧对话分层压缩**。折叠策略取自 [bili](https://github.com/ranxianglei/billion-context)（billion-context）的 acp-kernel。

- `compress` — 把一段已经用完的对话换成你写的摘要
- `decompress` — 取回被折叠的原文（只读，不改动对话）
- `search_context` — 在压缩块的摘要和被折原文里按关键词找
- `acp_status` — 上下文用量与当前可压缩的范围

## 两个项目各管什么

摘要要模型来写，所以这件事必须拆成两半——网关不知道模型在想什么，模型看不到完整的历史。

```
ZCode ──请求──▶ magpie 网关（magpie-switchman）
                 │  每个请求：分配消息 ref → 把已折进块里的旧历史换成摘要 → 到时机在末尾追加 nudge
                 │  落盘：状态 / 消息库 / 实测 token 数        ◀── 共享目录 ──▶
                 ▼                                             ~/.config/magpie/switchman/
              上游模型
                 │  看见 <acp>m00042</acp> 标签、摘要块、nudge
                 ▼  发起 compress 调用
ZCode ──▶ 本插件的 MCP 服务
            用 _meta.session_id 找到同一个会话 → 加载网关发布的同一份内核 → 执行 → 写回状态
```

| | magpie-switchman（网关插件） | magpie-switchman-zcode-plugin（本插件） |
|---|---|---|
| 角色 | 状态与消息库的拥有者、每请求的视图改写 | 工具注册与执行 |
| 摘要内核 | 源码在这里，并发布到共享目录 | 从共享目录加载，同一份代码 |
| 什么时候运行 | 每个请求、每个响应 | 模型调用工具时 |

两边靠两样东西对上：**会话 id**（网关拿 `ctx.session`，插件拿 MCP 调用 `_meta.session_id` 去掉 `sess_` 前缀）和**共享目录**（网关写、插件读）。

## 触发规则

与 bili 的默认配置一致，全部是绝对 token 数，不随窗口放大。

| 触发 | 条件 |
|---|---|
| **T1（折原文）** | 自上次锚点以来累计增长 ≥ **22,500**，且可压缩的原文 ≥ **50,000** token |
| **T2（蒸馏 T1 块）** | T1 块的摘要合计 ≥ 75,000 token（或块数达到阈值），且压得过 T1 的可压缩量 |
| **T3（再浓缩 T2 块）** | T2 块的摘要合计 ≥ 75,000 token，且压得过 T1、T2 |
| **压力层** | 上下文用到窗口的 75%：每轮都提醒，直到回落；95% 为紧急 |
| **升级带** | 上下文在 70%–75% 之间：T2/T3 的摘要达到 25,000 token 就提前蒸馏 |

22,500 = `max(20,000, 0.45 × 步长 50,000)`。「增长」从最近的水谷起算：会话的第一份实测读数、上一次 nudge、或上一次压缩之后的水位。所有锚点只下不上。

分层规则：

- 用消息 ref 指定范围（`m00150–m00220`）→ 产出 **T1 块**，范围内已有的 T1 块会被并进来；
- 用块 id 指定范围（`b3–b7`）→ 把这些块蒸馏成上一层（T1 → T2 → T3，最高 T3），范围内的原文也一并吸收。

## 安装

需要先装好网关插件（[magpie-switchman](https://github.com/mrzturn/magpie-switchman)），并让 ZCode 的模型请求经过 magpie。

```sh
zcode plugins marketplace add /path/to/magpie-switchman-zcode-plugin
zcode plugins install switchman@switchman
zcode plugins enable switchman@switchman     # 装完默认未启用时执行
```

> **ZCode 桌面端注意**：`zcode` npm CLI 的 `plugins enable` 写入 `~/.zcode/cli/setting.json`，而 ZCode 桌面端内置 CLI 读取 `~/.zcode/cli/config.json`。若桌面端新会话里看不到 Switchman 工具，请确认 `~/.zcode/cli/config.json` 的 `plugins.enabledPlugins` 中包含 `"switchman@switchman": true`。

插件清单已配置 `"alwaysLoad": true` 与只读 MCP annotations（`readOnlyHint: true`），因此在 ZCode 桌面端工具会随会话预加载（不会被延迟到 ToolSearch 导致网关识别不到 `compress`），且 build 模式下调用 `compress` 等工具不需要人工逐次审批。

插件能力只对**新会话**生效。装好后在新会话里确认工具已注册：

```sh
zcode plugins list | grep -A3 switchman@switchman     # 应看到 mcp: plugin:switchman:switchman
```

在 ZCode 4.2.0 / CLI 0.18.4 上开发与实测。ZCode 会把插件拷贝到它自己的缓存目录，所以装完后改源码需要重新安装（`zcode plugins update`，或先卸载再安装）。

插件没有任何依赖，只需要 `node`（18+）在 PATH 上——与其它 ZCode 插件一致。

## 它是怎么工作的

1. 每个请求经过网关时，网关给消息按顺序编号（`m00001`、`m00002`…），在发给模型的视图里给可见消息加上 `<acp tokens="2.1K" type="Bash">m00175</acp>` 标签。编号一经分配不再改变。
2. 上下文增长到触发线时，网关在请求末尾追加一段 nudge：说明当前用量、列出可压缩的范围、附上写摘要的规则。
3. 模型判断哪些范围确实用完了，调用 `compress`，自己把每个范围写成自包含的摘要。
4. 插件执行这次调用：把范围内的消息记为「已被 b3 覆盖」。
5. 下一个请求，网关把这些消息从视图里拿掉，原位换成一条摘要。客户端自己的会话记录不受影响。

**为什么能保持前缀缓存**：视图是「历史 + 状态」的确定性函数。历史只追加、状态只在压缩时变化，所以同一轮里视图的逐字节相同；只有压缩之后、从折叠点开始的那一段缓存会作废——这也是提示词里反复强调「一次调用折完、别折还在用的内容」的原因。

**安全边界**：

- 工具调用与它的结果、推理块与它后面的正文，永远一起折或一起留（内核里叫「原子」）。
- 结尾至少 3 条消息且累计 5,000 token 以内是保护区，用户最后一条消息、首条消息也从不折。
- 折叠必须明显更省：原文不足 5,000 字符的范围会被拒绝；摘要过短或过长也会被拒绝，并说明原因。
- 历史被客户端重写（它自己做了压缩、用户回退）时，旧的编号全部作废，会话状态从头建立。

## 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `compress` | `content`（字符串，必填） | 一个普通字符串，一段一个块，每段以 `m00150–m00220 可选主题` 开头，后接摘要。也可以用块 id：`b3–b7` |
| `decompress` | `blockId` 或 `startId` + `endId`；`expand` | 返回原文。默认只读；`expand: true` 才把块永久展开回对话。超过约 6K token 会截断并给出续读的 ref |
| `search_context` | `query`（必填）、`limit` | 在块的摘要与被折原文里按关键词找，返回块 id 与片段 |
| `acp_status` | 无 | 用量、增长、各层可压缩量、可压缩范围、受保护范围、块清单 |

`compress` 的返回是回执：`[Compressed m00003–m00041 → 1 block(s), ~12,345 tokens saved.]`；被拒绝时逐条给出原因。

## 配置

插件本身没有配置项。触发的阈值、保护条数等都在网关插件那一侧配置（`magpie plugin options … ` 的 `acp` 字段，见 [magpie-switchman 的配置表](https://github.com/mrzturn/magpie-switchman#配置)），网关把它们随会话元信息交给插件。

环境变量（一般不需要）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `SWITCHMAN_DATA_DIR` | `~/.config/magpie/switchman` | 共享数据目录；下面有 `kernel/` 与 `sessions/` |
| `SWITCHMAN_KERNEL_DIR` | `<数据目录>/kernel` | 网关发布内核的位置 |
| `SWITCHMAN_SESSIONS_DIR` | `<数据目录>/sessions` | 会话数据的位置 |
| `SWITCHMAN_DEBUG` | 关 | 打开后把诊断信息写到 stderr |

## 排查

工具返回「the compression kernel is not published yet」：网关插件没装、没启用，或这个会话的请求还没经过它。用 `magpie plugin list` 确认，然后在新会话里发一条消息。

工具返回「this conversation has no compression state yet」：插件拿到了会话 id，但网关没为它建立过状态——通常是上一条的原因，或者 ZCode 的请求没有走 magpie。

网关侧每个请求都有一行日志（`~/Library/Logs/magpie/app.log`）：

```
switchman zcode/anthropic [acp] ctx 155K/500K (31%, usage) · growth 25.1K/22.5K · T1 25.6K/50K · blocks 3 · nudge - · 812→640 msgs · 18ms
```

`growth` 是距上次锚点的增长、`T1` 是当前可压缩的原文量；`nudge T1` 表示这一轮追加了压缩提示。

## 隐私

插件不额外保存任何数据。它读的是网关写下的会话数据，其中 `messages.jsonl` 是**对话原文**（权限 0600），用来支持取回与检索；7 天没有活动的会话目录会被网关清理。不需要摘要功能时，在网关侧设 `summaries: false`，或直接停用本插件。

## 与 bili 的差别

- bili 跑在客户端侧，有跨请求状态、能自己注册工具、能在代理里直接改请求；本方案把「改请求」放在网关（所以不挑协议、客户端记录不被改写），把「注册与执行工具」放在 ZCode 插件。
- bili 的模型摘要（`compress`）与取回工具（`acp_retrieve`）在这里对应 `compress` 与只读的 `decompress`。
- 没有移植的部分：规则工具（`acp_rule`）、外部摘要器、提示词包切换、缓存对账面板。提示词文本（四段压缩规则、nudge 文案、工具描述）逐字取自 bili 的 acp-kernel（MIT + 署名条款，Copyright (c) 2026 ranxianglei）。

## 开发

```sh
npm test      # 9 个用例：会话绑定、内核未发布兜底、alwaysLoad 清单校验、与网关的真实联调
```

| 文件 | 职责 |
|---|---|
| `mcp/server.mjs` | MCP stdio 服务：JSON-RPC、串行分发、协议探测 |
| `lib/handle.mjs` | 工具执行：定位会话 → 打开会话 → 调内核 → 写回 |
| `lib/kernel.mjs` | 找到并加载网关发布的内核 |
| `lib/session.mjs` | 读会话数据、原子写回状态 |
| `lib/tools-fallback.mjs` | 内核还没发布时用的工具定义（名称与参数形状须与内核一致，有测试把关） |

---

## English

Switchman for ZCode registers `compress` / `decompress` / `search_context` / `acp_status` so the model can summarize its own spent context in tiers (T1 raw → T2 distilled → T3 condensed), with the same trigger thresholds as billion-context: a T1 nudge fires once growth since the last anchor reaches 22,500 tokens and at least 50,000 tokens are compressible; pressure bands at 75% / 95% of the window. The gateway plugin [magpie-switchman](https://github.com/mrzturn/magpie-switchman) owns per-session state, rewrites each request (refs, summaries, nudge) and publishes the kernel; this plugin binds each tool call to the same session through `_meta.session_id`, runs the same kernel and writes the new state back. Zero dependencies; needs `node` 18+ and a ZCode new session after install.
