/**
 * 远控画质档位与帧率。
 *
 * 画质档位只决定分辨率和 JPEG 质量；帧率独立选择，默认 60fps。
 * 默认画质是“原画”（1.0.19 起）；高帧率档位是“目标帧率”：实际帧率仍受被控端
 * 显示器刷新率、编码能力、画面变化量和网络带宽限制。
 */
export const DEFAULT_CAPTURE_QUALITY = "original";
export const DEFAULT_CAPTURE_FPS = 60;
export const CAPTURE_FPS_OPTIONS = Object.freeze([30, 45, 60, 90, 120, 144]);

export const CAPTURE_PRESETS = Object.freeze({
  fluid: Object.freeze({ label: "流畅", maxW: 1280, quality: 70, hint: "1280 宽 · 最低带宽" }),
  hd: Object.freeze({ label: "高清", maxW: 1600, quality: 85, hint: "1600 宽 · 清晰与流畅平衡" }),
  original: Object.freeze({ label: "原画", maxW: 0, quality: 92, hint: "原生分辨率 · 最高清晰度；大屏可能掉帧" }),
});

export function normalizeCaptureQuality(value, fallback = DEFAULT_CAPTURE_QUALITY) {
  const key = String(value || "").trim().toLowerCase();
  return CAPTURE_PRESETS[key] ? key : fallback;
}

export function normalizeCaptureFps(value, fallback = DEFAULT_CAPTURE_FPS) {
  const n = Number(value);
  if (CAPTURE_FPS_OPTIONS.includes(n)) return n;
  const fb = Number(fallback);
  return CAPTURE_FPS_OPTIONS.includes(fb) ? fb : DEFAULT_CAPTURE_FPS;
}

export function captureParams(value, fps = DEFAULT_CAPTURE_FPS, fallback = DEFAULT_CAPTURE_QUALITY) {
  const preset = normalizeCaptureQuality(value, fallback);
  const p = CAPTURE_PRESETS[preset];
  return { preset, maxW: p.maxW, quality: p.quality, fps: normalizeCaptureFps(fps) };
}

export function publicQuality(value, fps = DEFAULT_CAPTURE_FPS) {
  const preset = normalizeCaptureQuality(value);
  const p = CAPTURE_PRESETS[preset];
  return {
    quality: preset,
    label: p.label,
    hint: p.hint,
    maxW: p.maxW,
    jpegQuality: p.quality,
    fps: normalizeCaptureFps(fps),
  };
}
