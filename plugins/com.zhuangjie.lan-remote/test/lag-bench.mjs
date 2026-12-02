/**
 * 画面链路基准：双后台实例 + 真实 WebView 风格浏览器页面。
 * 统计浏览器每秒实际完成解码的帧数，而不是只看“收到帧”。
 * 仅开发期使用。
 */
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../backend/config.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataA = path.join(root, "test/.tmp-lag-a");
const dataB = path.join(root, "test/.tmp-lag-b");
for (const d of [dataA, dataB]) {
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
}
const a = defaultConfig();
a.deviceName = "基准被控端";
a.listenPort = 47941;
a.udpPort = 47940;
const b = defaultConfig();
b.deviceName = "基准查看器";
b.listenPort = 48941;
b.udpPort = 48940;
writeFile(path.join(dataA, "config.json"), JSON.stringify(a, null, 2));
writeFile(path.join(dataB, "config.json"), JSON.stringify(b, null, 2));

function startBackend(data, label) {
  const child = spawn(process.execPath, [path.join(root, "backend/index.mjs")], {
    cwd: path.join(root, "backend"),
    env: { ...process.env, MS_PLUGIN_DATA_DIR: data },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (s && !s.includes("编码帧") && !s.includes("采集帧")) process.stderr.write(`[${label}] ${s}\n`);
  });
  let buf = "";
  const pending = new Map();
  let id = 1;
  child.stdout.on("data", (d) => {
    buf += d.toString();
    while (buf.includes("\n")) {
      const line = buf.slice(0, buf.indexOf("\n"));
      buf = buf.slice(buf.indexOf("\n") + 1);
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        if (m.id && pending.has(m.id)) {
          pending.get(m.id)(m);
          pending.delete(m.id);
        }
      } catch {}
    }
  });
  function call(method, params, timeout = 15000) {
    const n = id++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(n);
        reject(new Error("timeout " + method));
      }, timeout);
      pending.set(n, (m) => {
        clearTimeout(t);
        resolve(m);
      });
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
  host: "127.0.0.1",
  port: stA.result.service.listenPort,
  code: ctl.code,
  authMode: "temp",
  password: ctl.tempPassword,
});
if (!conn.result.ok) throw new Error("连接失败: " + JSON.stringify(conn.result));
const info = conn.result.session;
console.log("session", info.streamUrl);

const sessionHtml = await readFile(path.join(root, "ui/session.html"), "utf8");
const sessionCss = await readFile(path.join(root, "ui/session.css"), "utf8");
const sessionJs = await readFile(path.join(root, "ui/session.js"), "utf8");
const page = `<!doctype html><html><head><meta charset="utf-8"><style>${sessionCss}</style></head>
<body style="margin:0;background:#05070c"><div id="plugin-window-root">${sessionHtml}</div>
<script>
window.__info = ${JSON.stringify(info)};
window.__ready = false;
window.__loads = 0;
window.__loadTimes = [];
var ms = {
  backend: {
    call: function (method, params) {
      if (method === "remote.sessionInfo") return Promise.resolve(Object.assign({ ok: true }, window.__info));
      if (method === "remote.frame") return Promise.resolve({ ok: false, code: "E_NO_FRAME" });
      if (method === "remote.input") return Promise.resolve({ ok: true });
      return Promise.resolve({ ok: true });
    },
    onNotification: function () { return function () {}; }
  }
};
(async function(){
  var code = await (await fetch("/ui/session.js")).text();
  var run = new Function("ms", "env", "plugin", "host", "keyword", "inputValue", "onSubKeyword", "md2html", "openExternal", code);
  var draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (source) {
    if (source && source.width && source.height) {
      window.__loads += 1;
      window.__width = source.width;
      window.__loadTimes.push(performance.now());
      if (window.__loadTimes.length > 400) window.__loadTimes.shift();
    }
    return draw.apply(this, arguments);
  };
  run(ms, {}, { id: "com.zhuangjie.lan-remote" }, document.getElementById("plugin-window-root"), "", "", function(){}, function(x){return x;}, function(){});
  window.__ready = true;
})();
</script></body></html>`;

const server = createServer(async (req, res) => {
  const u = decodeURIComponent((req.url || "/").split("?")[0]);
  if (u === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page);
  } else if (u === "/ui/session.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
    res.end(sessionJs);
  } else {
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
if (!bin) throw new Error("未找到浏览器");
const userDir = path.join(root, "test", "_chrome-profile-lag-bench");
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
    if (m) {
      clearTimeout(timer);
      resolve(m[1]);
    }
  });
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
function S(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}
const targets = await S("Target.getTargets");
const target = targets.result.targetInfos.find((t) => t.type === "page");
const { result: { sessionId } } = await S("Target.attachToTarget", { targetId: target.targetId, flatten: true });
await S("Runtime.enable", {}, sessionId);
await S("Page.enable", {}, sessionId);
await S("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
async function ev(expression) {
  const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed");
  return r.result.result.value;
}
async function waitFor(expr, timeout = 8000) {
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
const startLoads = await ev("window.__loads");
const startAt = Date.now();
for (let i = 0; i < 8; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const v = await ev(`({loads: window.__loads, width: window.__width, times: window.__loadTimes.slice(-40)})`);
  const fps = (v.loads - startLoads) / ((Date.now() - startAt) / 1000);
  console.log(`t=${i + 1}s loads=${v.loads - startLoads} avg=${fps.toFixed(1)}fps width=${v.width}`);
}
const last = await ev("window.__loadTimes.slice(-40)");
if (last.length > 2) {
  const deltas = last.slice(1).map((t, i) => t - last[i]);
  deltas.sort((x, y) => x - y);
  console.log("paint interval p50/p90/max", deltas[Math.floor(deltas.length * 0.5)].toFixed(1), deltas[Math.floor(deltas.length * 0.9)].toFixed(1), deltas[deltas.length - 1].toFixed(1));
}
const shot = await S("Page.captureScreenshot", { format: "png" }, sessionId);
if (shot.result && shot.result.data) {
  await writeFile(path.join(root, "test/_lag-screen.png"), Buffer.from(shot.result.data, "base64"));
}
const rpc = await B.call("remote.frame", { seq: -1 });
console.log("frame seq", rpc.result && rpc.result.seq, "bytes", rpc.result && rpc.result.jpeg ? rpc.result.jpeg.length : 0);
await B.call("remote.disconnect", {});
chrome.kill();
A.child.kill();
B.child.kill();
server.close();
process.exit(0);
