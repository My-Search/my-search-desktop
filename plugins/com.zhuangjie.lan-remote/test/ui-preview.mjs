/**
 * 主面板视觉预览：用 Chrome 加载 detail.html，stub 后台返回，截图。
 * 仅开发期使用，帮助检查左右布局、状态密度与文案。
 */
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = root;
const detail = await readFile(path.join(pluginDir, "ui", "detail.html"), "utf8");

const active = process.env.LR_PREVIEW_ACTIVE
  ? {
      direction: "out",
      sessionId: "preview-session",
      peerName: "工作室台式机",
      peerId: "d1",
      host: "192.168.1.8",
      startedAt: Date.now() - 4 * 60 * 1000,
    }
  : null;

const status = {
  ok: true,
  version: "1.0.0",
  device: { id: "a1b2c3d4e5f60718", name: "ZHUANGJIE-PC", addresses: ["192.168.1.23"], os: "win32" },
  control: {
    code: "583886253",
    codeFormatted: "583 886 253",
    tempPassword: "UMX4KMB8",
    tempPasswordFormatted: "UMX4KMB8",
    tempEpoch: 3,
    tempExpiresAt: Date.now() + 29 * 60 * 1000,
    rotateMinutes: 30,
    fixedPasswordSet: true,
  },
  service: {
    enabled: true, allowControl: true, running: true,
    listenPort: 45931, listenPortConfigured: 45931, udpPort: 45930,
    discoveryOk: true, helperReady: true, screen: { width: 2560, height: 1440 }, error: null,
  },
  history: [
    { id: "d1", name: "工作室台式机", host: "192.168.1.8", port: 45931, online: true, authMode: "fixed", lastCode: "120 334 566", lastConnectedAt: Date.now() - 12 * 60 * 1000, connectCount: 7 },
    { id: "d2", name: "MacBook-Pro", host: "192.168.1.32", port: 45931, online: true, authMode: "temp", lastCode: "887 221 004", lastConnectedAt: Date.now() - 3 * 60 * 60 * 1000, connectCount: 3 },
    { id: "d3", name: "客厅小主机", host: "192.168.1.51", port: 45931, online: false, authMode: "fixed", lastCode: "441 902 337", lastConnectedAt: Date.now() - 4 * 86400000, connectCount: 2 },
    { id: "d4", name: "测试机-虚机", host: "192.168.1.77", port: 45931, online: false, authMode: "temp", lastCode: "663 128 945", lastConnectedAt: Date.now() - 9 * 86400000, connectCount: 1 },
  ],
  peers: [
    { id: "d1", name: "工作室台式机", host: "192.168.1.8", port: 45931, os: "win32", online: true, lastSeen: Date.now() },
    { id: "p2", name: "MacBook-Pro", host: "192.168.1.32", port: 45931, os: "darwin", online: true, lastSeen: Date.now() },
    { id: "p3", name: "NAS-01", host: "192.168.1.10", port: 45931, os: "linux", online: true, lastSeen: Date.now() },
  ],
  active,
  audit: [
    { at: Date.now() - 8 * 60 * 1000, type: "out", result: "ok", host: "192.168.1.8", peerName: "工作室台式机" },
    { at: Date.now() - 42 * 60 * 1000, type: "in", result: "ok", host: "192.168.1.32", peerName: "MacBook-Pro" },
    { at: Date.now() - 2 * 60 * 60 * 1000, type: "out", result: "fail", host: "192.168.1.51", peerName: "客厅小主机", error: "E_PASSWORD_STALE" },
    { at: Date.now() - 26 * 60 * 60 * 1000, type: "in", result: "fail", host: "192.168.1.99", peerName: "", error: "E_BAD_PASSWORD" },
  ],
};

const harness = String.raw`
window.__ready = false;
const status = ${JSON.stringify(status)};
var calls = [];
var ms = {
  backend: {
    call: function (method, params) {
      calls.push([method, params || null]);
      if (method === "status") return Promise.resolve(status);
      if (method === "init") return Promise.resolve({ ok: true });
      if (method === "settings.get") return Promise.resolve({ ok: true, settings: {
        deviceName: status.device.name, serviceEnabled: true, allowControl: true,
        listenPort: 45931, udpPort: 45930, rotateMinutes: 30
      }, status: status });
      if (method === "remote.sessionInfo") return Promise.resolve({ ok: false, code: "E_NO_SESSION" });
      return Promise.resolve({ ok: true });
    },
    onNotification: function () { return function () {}; }
  },
  ui: { setHeight: function () {}, openWindow: function () { return Promise.resolve(true); } }
};
(async function(){
  var code = await (await fetch("/ui/index.js")).text();
  var run = new Function("ms", "env", "plugin", "host", "keyword", "inputValue", "onSubKeyword", "md2html", "openExternal", code);
  run(ms, {}, { id: "com.zhuangjie.lan-remote" }, document.getElementById("plugin-view-root"), "远控", "", function(){}, function(x){return x;}, function(){});
  window.__ready = true;
  window.__calls = calls;
})();
`;

const dark = process.env.LR_PREVIEW_THEME === "dark";
const hostTheme = dark
  ? `:root{--line:#3b3e45;--text:#e4e6ea;--muted:#98a0ab;--surface:#1f2125;--card:#292c31;--field:#222429;--chip:#26292e;--accent:#a5a6ff;--accent-soft-bg:#343552;--accent-soft-border:#474978;--ok:#3ddc84;--err:#ff6b6b}`
  : `:root{--line:#e6e8ec;--text:#1f2329;--muted:#7a828e;--surface:#f5f6f8;--card:#ffffff;--field:#fbfbfd;--chip:#fafbfc;--accent:#4a4ab8;--accent-soft-bg:#eef0ff;--accent-soft-border:#c7c8f5;--ok:#1a9c5b;--err:#e02424}`;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${hostTheme}</style><link rel="stylesheet" href="/ui/detail.css"></head>
<body style="margin:0;background:${dark ? "#111216" : "#eef1f7"};padding:18px">
<div id="plugin-view-root">${detail}</div>
<script src="/harness.js"></script></body></html>`;

const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); return; }
    if (u === "/harness.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); res.end(harness); return; }
    const file = path.join(pluginDir, u.replace(/^\//, ""));
    if (!file.startsWith(pluginDir)) throw new Error("forbidden");
    const body = await readFile(file);
    const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" }[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime }); res.end(body);
  } catch { res.writeHead(404).end("not found"); }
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
if (!bin) { console.log("未找到浏览器"); server.close(); process.exit(0); }

const userDir = path.join(root, "test", "_chrome-profile-lan-remote-preview");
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
await S("Emulation.setDeviceMetricsOverride", { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false }, sessionId);
async function ev(expression, awaitPromise = true) {
  const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed");
  return r.result.result.value;
}
async function waitFor(expr, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await ev(expr)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("等待超时: " + expr);
}
await S("Page.navigate", { url: base + "/" }, sessionId);
await waitFor("window.__ready === true && document.getElementById('control-code').textContent.indexOf('583') === 0");
await new Promise((r) => setTimeout(r, 300));
const suffix = dark ? "-dark" : "";
const shot = await S("Page.captureScreenshot", { format: "png" }, sessionId);
await writeFile(path.join(root, "test", `_shot-lan-remote-home${suffix}.png`), Buffer.from(shot.result.data, "base64"));
console.log("screenshot saved");
console.log("errors", errors);
console.log("history rows", await ev("document.querySelectorAll('#history-list .lr-hist-row').length"));
console.log("fps options", await ev("[...document.querySelectorAll('#connect-fps button')].map(b=>b.dataset.fps).join('/')"));
if (!(await ev("document.querySelectorAll('#connect-fps button').length === 6"))) throw new Error("连接前高帧率档位缺失");
console.log("header", await ev("document.getElementById('page-title').textContent"));
await ev("document.querySelector('.lr-nav-item[data-page=devices]').click()");
await new Promise((r) => setTimeout(r, 300));
const shot2 = await S("Page.captureScreenshot", { format: "png" }, sessionId);
await writeFile(path.join(root, "test", `_shot-lan-remote-devices${suffix}.png`), Buffer.from(shot2.result.data, "base64"));
await ev("document.querySelector('.lr-nav-item[data-page=settings]').click()");
await new Promise((r) => setTimeout(r, 300));
const shot3 = await S("Page.captureScreenshot", { format: "png" }, sessionId);
await writeFile(path.join(root, "test", `_shot-lan-remote-settings${suffix}.png`), Buffer.from(shot3.result.data, "base64"));
console.log("screenshots saved");
chrome.kill();
server.close();
process.exit(0);
