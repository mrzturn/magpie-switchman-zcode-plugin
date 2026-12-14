// 条目 / 摘要块的明细内容（总览与条目两个标签共用）
import { h } from "./dom.js";
import { fmtInt, fmtRel } from "./format.js";

const KIND_LABEL = {
  text: "消息",
  reasoning: "模型推理",
  "tool-call": "工具调用",
  "tool-result": "工具结果",
  opaque: "不透明内容",
};

/** detail = { where, kind, id, status: loading | ready | error, data, error } */
export function detailBody(detail, actions) {
  if (!detail || detail.status === "loading") {
    return h("div", { class: "state state-compact", role: "status", text: "正在载入明细…" });
  }
  if (detail.status === "error") {
    return h(
      "div",
      { class: "state state-compact", role: "alert" },
      h("p", { text: "明细没有载入：" + detail.error }),
      h("button", { class: "btn", text: "重试", onclick: () => actions.openDetail(detail.where, detail.kind, detail.id) }),
    );
  }
  return detail.kind === "block" ? blockBody(detail, actions) : messageBody(detail.data);
}

function messageBody(m) {
  if (!m) return h("div", { class: "state state-compact", role: "alert", text: "这条内容不在会话记录里。" });
  const roleLabel = m.role === "user" ? "用户消息" : m.role === "assistant" ? "助手回复" : m.role === "system" ? "系统消息" : m.role || "";
  const kind = m.contentType === "text" ? roleLabel : KIND_LABEL[m.contentType] || m.contentType || roleLabel;
  const head = h(
    "div",
    { class: "detail-head" },
    h("span", { class: "detail-title", text: (m.ref || "无编号") + " · " + kind + (m.toolName ? " · " + m.toolName : "") }),
    h("span", { class: "detail-meta", text: fmtInt(m.tokens) + " tok · " + fmtInt(m.chars) + " 字符" }),
  );
  let body = m.text || "";
  if (m.contentType === "tool-call" && m.input && typeof m.input === "object") {
    const pretty = JSON.stringify(m.input, null, 2);
    if (pretty && pretty !== "{}" && body.indexOf("\"") !== 0) body = pretty + "\n\n" + body;
  }
  if (!body) body = "（这条内容没有可显示的文本，比如图片或加密的推理段）";
  const pre = h("div", { class: "detail-body", text: body, tabindex: "0" });
  const parts = [head, pre];
  if (m.chars > 1800) {
    const more = h("button", {
      class: "link-btn",
      type: "button",
      text: "展开全部",
      onclick: (e) => {
        const full = pre.classList.toggle("full");
        e.currentTarget.textContent = full ? "限制高度" : "展开全部";
      },
    });
    parts.push(more);
  }
  if (m.truncated) parts.push(h("p", { class: "detail-note", text: "原文过长，这里只显示前 " + fmtInt(m.chars) + " 字符。" }));
  return h("div", { class: "detail-card" }, ...parts);
}

function blockBody(detail, actions) {
  const b = detail.data;
  if (!b) return h("div", { class: "state state-compact", role: "alert", text: "这个摘要块已经不在状态里。" });
  const facts = [
    (b.from || "?") + " – " + (b.to || "?"),
    b.messages ? b.messages.length + " 条消息" : "",
    "创建于 " + fmtRel(b.createdAt, Date.now()),
    b.deactivatedAt ? "停用于 " + fmtRel(b.deactivatedAt, Date.now()) : "",
    b.kids && b.kids.length ? "取代了 " + b.kids.join(", ") : "",
  ].filter(Boolean);
  const kids = [];
  if (b.summary) kids.push(h("div", { class: "detail-body", text: b.topic ? b.topic + "\n\n" + b.summary : b.summary, tabindex: "0" }));
  if (b.messages && b.messages.length) {
    kids.push(
      h("div", { class: "msg-list" },
        h("div", { class: "msg-list-title", text: "被折叠的消息（点击查看原文）" }),
        ...b.messages.map((mm) =>
          mm.missing
            ? h("div", { class: "msg-row is-missing" }, h("span", { class: "ref", text: mm.id || "?" }), h("span", { class: "kind", text: "不在会话记录里" }))
            : h(
                "button",
                { class: "msg-row", type: "button", onclick: () => actions.openDetail(detail.where, "message", mm.id) },
                h("span", { class: "ref", text: mm.ref || "—" }),
                h("span", { class: "kind", text: (mm.role === "user" ? "用户" : mm.role === "assistant" ? "助手" : mm.role || "") + (mm.contentType && mm.contentType !== "text" ? " · " + (KIND_LABEL[mm.contentType] || mm.contentType) : "") }),
                h("span", { class: "tool", text: mm.toolName || "" }),
              ),
          ),
        ),
      );
  }
  return h(
    "div",
    { class: "detail-card" },
    h(
      "div",
      { class: "detail-head" },
      h("span", { class: "detail-title", text: b.id + " · 摘要块 T" + b.tier + (b.active ? "" : " · 已停用") }),
      h("span", { class: "detail-meta", text: fmtInt(b.tok) + " tok，原文 " + fmtInt(b.was) + " tok" }),
    ),
    h("div", { class: "detail-facts", text: facts.join(" · ") }),
    ...kids,
  );
}

// 关闭按钮由外层容器统一放（明细卡片的右上角），这里不再重复
