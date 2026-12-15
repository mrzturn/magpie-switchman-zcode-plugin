# Switchman for ZCode（magpie-switchman-zcode-plugin）

一个 ZCode 插件，给模型注册四个上下文管理工具，配合 magpie 网关插件 [magpie-switchman](https://github.com/mrzturn/magpie-switchman) 一起工作：**模型自己写摘要，把已经用不到的旧对话分层压缩**。折叠策略取自 [bili](https://github.com/ranxianglei/billion-context)（billion-context）的 acp-kernel。

- `compress` — 把一段已经用完的对话换成你写的摘要
- `decompress` — 取回被折叠的原文（只读，不改动对话）
- `search_context` — 在压缩块的摘要和被折原文里按关键词找
- `acp_status` — 上下文用量与当前可压缩的范围
- **上下文 DNA 面板** — 侧栏里的图表：当前上下文由什么组成、每一步的用量、什么时候折叠、折叠块里是什么

## 两个项目各管什么

摘要要模型来写，所以这件事必须拆成两半——网关不知道模型在想什么，模型看不到完整的历史。

```
ZCode ──请求──▶ magpie 网关（magpie-switchman）
                 │  每个请求：分配消息 ref → 把已折进块里的旧历史换成摘要 → 到时机在末尾追加 nudge
                 │  落盘：状态 / 消息库 / 实测 token 数 / 每步明细   ◀── 共享目录 ──▶
                 ▼                                             ~/.config/magpie/switchman/
              上游模型
                 │  看见 <acp>m00042</acp> 标签、摘要块、nudge
                 ▼  发起 compress 调用
ZCode ──▶ 本插件的 MCP 服务
            用 _meta.session_id 找到同一个会话 → 加载网关发布的同一份内核 → 执行 → 写回状态
ZCode ──▶ 本插件的侧栏面板（MCP App）
            读共享目录里的每步明细与逐条估算 → 画出上下文 DNA
```

| | magpie-switchman（网关插件） | magpie-switchman-zcode-plugin（本插件） |
|---|---|---|
| 角色 | 状态与消息库的拥有者、每请求的视图改写 | 工具注册与执行、上下文 DNA 面板 |
| 摘要内核 | 源码在这里，并发布到共享目录 | 从共享目录加载，同一份代码 |
| 每步明细 | 每个请求写一行 `turns.jsonl`（逐类估算、块清单、折叠、事件），响应回来后补上实报 token | 读出来画时间线与事件 |
| 什么时候运行 | 每个请求、每个响应 | 模型调用工具时；面板打开时 |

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

插件运行时没有任何依赖，只需要 `node`（18+）在 PATH 上——与其它 ZCode 插件一致。面板页面 `ui/panel.html` 是已经构建好的单文件，装完即用；只有改面板源码时才需要开发依赖（见「开发」）。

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

## 上下文 DNA 面板

新会话里，侧栏的「上下文 DNA」图标（分层图标）点开就是面板。它回答三个问题：**现在的上下文由什么组成、每一步用了多少、什么时候折叠了什么**。

| 标签 | 内容 |
|---|---|
| **总览** | 当前上下文的总量与占上限的比例；按上限缩放的组成条（系统提示、工具声明、摘要块、用户消息、助手回复、模型推理、工具调用、工具结果、已折叠结果…），标出提示线与紧急线；**阅读顺序条带**——模型这次看到的内容从左到右铺开，每一段的宽度与 token 数成正比，点一段读到原文；内核此刻的判断（可压缩原文、待蒸馏、自上次提示以来的增长）；折叠块谱系（范围、消息数、原文 → 摘要的 token 数与压缩比，点开读摘要全文和被折叠的消息） |
| **时间线** | 每个完成的请求一根堆叠柱，颜色与总览一致；折线是上游实报的提示大小，压缩处能看到回落；柱顶的点是内核提示压缩的时刻，三角是生成摘要块的时刻。点一根柱看这一步的完整拆分 |
| **条目** | 视图里的每一条：ref、类别、工具名、token 数；可按类别筛选、搜索、展开原文 |
| **事件** | 生成摘要块、蒸馏、展开、内核提示、工具结果折叠，最新的在最前 |

**数字的口径**：

- 总量优先用**上游实报**（响应里的 usage）。类别拆分是内核按字符密度逐条**估算**的——上游只报总数，不报拆分。面板取最近 5 步「实报 ÷ 估算」的中位数做**校准系数**，让拆分的合计对得上实报；主数字与副行里都会写明当前是实报还是校准过的估算。
- 实报对应的是**那一步请求**的提示大小；当前视图比它多出最后一步的回复，这一部分只能估算。图片、文档这类不透明块按字符量不出 token，实报会更高，面板会注明。
- 面板每 1.5 秒看一眼会话目录，有变化才重算。

数据来自网关写的每步明细（`<会话目录>/turns.jsonl`）。升级之前的老会话没有明细，时间线上只能显示每步的总量。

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

面板：

- 侧栏里没有「上下文 DNA」图标：插件要更新到 0.2.0 以上，并且开一个**新会话**（侧栏面板的声明只对新会话生效）。
- 显示「这个会话还没有经过网关」或「压缩内核还没发布」：原因同上面两条工具报错，在会话里发一条消息再点「重试」。
- 时间线上老会话只有总量、没有拆分：每步明细是 0.2.0 起网关才写的，新请求一来就有了。
- 模型连续调用 `compress` 失败、返回「That is a retired compress call…」：它照抄了历史调用里的占位文本。新网关已把完成的 `compress` 轮（写摘要的思考 + 调用 + 结果）整个移出请求，摘要块之间不再夹长思考，模型也就没有旧调用可抄；老会话里残留的占位文本会随下一次折叠退出视图，范围写法照强制指令里列出的区间即可。
- 时间线上折叠那一步的思考段仍然很长：老会话的历史步是按当时的请求记录的，改动只对新来的请求生效。折叠轮的思考等级由网关的 `acp.compressThinking` 控制：默认 `"min"`（降到当前模型支持的最低档），`"off"`（该轮关闭思考）、`"keep"`（不动客户端的思考档位）。会话里出过一次异常（降档后上游 400、调用被写成回复正文、降档那一轮没有发出工具调用）后，该会话自动退回 `keep`，日志里记 `[thinking: fused(...)]`。
- 回复里出现一大坨没有格式的文字，开头是 `…__compress({"content": …})`：模型没有发出工具调用，而是把整条 `compress` 调用写成了回复正文，这一轮的压缩没有发生（折叠轮思考降到低档后更容易出现）。新网关在下一次请求时会认出这种正文：摘要按同样的校验补执行，这段正文从发给模型的请求里摘掉，并且该会话不再降折叠轮的思考等级。界面上已经显示出来的那一段文字改不了，直接发下一条消息即可。

## 隐私

插件不额外保存任何数据。它读的是网关写下的会话数据，其中 `messages.jsonl` 是**对话原文**（权限 0600），用来支持取回与检索；`turns.jsonl` 是每步的 token 拆分与事件（不含正文）；7 天没有活动的会话目录会被网关清理。面板里的原文只在展开某一条时读取，不离开本机。不需要摘要功能时，在网关侧设 `summaries: false`，或直接停用本插件。

## 与 bili 的差别

- bili 跑在客户端侧，有跨请求状态、能自己注册工具、能在代理里直接改请求；本方案把「改请求」放在网关（所以不挑协议、客户端记录不被改写），把「注册与执行工具」放在 ZCode 插件。
- bili 的模型摘要（`compress`）与取回工具（`acp_retrieve`）在这里对应 `compress` 与只读的 `decompress`。
- 没有移植的部分：规则工具（`acp_rule`）、外部摘要器、提示词包切换、缓存对账面板。提示词文本（四段压缩规则、nudge 文案、工具描述）逐字取自 bili 的 acp-kernel（MIT + 署名条款，Copyright (c) 2026 ranxianglei）。

## 开发

```sh
npm test          # 47 个用例：会话绑定、协议、面板数据层、与网关的真实联调、面板纯逻辑、清单一致性
npm run build     # 改了 ui/ 之后重新打包 ui/panel.html（单文件，内联 ext-apps）
npm run preview   # 用真实会话数据生成一个可以单独打开的预览页：npm run preview -- <会话 key> <输出路径>
```

开发依赖只有 `esbuild` 与官方的 `@modelcontextprotocol/ext-apps`（版本钉在 lockfile 里）；运行时零依赖。

| 文件 | 职责 |
|---|---|
| `mcp/server.mjs` | MCP stdio 服务：JSON-RPC、串行分发、协议探测、面板资源与订阅通知 |
| `lib/handle.mjs` | 工具执行：定位会话 → 打开会话 → 调内核 → 写回 |
| `lib/kernel.mjs` | 找到并加载网关发布的内核 |
| `lib/session.mjs` | 读会话数据、原子写回状态 |
| `lib/turns.mjs` | 读每步明细 `turns.jsonl`，整理成时间线与事件 |
| `lib/sessions.mjs` | 列出共享目录里的会话（最近活跃在前） |
| `lib/snapshot.mjs` | 把会话数据投影成面板用的快照：组成、阅读顺序、块谱系、水位校准 |
| `lib/panel.mjs` | 面板的后端：会话绑定、资源路由、按文件指纹缓存快照 |
| `lib/tools-fallback.mjs` | 内核还没发布时用的工具定义（名称与参数形状须与内核一致，有测试把关） |
| `ui/src/` | 面板源码：`main.js` 入口与状态，`overview.js` / `timelineview.js` / `listviews.js` 三个标签，`strip.js` / `timeline.js` 两张 canvas 图，其余是不碰 DOM 的纯逻辑（有单测） |
| `scripts/build.mjs` | 用 esbuild 把 `ui/src` 打包并内联进 `ui/panel.html` |
| `scripts/preview.mjs` | 生成带真实数据的预览页（面板检测到 `window.__SWITCHMAN_PREVIEW__` 就不连宿主） |

ZCode 会把插件拷贝到缓存目录（`~/.zcode/cli/plugins/cache/<市场>/<插件>/<版本>/`），未提交的改动 `zcode plugins update` 拿不到；本地调试可以直接把工作树同步进这个目录，然后开新会话。

---

## English

Switchman for ZCode registers `compress` / `decompress` / `search_context` / `acp_status` so the model can summarize its own spent context in tiers (T1 raw → T2 distilled → T3 condensed), with the same trigger thresholds as billion-context: a T1 nudge fires once growth since the last anchor reaches 22,500 tokens and at least 50,000 tokens are compressible; pressure bands at 75% / 95% of the window. The gateway plugin [magpie-switchman](https://github.com/mrzturn/magpie-switchman) owns per-session state, rewrites each request (refs, summaries, nudge) and publishes the kernel; this plugin binds each tool call to the same session through `_meta.session_id`, runs the same kernel and writes the new state back. Since 0.2.0 it also ships a sidebar panel ("Context DNA", an MCP App): current composition, a reading-order strip of what the model sees, a per-request stacked timeline with provider-reported token counts, fold blocks with their summaries, and an event log — built from the per-step journal the gateway writes and the same kernel's per-item token census. Runtime has zero dependencies; needs `node` 18+ and a ZCode new session after install.
