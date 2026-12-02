/**
 * 真实后台 + 浏览器加载 session.html：
 * 验证 MJPEG、跨端口 POST 输入、CORS/OPTIONS，以及会话窗口的取流逻辑。
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../backend/config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataA = path.join(root, "test/.tmp-live-a");
const dataB = path.join(root, "test/.tmp-live-b");
const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
for (const d of [dataA, dataB]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
const a = defaultConfig(); a.deviceName = "实时被控端"; a.listenPort = 47931; a.udpPort = 47930;
const b = defaultConfig(); b.deviceName = "实时查看器"; b.listenPort = 48931; b.udpPort = 48930;
writeFileSync(path.join(dataA, "config.json"), JSON.stringify(a, null, 2));
writeFileSync(path.join(dataB, "config.json"), JSON.stringify(b, null, 2));

function startBackend(data, label) {
  const child = spawn(process.execPath, [path.join(root, "backend/index.mjs")], {
    cwd: path.join(root, "backend"),
    env: { ...process.env, MS_PLUGIN_DATA_DIR: data },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => { const s = d.toString().trim(); if (s && !s.includes("helper:")) process.stderr.write(`[${label}] ${s}\n`); });
  let buf = ""; const pending = new Map(); let id = 1;
  child.stdout.on("data", (d) => {
    buf += d.toString();
    while (buf.includes("\n")) {
      const line = buf.slice(0, buf.indexOf("\n")); buf = buf.slice(buf.indexOf("\n") + 1);
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } } catch { /* ignore */ }
    }
  });
  function call(method, params, timeout = 15000) {
    const n = id++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(n); reject(new Error("timeout " + method)); }, timeout);
      pending.set(n, (m) => { clearTimeout(t); resolve(m); });
    });
  }
  return { child, call };
}

const A = startBackend(dataA, "A");
const B = startBackend(dataB, "B");
await A.call("init", {});
await B.call("init", {});
const stA = await A.call("status");
const ctl = stA.result.control;
const conn = await B.call("remote.connect", {
  host: "127.0.0.1", port: stA.result.service.listenPort,
  code: ctl.code, authMode: "temp", password: ctl.tempPassword,
});
if (!conn.result.ok) throw new Error("连接失败: " + JSON.stringify(conn.result));
const sessionInfo = conn.result.session;
console.log("session", sessionInfo.streamUrl, sessionInfo.inputUrl);
console.log("default fps", sessionInfo.quality && sessionInfo.quality.fps);
if (!sessionInfo.quality || Number(sessionInfo.quality.fps) !== 60) throw new Error("默认帧率不是 60");
if (sessionInfo.cursorOverlay !== true) throw new Error("查看器没有启用独立光标层");
console.log("cursor overlay", sessionInfo.cursorOverlay);
if (!sessionInfo.display || !sessionInfo.display.id) throw new Error("会话缺少当前显示器");
if (!Array.isArray(sessionInfo.displays) || !sessionInfo.displays.length) throw new Error("会话缺少显示器列表");
console.log("displays", sessionInfo.display.id, sessionInfo.displays.length);
const sameDisplay = await B.call("remote.setDisplay", { display: sessionInfo.display.id });
console.log("setDisplay same", sameDisplay.result);
if (!sameDisplay.result || !sameDisplay.result.ok) throw new Error("切换到当前显示器失败");
const badDisplay = await B.call("remote.setDisplay", { display: "display-does-not-exist" });
console.log("setDisplay bad", badDisplay.result);
if (!badDisplay.result || badDisplay.result.ok || badDisplay.result.code !== "E_NO_DISPLAY") {
  throw new Error("不存在的显示器没有被拒绝");
}

await new Promise((r) => setTimeout(r, 1200));
let frame = null;
for (let i = 0; i < 12; i += 1) {
  frame = await B.call("remote.frame", { seq: -1 });
  if (frame.result && frame.result.ok && frame.result.jpeg) break;
  await new Promise((r) => setTimeout(r, 400));
}
console.log("remote.frame", frame.result && frame.result.ok, frame.result && frame.result.seq, frame.result && frame.result.jpeg ? frame.result.jpeg.length : 0);
if (!frame.result || !frame.result.ok || !frame.result.jpeg) throw new Error("remote.frame 兼容通道失败");
const rpcInput = await B.call("remote.input", { data: { t: "mouse", action: "move", nx: 0.5, ny: 0.5 } });
console.log("remote.input", rpcInput.result);
if (!rpcInput.result || !rpcInput.result.ok) throw new Error("remote.input 兼容通道失败");

const fps30 = await B.call("remote.setQuality", { quality: "hd", fps: 30 });
console.log("fps30", fps30.result || fps30);
if (!fps30.result || !fps30.result.ok || Number(fps30.result.quality.fps) !== 30) throw new Error("30fps 切换失败");
const fps60 = await B.call("remote.setQuality", { quality: "hd", fps: 60 });
console.log("fps60", fps60.result || fps60);
if (!fps60.result || !fps60.result.ok || Number(fps60.result.quality.fps) !== 60) throw new Error("60fps 切换失败");
const fps120 = await B.call("remote.setQuality", { quality: "hd", fps: 120 });
console.log("fps120", fps120.result || fps120);
if (!fps120.result || !fps120.result.ok || Number(fps120.result.quality.fps) !== 120) throw new Error("120fps 切换失败");
const fpsBack = await B.call("remote.setQuality", { quality: "hd", fps: 60 });
console.log("fps back", fpsBack.result || fpsBack);
if (!fpsBack.result || !fpsBack.result.ok || Number(fpsBack.result.quality.fps) !== 60) throw new Error("切回 60fps 失败");

const kbStart = await B.call("remote.keyboardCaptureStart", {});
console.log("keyboardCaptureStart", kbStart.result || kbStart);
if (!kbStart.result || !kbStart.result.ok) throw new Error("键盘接管启动失败");
const stKb = await B.call("status");
console.log("keyboardCapture status", stKb.result && stKb.result.keyboardCapture);
if (!stKb.result || !stKb.result.keyboardCapture) throw new Error("键盘接管状态未置位");
const kbStop = await B.call("remote.keyboardCaptureStop", {});
console.log("keyboardCaptureStop", kbStop.result || kbStop);
const stKb2 = await B.call("status");
if (!stKb2.result || stKb2.result.keyboardCapture) throw new Error("键盘接管状态未复位");

const sessionHtml = await readFile(path.join(root, "ui/session.html"), "utf8");
const sessionCss = await readFile(path.join(root, "ui/session.css"), "utf8");
const sessionJs = await readFile(path.join(root, "ui/session.js"), "utf8");
const fallbackInfo = Object.assign({}, sessionInfo, { streamUrl: "http://127.0.0.1:1/stream?token=x" });

function makeHarness(info, frameResult) {
  return `
window.__info = ${JSON.stringify(info)};
window.__frame = ${JSON.stringify(frameResult || null)};
window.__ready = false;
var ms = {
  backend: {
    call: function (method, params) {
      if (method === "remote.sessionInfo") return Promise.resolve(Object.assign({ ok: true }, window.__info));
      if (method === "remote.frame") return Promise.resolve(window.__frame || { ok: false, code: "E_NO_FRAME" });
      if (method === "remote.input") return Promise.resolve({ ok: true });
      return Promise.resolve({ ok: true });
    },
    onNotification: function () { return function () {}; }
  }
};
(async function(){
  var code = await (await fetch("/ui/session.js")).text();
  var run = new Function("ms", "env", "plugin", "host", "keyword", "inputValue", "onSubKeyword", "md2html", "openExternal", code);
  run(ms, {}, { id: "com.zhuangjie.lan-remote" }, document.getElementById("plugin-window-root"), "", "", function(){}, function(x){return x;}, function(){});
  window.__ready = true;
})();
`;
}

function makeHtml(info, frameResult) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${sessionCss}</style></head>
<body style="margin:0;background:#05070c"><div id="plugin-window-root">${sessionHtml}</div>
<script>${makeHarness(info, frameResult)}</script></body></html>`;
}
const html = makeHtml(sessionInfo, frame.result);
// 兼容通道夹具用一张完整 1280×720 帧，避免静态桌面下恰好取到局部补丁，
// 让测试依赖后台时序。MJPEG 与 remote.frame 的输出已在上面单独校验。
const fixtureJpeg = (await readFile(path.join(root, "test/helper-frame.jpg"))).toString("base64");
const fallbackHtml = makeHtml(fallbackInfo, {
  ok: true,
  seq: 1,
  x: 0,
  y: 0,
  width: 1280,
  height: 720,
  jpeg: fixtureJpeg,
});

const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); return; }
    if (u === "/fallback") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(fallbackHtml); return; }
    if (u === "/ui/session.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); res.end(sessionJs); return; }
    res.writeHead(404).end("not found");
  } catch { res.writeHead(500).end("error"); }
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
if (!bin) { console.log("未找到浏览器"); process.exit(0); }

const userDir = path.join(root, "test", "_chrome-profile-lan-remote-live");
const chrome = spawn(bin, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=0", `--user-data-dir=${userDir}`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = ""; const timer = setTimeout(() => reject(new Error("浏览器启动超时")), 20000);
  chrome.stderr.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0; const pending = new Map(); const errors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
};
function S(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}
const targets = await S("Target.getTargets");
const page = targets.result.targetInfos.find((t) => t.type === "page");
const { result: { sessionId } } = await S("Target.attachToTarget", { targetId: page.targetId, flatten: true });
await S("Runtime.enable", {}, sessionId);
await S("Page.enable", {}, sessionId);
await S("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
async function ev(expression, awaitPromise = true) {
  const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed");
  return r.result.result.value;
}
async function waitFor(expr, timeout = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await ev(expr)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("等待超时: " + expr);
}
await S("Page.navigate", { url: base + "/" }, sessionId);
await waitFor("window.__ready === true");
await waitFor("document.getElementById('s-overlay').hidden === true", 8000);
const natural = await ev("document.getElementById('s-stream').width");
console.log("frameWidth", natural);
if (!natural) throw new Error("MJPEG 未渲染");
console.log("single display hidden", await ev("document.getElementById('s-display-wrap').hidden"));
if (!(await ev("document.getElementById('s-display-wrap').hidden"))) throw new Error("单屏时仍显示屏幕选择器");
const input = await ev(`(async function(){
  var r = await fetch(window.__info.inputUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: "mouse", action: "move", nx: 0.4, ny: 0.4 }) });
  return { status: r.status, body: await r.text() };
})()`);
console.log("cross-origin input", input);
if (!input || input.status !== 200) throw new Error("跨端口输入失败");

console.log("fallback: 模拟 MJPEG 不可达，开第二个窗口等待兼容画面通道");
const created = await S("Target.createTarget", { url: "about:blank" });
const fallbackTarget = created.result.targetId;
const attached = await S("Target.attachToTarget", { targetId: fallbackTarget, flatten: true });
const fallbackSession = attached.result.sessionId;
await S("Runtime.enable", {}, fallbackSession);
await S("Page.enable", {}, fallbackSession);
await S("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, fallbackSession);
async function evFallback(expression, awaitPromise = true) {
  const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, fallbackSession);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed");
  return r.result.result.value;
}
async function waitFallback(expr, timeout = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evFallback(expr)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("等待超时: " + expr);
}
await S("Page.navigate", { url: base + "/fallback" }, fallbackSession);
await waitFallback("window.__ready === true");
try {
  await waitFallback("document.getElementById('s-overlay').hidden === true", 18000);
} catch (e) {
  const dbg = await evFallback(`({
    title: document.getElementById('s-overlay-title').textContent,
    desc: document.getElementById('s-overlay-desc').textContent,
    state: document.getElementById('s-state').textContent,
    width: document.getElementById('s-stream').width,
    loading: document.getElementById('s-spinner').hidden,
    retry: document.getElementById('s-retry').hidden,
    frame: window.__frame ? { ok: window.__frame.ok, seq: window.__frame.seq, jpeg: (window.__frame.jpeg || '').length } : null
  })`);
  console.log("fallback debug", dbg);
  throw e;
}
const fallbackState = await evFallback("document.getElementById('s-state').textContent");
const fallbackWidth = await evFallback("document.getElementById('s-stream').width");
console.log("fallback", fallbackState, fallbackWidth);
if (!String(fallbackState).includes("兼容画面")) throw new Error("未切换到兼容画面通道");
if (!fallbackWidth) throw new Error("兼容画面未渲染");
console.log("errors", errors);
if (errors.length) throw new Error("页面异常: " + errors.join(" | "));
console.log("PASS MJPEG + 跨端口 POST 输入 + JSON-RPC 兼容画面");
await B.call("remote.disconnect", {});
A.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
B.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
await new Promise((r) => setTimeout(r, 600));
chrome.kill(); A.child.kill(); B.child.kill(); server.close();
process.exit(0);
