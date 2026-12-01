/**
 * 搜索框边框「整设备像素」单元测试（纯 Node，无需浏览器）。
 *
 * 用户反馈：同一套边框在 Windows 11（150%）上四条边一样厚、很明显，
 * 在 Windows 10 自定义缩放（120%/130%）上却偏细、几乎看不出边框。
 *
 * 根因：Chromium 会把 CSS 边框宽度**向下取整到设备像素**（2px @1.3 → 2 设备像素、
 * @1.5 → 3 设备像素），120%/130% 就比 150% 细三分之一；再叠加窗口宽高不是整数
 * 设备像素时右/下边向内取整，还会出现「上左 2、下右 1」的不对称。
 *
 * 口径（src/lib/frame-border.ts）：device = max(2, ceil(2 × dpr))，css = device / dpr。
 * 这样 120%/130% 与 150% 一致都是 3 设备像素，100% 仍是原来的 2px。
 *
 * 用法: node test/frame-border.test.mjs
 */
import assert from "node:assert/strict";
import {
  frameBorderDevicePx,
  frameBorderCssPx,
} from "../src/lib/frame-border.ts";

// ---------- 设备像素厚度：整数，且不小于设计口径 2 ----------
const cases = [
  [1, 2],
  [1.1, 3],
  [1.2, 3],
  [1.25, 3],
  [1.3, 3],
  [1.5, 3],
  [1.75, 4],
  [2, 4],
  [2.5, 5],
  [3, 6],
];
for (const [dpr, expected] of cases) {
  const device = frameBorderDevicePx(dpr);
  assert.equal(device, expected, `dpr=${dpr} 应为 ${expected} 设备像素，实得 ${device}`);
  assert.ok(Number.isInteger(device), `dpr=${dpr} 设备像素 ${device} 不是整数`);
  assert.ok(device >= 2, `dpr=${dpr} 边框比 100% 缩放下（2 设备像素）还细`);
}

// ---------- 换算成 CSS 像素后，浏览器实际画出来的仍是整数设备像素 ----------
for (const dpr of [1, 1.05, 1.1, 1.15, 1.2, 1.25, 1.3, 1.4, 1.5, 1.75, 2, 2.25, 2.5]) {
  const css = frameBorderCssPx(dpr);
  // 浮点误差容忍：css × dpr 必须落在整数上（否则又会出现半像素边）
  const phys = css * dpr;
  assert.ok(
    Math.abs(phys - Math.round(phys)) < 1e-9,
    `dpr=${dpr}：${css}px × ${dpr} = ${phys} 设备像素不是整数`
  );
  // 视觉厚度不应比 2 CSS px 细（细就是用户反馈的「边框不明显」）；
  // 上界放宽到 2.9：低倍率（105%/110%）下设备像素颗粒度粗，只能取到 3 设备像素，
  // 换算回来会略厚一点，这是「宁可厚一点也不要细」的取舍。
  assert.ok(css >= 2 - 1e-9, `dpr=${dpr} 边框 CSS 厚度 ${css} 低于 2px 设计口径`);
  assert.ok(css <= 2.9 + 1e-9, `dpr=${dpr} 边框 CSS 厚度 ${css} 过厚`);
}

// ---------- 150% 与 120%/130% 观感一致：都是 3 设备像素 ----------
for (const dpr of [1.2, 1.25, 1.3, 1.5]) {
  assert.equal(frameBorderDevicePx(dpr), 3, `dpr=${dpr} 应与 150% 一样是 3 设备像素`);
}

// ---------- 非法输入退回 100% 口径 ----------
for (const bad of [Number.NaN, 0, -1, Infinity]) {
  assert.equal(frameBorderDevicePx(bad), 2, `非法 dpr=${bad} 应退回 2 设备像素`);
  assert.equal(frameBorderCssPx(bad), 2, `非法 dpr=${bad} 应退回 2px`);
}

console.log("frame-border: all assertions passed");
