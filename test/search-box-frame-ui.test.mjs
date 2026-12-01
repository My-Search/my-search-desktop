/**
 * 回归测试：搜索框四条边框必须**等厚**、且是整数设备像素。
 *
 * 用户反馈：同一套边框，Windows 11（150%）上四条边一样厚、很清楚；Windows 10
 * 自定义缩放（120%/130%）上偏细，尤其贴右下边的两条几乎看不出。
 *
 * 原因：Chromium 会把 CSS 边框宽度向下取整到设备像素（2px @1.25 只画 2 设备像素、
 * @1.5 画 3），再叠加非整数设备像素的窗口边缘时，右/下边还会被向内取整吃掉一列。
 * `src/lib/frame-border.ts` 把边框改成「≥2 的整数设备像素」，本测试在 125% / 150%
 * 两个干净（视口宽高都是整数设备像素）的缩放下逐边量像素厚度。
 *
 * 用法: npm run build && node test/search-box-frame-ui.test.mjs
 */
import { createServer } from "http";
import { readFile, rm } from "fs/promises";
import { spawn } from "child_process";
import { existsSync } from "fs";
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

const bin = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
].find((p) => existsSync(p));
if (!bin) {
  console.log("未找到浏览器，跳过");
  server.close();
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VIEW_W = 800; /* 130% 用 768：窗口物理 998 -> 布局 768.46 = 999 设备，与真实窗口一致 */
const VIEW_H = 48;

/** 量：上下左右四条边各自的连续边框像素数 */
function edgeThickness(png, borderRgb) {
  const px = (x, y) => {
    const i = (png.width * y + x) * 4;
    return [png.data[i], png.data[i + 1], png.data[i + 2]];
  };
  const near = (c) =>
    Math.abs(c[0] - borderRgb[0]) <= 6 &&
    Math.abs(c[1] - borderRgb[1]) <= 6 &&
    Math.abs(c[2] - borderRgb[2]) <= 6;
  const cx = Math.round(png.width / 2);
  const cy = Math.round(png.height / 2);
  const scan = (dx, dy, x0, y0) => {
    let n = 0;
    let x = x0;
    let y = y0;
    for (let i = 0; i < 12; i++) {
      if (!near(px(x, y))) break;
      n++;
      x += dx;
      y += dy;
    }
    return n;
  };
  return {
    top: scan(0, 1, cx, 0),
    bottom: scan(0, -1, cx, png.height - 1),
    left: scan(1, 0, 0, cy),
    right: scan(-1, 0, png.width - 1, cy),
  };
}

async function measureAt(scale, scheme = "light") {
  const userDir = path.join(root, "test", `_chrome-profile-frame-${scale}`);
  await rm(userDir, { recursive: true, force: true });
  const chrome = spawn(
    bin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      `--user-data-dir=${userDir}`,
      `--force-device-scale-factor=${scale}`,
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
  });
  const pending = new Map();
  let id = 0;
  const ws = new WebSocket(wsUrl);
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
  try {
    const { result: targets } = await S("Target.getTargets");
    const pageTarget = targets.targetInfos.find((t) => t.type === "page");
    const { result: attached } = await S("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    const sessionId = attached.sessionId;
    await S("Runtime.enable", {}, sessionId);
    await S("Page.enable", {}, sessionId);
    await S(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: scheme }] },
      sessionId
    );
    // 视口 = 窗口逻辑尺寸；125%/150% 下 ×缩放 都是整数设备像素，四条边可比
    await S(
      "Emulation.setDeviceMetricsOverride",
      {
        width: scale === 1.3 ? 768 : VIEW_W,
        height: VIEW_H,
        deviceScaleFactor: scale,
        mobile: false,
        screenWidth: scale === 1.3 ? 768 : VIEW_W,
        screenHeight: VIEW_H,
      },
      sessionId
    );
    await S("Page.navigate", { url: `${base}/index.html` }, sessionId);
    const evalJs = async (expr) => {
      const r = await S(
        "Runtime.evaluate",
        { expression: expr, returnByValue: true, awaitPromise: true },
        sessionId
      );
      if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      return r.result?.result?.value;
    };
    let ready = false;
    let dpr = 0;
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      dpr = await evalJs("window.devicePixelRatio");
      ready = await evalJs(
        `!!document.getElementById("my_search_box") && !document.getElementById("ms-skeleton")`
      );
      if (ready && Math.abs(dpr - scale) < 0.01) break;
    }
    if (!ready) throw new Error(`scale ${scale}: 页面未挂载`);
    if (Math.abs(dpr - scale) > 0.01) throw new Error(`scale ${scale}: dpr=${dpr} 未生效`);

    const info = await evalJs(`(() => {
      const box = document.getElementById("my_search_box");
      const cs = getComputedStyle(box);
      const r = box.getBoundingClientRect();
      return {
        border: cs.borderBottomWidth,
        color: cs.borderBottomColor,
        w: r.width,
        h: r.height,
        iw: window.innerWidth,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        ih: window.innerHeight,
      };
    })()`);
    const borderRgb = (/rgba?\(([^)]+)\)/.exec(info.color)?.[1] || "")
      .split(",")
      .map((v) => Number(v.trim()));
    const shot = await S(
      "Page.captureScreenshot",
      /* 用 clip = 布局尺寸截屏：真实窗口的合成面就是「物理宽高」，比 CDP 默认的
         视口取整结果更贴近生产（默认会少 1 像素，把贴缘边框误裁成 2）。 */
      { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: info.w, height: info.h, scale: 1 } },
      sessionId
    );
    if (!shot.result?.data) throw new Error("截图失败");
    const png = PNG.sync.read(Buffer.from(shot.result.data, "base64"));
    const t = edgeThickness(png, borderRgb);
    return { scale, dpr, info, png, t, borderRgb };
  } finally {
    ws.close();
    chrome.kill("SIGKILL");
    await rm(userDir, { recursive: true, force: true });
  }
}

let failed = 0;
for (const [scale, scheme] of [[1.25, "light"], [1.3, "light"], [1.5, "light"], [1.3, "dark"]]) {
  try {
    const { dpr, info, png, t, borderRgb } = await measureAt(scale, scheme);
    const borderPhys = parseFloat(info.border) * dpr;
    const expectDevice = Math.max(2, Math.ceil(2 * dpr - 1e-6));
    const label = `缩放 ${scale * 100}%${scheme === "dark" ? "（深色）" : ""}`;
    if (Math.abs(borderPhys - expectDevice) > 1e-3) {
      console.error(`❌ ${label}: 边框 ${info.border}×${dpr}=${borderPhys} 设备像素，期望 ${expectDevice}`);
      failed++;
      continue;
    }
    // 底色必须是外框色：非整数设备像素缩放下，窗口右/下缘会剩 < 1 像素的底色，
    // 与边框同色才不会显得那两条边细一截。
    const bodyRgb = (info.bodyBg.match(/\d+/g) || []).map(Number).slice(0, 3);
    if (bodyRgb.some((v, i) => Math.abs(v - borderRgb[i]) > 3)) {
      console.error(`❌ ${label}: body 底色 ${info.bodyBg} 与外框色 ${info.color} 不一致`);
      failed++;
      continue;
    }
    const edges = [t.top, t.bottom, t.left, t.right];
    if (Math.min(...edges) !== Math.max(...edges)) {
      console.error(`❌ ${label}: 四边不等厚 → 上 ${t.top} / 下 ${t.bottom} / 左 ${t.left} / 右 ${t.right}`);
      failed++;
      continue;
    }
    if (edges[0] < 2) {
      console.error(`❌ ${label}: 边框只有 ${edges[0]} 设备像素，过细`);
      failed++;
      continue;
    }
    console.log(
      `✓ ${label}：四边均 ${edges[0]} 设备像素（box ${info.w}x${info.h} CSS / 截图 ${png.width}x${png.height}）`
    );
  } catch (e) {
    console.error(`❌ 缩放 ${scale * 100}%${scheme === "dark" ? "（深色）" : ""}：${e.message}`);
    failed++;
  }
}

server.close();
if (failed) {
  console.error(`search-box-frame: ${failed} 项失败`);
  process.exit(1);
}
console.log("search-box-frame: all assertions passed");
