/**
 * 回归测试：搜索框「下巴」——窗口比 `#my_search_box` 高时，下边框之下不得露出白底。
 *
 * 现象（用户反馈）：Windows 10 笔记本常见的 **120% 自定义缩放**下，原生侧把窗口
 * 高度吸附到缩放网格（k=5）会把 48 逻辑像素抬到 50；盒子只有 48（2+44+2），
 * 多出的 2 逻辑像素把 `html/body` 的白底露在下边框之下 —— 看起来像搜索框多了
 * 一条「下巴」。
 *
 * 现在的双保险（本测试锁定其中的视觉契约）：
 *   1. 高度只向上取整到**整数设备像素**，不再吸附 CSS 网格，窗口与内容差 < 1 设备像素
 *      （见 src/lib/window-snap.ts::snapHeightToPhysicalPixels）；
 *   2. `#my_search_box { min-height: 100% }`：任何余量都落在边框**之内**，下边框
 *      永远贴着窗口底边——哪怕窗口真的比内容高出几个像素（老版本、DPI 切换瞬间、
 *      系统直接拉伸），也不会露白。
 *
 * 测试手法：120% 缩放 + 故意让窗口比盒子高 2 CSS px（复现老行为的极端值），
 * 断言盒子铺满视口、截图最底一行是灰色边框（≈#cecece）而不是白底。
 *
 * 用法: npm run build && node test/search-box-chin-ui.test.mjs
 */
import { createServer } from "http";
import { readFile, rm } from "fs/promises";
import { spawn } from "child_process";
import { existsSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { PNG } from "pngjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
if (!existsSync(path.join(dist, "index.html"))) {
  console.error("请先 npm run build");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent(req.url.split("?")[0]);
    const file = path.join(dist, u === "/" ? "/index.html" : u);
    if (!file.startsWith(dist)) return res.writeHead(403).end("forbidden");
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const candidates = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];
const bin = candidates.find((p) => existsSync(p));
if (!bin) {
  console.log("未找到浏览器，跳过");
  server.close();
  process.cleanup();
}

const SCALE = 1.2; // 120% 自定义缩放：k=5 的网格正是「下巴」的源头
const VIEW_W = 785; // 与用户截图一致的窗口宽（CSS px）
const VIEW_H = 50; // 故意比盒子（48）高 2px：模拟老行为的极端情况
const userDir = path.join(root, "test", "_chrome-profile-search-chin");
await rm(userDir, { recursive: true, force: true });

let ws = null;
let chrome = null;
const cleanup = () => {
  try {
    ws?.close();
  } catch {}
  try {
    chrome?.kill("SIGKILL");
  } catch {}
  try {
    server.close();
  } catch {}
};
/** 立即失败退出（先清理再 exit，避免后续代码继续跑出误导性 OK） */
const fail = (msg) => {
  console.error(msg);
  cleanup();
  process.exit(1);
};

chrome = spawn(
  bin,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    `--user-data-dir=${userDir}`,
    `--force-device-scale-factor=${SCALE}`,
    `--window-size=${VIEW_W},${VIEW_H}`,
    "--remote-debugging-port=0",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] }
);

const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const t = setTimeout(() => reject(new Error("浏览器启动超时")), 20000);
  chrome.stderr.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) {
      clearTimeout(t);
      resolve(m[1]);
    }
  });
}).catch((e) => fail(e.message));
if (!wsUrl) await new Promise((r) => setTimeout(r, 200));

const pending = new Map();
let id = 0;
ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
const S = (method, params = {}, sessionId) =>
  new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params, sessionId }));
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { result: targets } = await S("Target.getTargets");
const pageTarget = targets.targetInfos.find((t) => t.type === "page");
const {
  result: { sessionId },
} = await S("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });
await S("Runtime.enable", {}, sessionId);
await S("Page.enable", {}, sessionId);
// 用 CDP 精确指定视口（--window-size 在无头模式下不保证等于页面视口）
await S(
  "Emulation.setDeviceMetricsOverride",
  {
    width: VIEW_W,
    height: VIEW_H,
    deviceScaleFactor: SCALE,
    mobile: false,
    screenWidth: VIEW_W,
    screenHeight: VIEW_H,
  },
  sessionId
);
// 固定浅色主题（用户截图里的默认外观，白底下巴最显眼；系统深色时也不会偏题）
await S(
  "Emulation.setEmulatedMedia",
  { features: [{ name: "prefers-color-scheme", value: "light" }] },
  sessionId
);
await S("Page.navigate", { url: `${base}/index.html` }, sessionId);

const evalJs = async (expr) => {
  const r = await S(
    "Runtime.evaluate",
    { expression: expr, returnByValue: true, awaitPromise: true },
    sessionId
  );
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};

// 等 Vue 挂载完成（骨架屏被移除即代表真实 UI 就位）
let ready = false;
for (let i = 0; i < 40; i++) {
  await sleep(100);
  ready = await evalJs(
    `!!document.getElementById("my_search_box") && !document.getElementById("ms-skeleton")`
  );
  if (ready) break;
}
if (!ready) fail("❌ 页面未在 4s 内挂载完成");

// 先截图留证（即便后面的断言失败，也能拿到当时画面；CHIN_SHOT 可指定保存路径）
const shot = await S(
  "Page.captureScreenshot",
  { format: "png", captureBeyondViewport: false },
  sessionId
);
if (!shot.result?.data) fail("❌ 截图失败");
const shotBuf = Buffer.from(shot.result.data, "base64");
const png = PNG.sync.read(shotBuf);
if (process.env.CHIN_SHOT) writeFileSync(process.env.CHIN_SHOT, shotBuf);

// ---------- 几何契约：盒子必须铺满视口（多出的 2px 落在边框之内） ----------
const geom = await evalJs(`(() => {
  const box = document.getElementById("my_search_box");
  const r = box.getBoundingClientRect();
  return {
    dpr: window.devicePixelRatio,
    innerH: window.innerHeight,
    innerW: window.innerWidth,
    top: r.top,
    height: r.height,
    bottom: r.bottom,
    borderBottom: getComputedStyle(box).borderBottomWidth,
    borderColor: getComputedStyle(box).borderBottomColor,
    bg: getComputedStyle(document.body).backgroundColor,
  };
})()`);
if (Math.abs(geom.dpr - SCALE) > 1e-6) fail(`❌ devicePixelRatio=${geom.dpr}，期望 ${SCALE}`);
if (Math.abs(geom.innerH - VIEW_H) > 1) fail(`❌ 视口高=${geom.innerH}，期望 ${VIEW_H}`);
if (Math.abs(geom.top) > 0.01) fail(`❌ 盒子未贴顶：top=${geom.top}`);
if (geom.height < geom.innerH - 0.5) {
  fail(`❌ 盒子没铺满窗口（会露出白底下巴）：盒子高 ${geom.height}，视口高 ${geom.innerH}`);
}
if (Math.abs(geom.height - geom.innerH) > 1) {
  fail(`❌ 盒子高 ${geom.height} 与视口高 ${geom.innerH} 不一致`);
}

// 边框必须是整数设备像素（120%/130% 下 Chromium 会把 2px 向下取整成 2 设备像素，
// 比 150% 的 3 设备像素细一截，看起来「边框不明显」；见 src/lib/frame-border.ts）
const borderPhys = parseFloat(geom.borderBottom) * geom.dpr;
if (Math.abs(borderPhys - Math.round(borderPhys)) > 1e-6) {
  fail(`❌ 边框不是整数设备像素：${geom.borderBottom} × ${geom.dpr} = ${borderPhys}`);
}
if (Math.round(borderPhys) < 2) {
  fail(`❌ 边框只有 ${borderPhys} 设备像素，过细`);
}

// ---------- 视觉契约：截图最底一行必须是边框色，不能是页面底色（白/深底） ----------
const physW = Math.round(geom.innerW * SCALE);
const physH = Math.round(geom.innerH * SCALE);
if (Math.abs(png.width - physW) > 2 || Math.abs(png.height - physH) > 2) {
  fail(`❌ 截图尺寸 ${png.width}x${png.height} 与期望 ${physW}x${physH} 不符`);
}

const px = (x, y) => {
  const i = (png.width * y + x) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
};
const parseRgb = (s) => {
  const m = /rgba?\(([^)]+)\)/.exec(String(s || ""));
  if (!m) return null;
  const parts = m[1].split(",").map((v) => Number(v.trim()));
  return [parts[0], parts[1], parts[2]];
};
const near = (c, t, tol) =>
  !!t && Math.abs(c[0] - t[0]) <= tol && Math.abs(c[1] - t[1]) <= tol && Math.abs(c[2] - t[2]) <= tol;

const borderColor = parseRgb(geom.borderColor);
const bodyBg = parseRgb(geom.bg);
if (!borderColor) fail(`❌ 取不到边框色：${geom.borderColor}`);

const x = Math.round(png.width * 0.45); // 中间偏左，避开文字与叶子 logo
const last = px(x, png.height - 1);
const first = px(x, 0);
// 底色必须与外框同色：非整数设备像素缩放时窗口右/下缘会剩 < 1 像素的底色，
// 与边框同色后这半像素读起来仍是边框（也算把「下巴」彻底藏掉）。
if (!near(bodyBg, borderColor, 8)) {
  fail(`❌ 页面底色 ${geom.bg} 与外框色 ${geom.borderColor} 不一致，贴缘半像素会露色`);
}
if (!near(last, borderColor, 40)) fail(`❌ 底部不是边框色：rgb=${last.join(",")}，边框 ${geom.borderColor}`);
// 顶部同样是边框色（确认上下对称，没有把边框画丢）
if (!near(first, borderColor, 40)) fail(`❌ 顶部不是边框色：rgb=${first.join(",")}`);

console.log(
  `search-box-chin: OK（${png.width}x${png.height}，缩放 ${SCALE * 100}%，` +
    `窗口 ${geom.innerW}x${geom.innerH} CSS / 盒子高 ${geom.height.toFixed(3)}，` +
    `底部行 rgb=${last.join(",")}）`
);
cleanup();
