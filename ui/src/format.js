// 数字与时间的展示格式（zh-CN 面板统一用这里，保证各处口径一致）
const nf = new Intl.NumberFormat("en-US");
const nfSigned = new Intl.NumberFormat("en-US", { signDisplay: "always" });

const pad = (n) => String(n).padStart(2, "0");
const dropZero = (s) => s.replace(/\.0$/, "");

/** 1,025 这样的千分位整数；非有限数显示为破折号 */
export function fmtInt(n) {
  return Number.isFinite(n) ? nf.format(Math.round(n)) : "—";
}

/** 带正负号的整数，用于增量 */
export function fmtSigned(n) {
  return Number.isFinite(n) ? nfSigned.format(Math.round(n)) : "—";
}

/** 紧凑写法：980 / 1.2K / 130K / 1.2M，给坐标轴和窄位置用 */
export function fmtK(n) {
  if (!Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e6) return dropZero((n / 1e6).toFixed(a >= 1e7 ? 0 : 1)) + "M";
  if (a >= 1e4) return dropZero((n / 1e3).toFixed(a >= 1e5 ? 0 : 1)) + "K";
  if (a >= 1e3) return dropZero((n / 1e3).toFixed(1)) + "K";
  return String(Math.round(n));
}

/** 比例（0.259 → 25.9%） */
export function fmtPct(x, digits = 1) {
  return Number.isFinite(x) ? (x * 100).toFixed(digits) + "%" : "—";
}

export function fmtTime(ms) {
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

export function fmtDate(ms) {
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return d.getMonth() + 1 + "月" + d.getDate() + "日 " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

/** 相对时间：刚刚 / 3 分钟前 / 2 小时前，超过一天给日期 */
export function fmtRel(ms, now) {
  if (!Number.isFinite(ms)) return "—";
  const diff = Math.max(0, now - ms);
  if (diff < 45e3) return "刚刚";
  if (diff < 90e3) return "1 分钟前";
  if (diff < 3600e3) return Math.round(diff / 60e3) + " 分钟前";
  if (diff < 90 * 60e3) return "1 小时前";
  if (diff < 24 * 3600e3) return Math.round(diff / 3600e3) + " 小时前";
  return fmtDate(ms);
}

/** 耗时：250 ms / 1.2 s / 1 分 05 秒 */
export function fmtDur(ms) {
  if (!Number.isFinite(ms)) return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60e3) return (ms / 1000).toFixed(1) + " s";
  return Math.floor(ms / 60e3) + " 分 " + pad(Math.round((ms % 60e3) / 1000)) + " 秒";
}

/** 会话 key 太长，只留前 8 位 */
export function shortKey(key) {
  if (!key) return "—";
  return key.length > 12 ? key.slice(0, 8) + "…" : key;
}

export function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}
