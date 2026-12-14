// 极简 DOM 构造：所有动态文本都走 textContent，会话内容不会被当成 HTML 解析
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  applyProps(el, props);
  appendAll(el, children);
  return el;
}

export function svg(tag, props, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  applyProps(el, props);
  appendAll(el, children);
  return el;
}

function applyProps(el, props) {
  if (!props) return;
  for (const key of Object.keys(props)) {
    const v = props[key];
    if (v == null || v === false) continue;
    if (key === "class") el.className = v;
    else if (key === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (key === "text") el.textContent = v;
    else if (key === "dataset" && typeof v === "object") Object.assign(el.dataset, v);
    else if (key.startsWith("on") && typeof v === "function") el.addEventListener(key.slice(2).toLowerCase(), v);
    else el.setAttribute(key, v === true ? "" : String(v));
  }
}

function appendAll(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** 用签名判断要不要重建：数据没变就原样保留，滚动位置和展开状态不会丢 */
let unserializableSeq = 0;

export function sigOf(value) {
  try {
    return JSON.stringify(value);
  } catch {
    // 循环引用等无法序列化的情况：每次给一个不同的签名，让调用方重建
    unserializableSeq++;
    return "@unserializable:" + unserializableSeq;
  }
}

// 类别色块的内联样式。内联 background 会盖掉样式表里的 background-image，
// 所以「已折叠结果」的斜纹也必须写在内联里。
export function catStyle(cat) {
  const style = { background: "var(--cat-" + cat + ")" };
  if (cat === "folded") {
    style.backgroundImage = "repeating-linear-gradient(135deg, var(--stripe) 0 2px, transparent 2px 5px)";
  }
  return style;
}
