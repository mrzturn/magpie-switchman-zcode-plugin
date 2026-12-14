// 单线图标：24×24 视图框、1.7px 描边、跟随文字颜色。图标一律用 SVG，不用 emoji。
import { svg } from "./dom.js";

const PATHS = {
  chevron: ["M6 9l6 6 6-6"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16 16l4.5 4.5"],
  refresh: ["M20 11a8 8 0 0 0-14.9-3", "M4 13a8 8 0 0 0 14.9 3", "M4 4v5h5", "M20 20v-5h-5"],
  overview: ["M4 4h7v7H4z", "M13 4h7v4h-7z", "M13 11h7v9h-7z", "M4 14h7v6H4z"],
  timeline: ["M5 20V10", "M10 20V4", "M15 20v-7", "M20 20V7"],
  list: ["M8 6h12", "M8 12h12", "M8 18h12", "M4 6h.01", "M4 12h.01", "M4 18h.01"],
  bolt: ["M13 2L4 14h7l-1 8 9-12h-7l1-8z"],
  layers: ["M12 3l9 5-9 5-9-5 9-5z", "M3 13l9 5 9-5"],
  warning: ["M12 3l10 18H2L12 3z", "M12 10v4", "M12 18h.01"],
  info: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 8h.01", "M11 12h1v5h1"],
  "arrow-up": ["M12 19V5", "M6 11l6-6 6 6"],
  "arrow-down": ["M12 5v14", "M6 13l6 6 6-6"],
  check: ["M5 12l5 5L20 7"],
};

export function icon(name, size = 16) {
  const paths = PATHS[name] || PATHS.info;
  return svg(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.7",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
      focusable: "false",
    },
    paths.map((d) => svg("path", { d })),
  );
}
