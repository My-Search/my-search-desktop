/**
 * 局域网互传 UI 回归：搜索框附件 + 拖入插件窗口。
 *
 * 不依赖构建产物，直接用 Chrome 加载插件 detail.html（把宿主注入的
 * new Function 用一条测试 harness 模拟），验证：
 *   1. 插件打开时搜索框已有附件自动进入待发送；
 *   2. 插件已打开时附件变化（粘贴/再选择）会继续加入；
 *   3. 宿主投递的 ms-dropped-paths（文件/文件夹）会进入待发送；
 *   4. 悬停高亮显示/隐藏；
 *   5. 手动移除 chip 后，重复的附件广播不会把它加回来。
 */
import { createServer } from "http";
import { readFile } from "fs/promises";
import { spawn } from "child_process";
import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginDir = path.join(root, "plugins", "com.zhuangjie.lan-transfer");
const html = (await readFile(path.join(pluginDir, "ui", "detail.html"), "utf8"))
  .replace('<link rel="stylesheet" href="detail.css">', '<link rel="stylesheet" href="/ui/detail.css">')
  .replace('<script src="index.js"></script>', '<script src="/harness.js"></script>');

const harness = String.raw`
window.__lt = { attachments: [{ kind: "file", name: "a.txt", path: "C:/tmp/a.txt" }], calls: [] };
(async function () {
  var status = {
    device: { id: "dev-a", name: "测试机", os: "win", version: "1.0.1", addresses: ["192.168.1.5"] },
    service: { enabled: true, running: true, httpPort: 45921, httpPortConfigured: 45921, udpPort: 45920, discoveryEnabled: true, discoveryOk: true },
    security: { encryption: false, hasPassphrase: false, receivePolicy: "trusted" },
    receiveDir: "C:/tmp/receive",
    trusted: [], peers: [], pending: [], transfers: [], history: []
  };
  var settings = { deviceName: "测试机", receivePolicy: "trusted", receiveDir: "C:/tmp/receive", encryption: false, passphrase: "", serviceEnabled: true, discovery: true, httpPort: 45921, udpPort: 45920, trusted: [] };
  var ms = {
    backend: {
      call: function (method, params) {
        window.__lt.calls.push([method, params || null]);
        if (method === "status") return Promise.resolve(status);
        if (method === "settings.get") return Promise.resolve({ status: status, settings: settings });
        if (method === "history.list") return Promise.resolve({ history: [] });
        return Promise.resolve({});
      },
      onNotification: function () { return function () {}; }
    },
    input: {
      attachments: function () { return window.__lt.attachments; },
      pickFiles: function () { return Promise.resolve([]); },
      pickFolders: function () { return Promise.resolve([]); }
    },
    ui: { pickFolder: function () { return Promise.resolve(null); }, confirm: function () { return Promise.resolve(true); }, toast: function () {} },
    log: function () {},
    system: { writeClipboard: function () { return Promise.resolve(); }, openExternal: function () {} }
  };
  window.__ltSetAttachments = function (list) {
    window.__lt.attachments = list;
    document.dispatchEvent(new CustomEvent("ms-attachments-changed", { bubbles: true }));
  };
  window.__ltDrop = function (entries) {
    document.dispatchEvent(new CustomEvent("ms-dropped-paths", { bubbles: true, detail: { entries: entries } }));
  };
  window.__ltHover = function (active) {
    document.dispatchEvent(new CustomEvent("ms-drop-hover", { bubbles: true, detail: { active: !!active, hit: null } }));
  };
  window.__ltReady = false;
  var code = await (await fetch("/ui/index.js")).text();
  try {
    var run = new Function("ms", "env", "plugin", "host", "keyword", "inputValue", "onSubKeyword", "md2html", "openExternal", code);
    run(ms, {}, { id: "com.zhuangjie.lan-transfer" }, document.getElementById("app"), "互传", "", function () {}, function (x) { return x; }, function () {});
    window.__ltReady = true;
  } catch (err) {
    window.__ltError = String((err && err.stack) || err);
    throw err;
  }
})();
`;

const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent(req.url.split("?")[0]);
    if (u === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (u === "/harness.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(harness);
      return;
    }
    const file = path.join(pluginDir, u.replace(/^\//, ""));
    if (!file.startsWith(pluginDir)) throw new Error("forbidden");
    const body = await readFile(file);
    const mime = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" }[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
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
  process.exit(0);
}

const userDir = path.join(root, "test", "_chrome-profile-lan-transfer-ui");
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
const errors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") {
    errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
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
const page = targets.result.targetInfos.find((t) => t.type === "page");
const { result: { sessionId } } = await S("Target.attachToTarget", { targetId: page.targetId, flatten: true });
await S("Runtime.enable", {}, sessionId);
await S("Page.enable", {}, sessionId);
async function ev(expression, awaitPromise = true) {
  const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId);
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "evaluate failed");
  return r.result.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(expr, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await ev(expr)) return;
    await sleep(20);
  }
  throw new Error(`等待超时: ${expr}`);
}

await S("Page.navigate", { url: base + "/" }, sessionId);
try {
  await waitFor("window.__ltReady === true && document.querySelectorAll('.lt-chip').length === 1");
} catch (e) {
  console.log("ltError:", await ev("window.__ltError || ''"));
  console.log("pageErrors:", errors);
  throw e;
}
const initial = await ev("Array.from(document.querySelectorAll('.lt-chip-name')).map(x => x.textContent)");
if (JSON.stringify(initial) !== JSON.stringify(["a.txt"])) throw new Error("初始附件未进入待发送: " + JSON.stringify(initial));
if (!(await ev("Boolean(document.querySelector('.lt-brand-svg'))"))) throw new Error("品牌图标未内联");
if (await ev("Boolean(document.querySelector('.lt-brand-mark img'))")) throw new Error("品牌图标仍引用外部图片");

await ev("window.__ltSetAttachments([{kind:'file',name:'a.txt',path:'C:/tmp/a.txt'},{kind:'folder',name:'folder',path:'C:/tmp/folder'}])");
await waitFor("document.querySelectorAll('.lt-chip').length === 2");
if (!(await ev("Array.from(document.querySelectorAll('.lt-chip')).some(x => x.textContent.indexOf('📁') >= 0)"))) throw new Error("文件夹未标记");

await ev("window.__ltSetAttachments([{kind:'file',name:'a.txt',path:'C:/tmp/a.txt'},{kind:'folder',name:'folder',path:'C:/tmp/folder'}])");
await sleep(100);
if ((await ev("document.querySelectorAll('.lt-chip').length")) !== 2) throw new Error("重复附件被重复加入");

await ev("window.__ltDrop([{path:'C:/tmp/b.txt',isDir:false},{path:'C:/tmp/dir',isDir:true}])");
await waitFor("document.querySelectorAll('.lt-chip').length === 4");
if (!(await ev("Array.from(document.querySelectorAll('.lt-chip-name')).some(x => x.textContent.indexOf('dir') >= 0)"))) throw new Error("拖入文件夹未加入");

await ev("window.__ltHover(true)");
if (await ev("document.getElementById('lt-drop-overlay').hidden")) throw new Error("拖入高亮未显示");
await ev("window.__ltHover(false)");
if (!(await ev("document.getElementById('lt-drop-overlay').hidden"))) throw new Error("拖入高亮未隐藏");

// 移除一个 chip 后，同一批附件再广播不应把它加回来。
await ev("document.querySelector('.lt-chip-x').click()");
if ((await ev("document.querySelectorAll('.lt-chip').length")) !== 3) throw new Error("移除 chip 失败");
await ev("window.__ltSetAttachments([{kind:'file',name:'a.txt',path:'C:/tmp/a.txt'},{kind:'folder',name:'folder',path:'C:/tmp/folder'}])");
await sleep(100);
if ((await ev("document.querySelectorAll('.lt-chip').length")) !== 3) throw new Error("已移除附件被重复广播加回");

// 插件打开后新粘贴的文件仍应追加。
await ev("window.__ltSetAttachments([{kind:'file',name:'a.txt',path:'C:/tmp/a.txt'},{kind:'folder',name:'folder',path:'C:/tmp/folder'},{kind:'file',name:'c.txt',path:'C:/tmp/c.txt'}])");
await waitFor("document.querySelectorAll('.lt-chip').length === 4");
if (errors.length) throw new Error("页面异常: " + errors.join(" | "));
if (await ev("window.__ltError || ''")) throw new Error("harness 异常: " + (await ev("window.__ltError")));

console.log("PASS 初始搜索框附件、附件变化、拖入文件/文件夹、拖拽高亮、去重与移除状态");
chrome.kill();
server.close();
process.exit(0);
