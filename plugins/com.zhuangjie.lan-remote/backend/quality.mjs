/**
 * 远控画质档位。maxW=0 表示不缩放，直接使用显示器原生分辨率。
 * 画质、帧率和带宽互相制约：原画最清晰，但大屏/高 DPI 下编码与网络压力最高。
 */
export const DEFAULT_CAPTURE_QUALITY = "hd";

export const CAPTURE_PRESETS = Object.freeze({
  fluid: Object.freeze({ label: "流畅", maxW: 1280, quality: 70, fps: 45, hint: "1280 宽 · 最低带宽" }),
  hd: Object.freeze({ label: "高清", maxW: 1600, quality: 85, fps: 45, hint: "1600 宽 · 清晰与流畅平衡" }),
  original: Object.freeze({ label: "原画", maxW: 0, quality: 92, fps: 45, hint: "原生分辨率 · 最高清晰度；大屏可能掉帧" }),
});

export function normalizeCaptureQuality(value, fallback = DEFAULT_CAPTURE_QUALITY) {
  const key = String(value || "").trim().toLowerCase();
  return CAPTURE_PRESETS[key] ? key : fallback;
}

export function captureParams(value, fallback = DEFAULT_CAPTURE_QUALITY) {
  const preset = normalizeCaptureQuality(value, fallback);
  const p = CAPTURE_PRESETS[preset];
  return { preset, maxW: p.maxW, quality: p.quality, fps: p.fps };
}

export function publicQuality(value) {
  const preset = normalizeCaptureQuality(value);
  const p = CAPTURE_PRESETS[preset];
  return { quality: preset, label: p.label, hint: p.hint, maxW: p.maxW, jpegQuality: p.quality, fps: p.fps };
}
