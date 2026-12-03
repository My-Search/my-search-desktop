/**
 * 回归：宿主重新挂载插件界面后，旧会话的定时器不能继续写新界面。
 *
 * 背景（1.0.23 修复的 bug）：inlay 摘除 DOM 不会触发 pagehide，若插件不注册
 * `__msPluginCleanup`、又按 document 全局查找元素，旧脚本的 1 秒倒计时会写进
 * 新挂载的 `#temp-countdown`，表现为「xx:xx 后更换」与「已过期」不断闪换。
 *
 * 这里在同一条文档里挂两遍 index.js：第一遍给过期的临时密码，摘掉载体后
 * 第二遍给正常的有效期，采样文本必须始终是倒计时。
 */
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const detail = await readFile(path.join(root, "ui", "detail.html"), "utf8");
const indexJs = await readFile(path.join(root, "ui", "index.js"), "utf8");

const harness = String.raw`
window.__ready = false;
window.__mode = "stale";
window.__detailHtml = __DETAIL_HTML__;
window.__code = __CODE__;
var makeMs = function () {
  return {
    backend: {
      call: function (method) {
        if (method === "status") {
          return Promise.resolve({
            ok: true, version: "test",
            device: { id: "a1b2c3d4e5f60718", name: "TEST-PC", addresses: [], os: "win32" },
            control: {
              code: "583886253", codeFormatted: "583 886 253",
              tempPassword: "UMX4KMB8", tempPasswordFormatted: "UMX4KMB8",
              tempEpoch: window.__mode === "stale" ? 31 : 32,
              tempExpiresAt: window.__mode === "stale" ? Date.now() - 60000 : Date.now() + 29 * 60 * 1000,
              rotateMinutes: 30, fixedPasswordSet: false
            },
            service: { enabled: true, allowControl: true, running: true, listenPort: 45931, udpPort: 45930, discoveryOk: true, helperReady: true, screen: { width: 2560, height: 1440 }, error: null },
            history: [], peers: [], active: null, audit: []
          });
        }
        if (method === "settings.get") return Promise.resolve({ ok: true, settings: { rotateMinutes: 30, captureFps: 60 }, status: null });
        return Promise.resolve({ ok: true });
      },
      onNotification: function () { return function () {}; }
    },
    ui: { setHeight: function () {}, openWindow: function () { return Promise.resolve(true); } }
  };
};
window.__mount = function (mode) {
  window.__mode = mode;
  var wrap = document.createElement("div");
  wrap.className = "mount-root";
  wrap.innerHTML = window.__detailHtml;
  document.getElementById("mounts").appendChild(wrap);
  var run = new Function("ms", "env", "plugin", "host", "keyword", "inputValue", "onSubKeyword", "md2html", "openExternal", window.__code);
  run(makeMs(), {}, { id: "com.zhuangjie.lan-remote" }, wrap, "远控", "", function () {}, function (x) { return x; }, function () {});
  return wrap;
};
window.__ready = true;
`
  .replace("__DETAIL_HTML__", JSON.stringify(detail))
  .replace("__CODE__", JSON.stringify(indexJs));

const html = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0"><div id="mounts"></div><script src="/harness.js"></script></body></html>`;

const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); return; }
    if (u === "/harness.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); res.end(harness); return; }
    const file = path.join(root, u.replace(/^\//, ""));
    if (!file.startsWith(root)) throw new Error("forbidden");
    const body = await readFile(file);
    const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" }[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
    res.end(body);
  } catch (e) {
    res.writeHead(500).end(String(e));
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
if (!bin) { console.log("SKIP 未找到浏览器"); server.close(); process.exit(0); }

const userDir = path.join(root, "test", "_chrome-profile-lan-remote-preview");
const chrome = spawn(bin, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=0", `--user-data-dir=${userDir}`, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const timer = setTimeout(() => reject(new Error("浏览器启动超时")), 20000);
  chrome.stderr.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
function S(method, params = {}, sessionId) {
  return new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params, sessionId })); });
}
const targets = await S("Target.getTargets");
const page = targets.result.targetInfos.find((t) => t.type === "page");
const { result: { sessionId } } = await S("Target.attachToTarget", { targetId: page.targetId, flatten: true });
await S("Runtime.enable", {}, sessionId);
await S("Page.enable", {}, sessionId);
async function ev(expression) {
  const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed");
  return r.result.result.value;
}
async function waitFor(expr, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await ev(expr)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("等待超时: " + expr);
}

await S("Page.navigate", { url: base + "/" }, sessionId);
await waitFor("window.__ready === true");

const staleHost = await ev(`window.__mount('stale') && true`);
await new Promise((r) => setTimeout(r, 900));
const staleText = await ev("document.getElementById('temp-countdown').textContent");
if (staleText !== "已过期") throw new Error("旧实例应显示已过期，实际：" + staleText);

const hasCleanup = await ev(`typeof document.querySelector('.mount-root').__msPluginCleanup === 'function'`);
if (!hasCleanup) throw new Error("插件没有注册 __msPluginCleanup，宿主无法回收定时器");

// 模拟宿主重新挂载：旧载体从文档移除（旧脚本的定时器仍在），再挂一份新界面
await ev(`document.querySelectorAll('.mount-root').forEach(function (n) { n.remove(); }); true`);
const liveHost = await ev(`window.__mount('live') && true`);
await new Promise((r) => setTimeout(r, 700));

const samples = [];
for (let i = 0; i < 16; i++) {
  samples.push(await ev("document.getElementById('temp-countdown').textContent"));
  await new Promise((r) => setTimeout(r, 250));
}
const bad = samples.filter((t) => !/后更换$/.test(t));
if (bad.length) throw new Error("倒计时被旧实例污染：" + JSON.stringify(samples));
console.log("PASS 重新挂载后倒计时稳定：" + samples[0] + " → " + samples[samples.length - 1]);

const cleaned = await ev(`document.querySelectorAll('.mount-root').length === 1 && document.getElementById('temp-countdown').isConnected`);
if (!cleaned) throw new Error("新载体不完整");

chrome.kill();
server.close();
process.exit(0);
