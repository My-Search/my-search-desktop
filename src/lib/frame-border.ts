/**
 * 搜索框边框「按整设备像素」取整。
 *
 * 现象（用户反馈）：同一套 2px 边框，Windows 11（150%）上四条边一样厚、很清楚，
 * Windows 10 自定义缩放（120%/130% 等）上却明显偏细 —— 尤其是贴窗口右边和下边的
 * 那两条，几乎只剩 1 个设备像素。
 *
 * 根因：Chromium 光栅化边框时**逐边取整到设备像素**，且会把 CSS 边框宽度也向下
 * 取整到设备像素（2px @1.3 → 1.53846px = 2 设备像素、2px @1.2 → 1.66667px = 2 设备
 * 像素），而 150% 恰好是 3；再叠加窗口宽高不是整数设备像素时右/下边向内取整，
 * 就变成「上左 2 设备像素、下右 1 设备像素」的明显不对称（本仓库
 * `window-snap.ts` 顶部注释记录过同一机制对右边框的影响）。
 *
 * 解法：不要写死 `2px`，而是取「≥2 的整数设备像素」换算回 CSS 像素：
 *   device = max(2, ceil(2 × dpr))   → 1.0:2、1.1:3、1.2:3、1.25:3、1.3:3、1.5:3、1.75:4、2:4
 *   css    = device / dpr            → 浏览器按整设备像素绘制，四边等厚、不出现半像素
 * 这样 120%/130% 的观感与 150% 一致（都是 3 设备像素），100% 仍是原来的 2px。
 *
 * 盒子外层高度保持 48（`#searchBox` 高度改为 `calc(48px - 2 * --frame-border)`），
 * 所以边框变厚不会把内容顶出窗口（否则下边框又会被窗口底边裁掉一截）。
 */

/** 设计口径：100% 缩放下的 2px 灰边框 */
const BASE_FRAME_CSS_PX = 2;

/** 边框应占的设备像素数（整像素，且不小于设计口径） */
export function frameBorderDevicePx(dpr: number): number {
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const device = Math.ceil(BASE_FRAME_CSS_PX * d - 1e-6);
  return Math.max(BASE_FRAME_CSS_PX, device);
}

/** 换算回 CSS 像素（device / dpr）；浏览器会据此画出整设备像素的边框 */
export function frameBorderCssPx(dpr: number): number {
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return frameBorderDevicePx(d) / d;
}

/** 把边框厚度写进 `--frame-border`（骨架屏与 `#my_search_box` 共用） */
export function syncFrameBorder(): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const dpr = window.devicePixelRatio || 1;
  document.documentElement.style.setProperty("--frame-border", `${frameBorderCssPx(dpr)}px`);
}

/**
 * 启动时同步一次，并在缩放/DPI 变化（窗口拖到另一块不同缩放的屏幕）时重新同步。
 * 只在主窗口入口调用一次即可；重复调用无副作用。
 */
export function watchFrameBorder(): void {
  syncFrameBorder();
  if (typeof window === "undefined") return;
  const arm = () => {
    try {
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener("change", onDpiChange, { once: true });
    } catch {
      // 个别 WebView 不支持 matchMedia resolution：退回 resize 兜底即可
    }
  };
  const onDpiChange = () => {
    syncFrameBorder();
    arm();
  };
  arm();
  window.addEventListener("resize", syncFrameBorder);
}
