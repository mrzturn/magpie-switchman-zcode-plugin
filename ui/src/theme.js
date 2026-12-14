// 宿主主题接入：颜色、字体、明暗都跟随 ZCode，取不到时用 CSS 里的回退值
import { applyDocumentTheme, applyHostFonts, applyHostStyleVariables, getDocumentTheme } from "@modelcontextprotocol/ext-apps";

export function applyHostContext(ctx = {}) {
  try {
    const styles = ctx.styles || {};
    if (styles.variables && Object.keys(styles.variables).length) applyHostStyleVariables(styles.variables);
    const fonts = styles.css && styles.css.fonts;
    if (fonts) applyHostFonts(fonts);
  } catch {
    // 宿主样式应用失败不影响数据展示
  }
  applyDocumentTheme(ctx.theme || getDocumentTheme());
}

export function themeOf(ctx = {}) {
  return ctx.theme || getDocumentTheme();
}

/** 读取当前生效的 CSS 变量值（画 canvas 时需要真实颜色，不能写 var()） */
export function cssVar(name, root = document.documentElement) {
  return getComputedStyle(root).getPropertyValue(name).trim();
}
