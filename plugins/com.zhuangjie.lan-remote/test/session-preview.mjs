/** 远控会话窗口视觉预览：静态帧 + stub 后台，截图检查沉浸式布局。 */
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sessionHtml = await readFile(path.join(root, "ui", "session.html"), "utf8");
const frame = await readFile(path.join(root, "test", "helper-frame.jpg"));
const sessionCss = await readFile(path.join(root, "ui", "session.css"), "utf8");
const sessionJs = await readFile(path.join(root, "ui", "session.js"), "utf8");

const harness = String.raw`
window.__ready = false;
window.__closeCalls = [];
window.__listenCalls = [];
window.__callLog = [];
window.__cbs = {};
window.__cbSeq = 0;
window.__TAURI_INTERNALS__ = {
name: "tauri",
metadata: { currentWindow: { label: "plugin-win-test" } },
transformCallback: function (fn) { window.__cbs[++window.__cbSeq] = fn; return window.__cbSeq; },
invoke: function (cmd, args) {
    // 焦点轮询：窗口在前台，不走“失焦释放键盘”分支。
    if (cmd === "plugin:window|is_focused") return Promise.resolve(true);
    if (cmd === "plugin:event|listen") { window.__listenCalls.push(args); return Promise.resolve(args.handler); }
    if (cmd === "plugin:event|unlisten") return Promise.resolve();
    if (cmd === "plugin:dialog|open") return Promise.resolve(["C:\\tmp\\lr-a.txt", "C:\\tmp\\lr-b.txt"]);
    window.__closeCalls.push({ cmd: cmd, args: args });
    return Promise.resolve();
  }
};
window.__emit = function (event, payload) {
  var hit = window.__listenCalls.filter(function (l) { return l.event === event; })[0];
  if (!hit) return false;
  var fn = window.__cbs[hit.handler];
  if (typeof fn !== "function") return false;
  fn({ event: event, payload: payload });
  return true;
};
var __handlers = {};
var ms = {
  backend: {
    call: function (method, params) {
      window.__callLog.push({ method: method, params: params });
      if (method === "remote.sessionInfo") return Promise.resolve({
        ok: true, sessionId: "demo-session-001", peerName: "工作室台式机",
        host: "192.168.1.8", port: 45931, screen: { width: 1280, height: 720 },
        display: { id: "primary", name: "DISPLAY1", x: 0, y: 0, w: 1280, h: 720, primary: true, scale: 1 },
        displays: [
          { id: "primary", name: "DISPLAY1", x: 0, y: 0, w: 1280, h: 720, primary: true, scale: 1 },
          { id: "display-2", name: "DISPLAY2", x: 1280, y: 0, w: 1920, h: 1080, primary: false, scale: 1 }
        ],
        cursorOverlay: true, clipboardSync: false,
        receiveDir: "C:\\Users\\x\\Downloads\\局域网远控接收",
        caps: ["clip", "files", "fs", "drop"],
        streamUrl: "/stream", inputUrl: "/input", stateUrl: "/state", disconnectUrl: "/disconnect"
      });
      if (method === "remote.setDisplay") return Promise.resolve({
        ok: true,
        display: { id: "display-2", name: "DISPLAY2", x: 1280, y: 0, w: 1920, h: 1080, primary: false, scale: 1 },
        screen: { width: 1920, height: 1080 }
      });
      if (method === "remote.clipboardSync") {
        return Promise.resolve({ ok: true, on: !params || params.on !== false });
      }
      if (method === "remote.sendFiles") return Promise.resolve({ ok: true, count: 1, batchId: "b0", dir: (params && params.dir) || "C:\\Users\\x\\Downloads\\局域网远控接收" });
      if (method === "remote.dropTarget") {
        if (window.__dropMiss) return Promise.resolve({ ok: false, dir: "" });
        return Promise.resolve({ ok: true, dir: "D:\\远端目标\\截图" });
      }
      if (method === "remote.pickAt") {
        if (window.__pickMiss) return Promise.resolve({ ok: false, path: "" });
        return Promise.resolve({ ok: true, path: "D:\\远端\\资料\\季度报告.pdf", isDir: false, dir: "D:\\远端\\资料" });
      }
      if (method === "remote.pull") return Promise.resolve({ ok: true, reqId: "pull-1" });
      if (method === "remote.dragOutBegin") return Promise.resolve({ ok: true });
      if (method === "remote.dragOutCancel") return Promise.resolve({ ok: true });
      if (method === "remote.dragOutDrop") {
        return Promise.resolve({ ok: true, name: "季度报告.pdf", dir: "C:\\Users\\x\\Desktop", fallback: false });
      }
      if (method === "remote.listDir") {
        var p = (params && params.path) || "C:\\Users\\x\\Downloads\\局域网远控接收";
        return Promise.resolve({
          ok: true, path: p, parent: "C:\\Users\\x\\Downloads",
          dirs: [{ name: "子目录", path: p + "\\子目录" }],
          roots: [],
          common: [{ name: "下载 · 局域网远控接收", path: "C:\\Users\\x\\Downloads\\局域网远控接收" }]
        });
      }
      return Promise.resolve({ ok: true });
    },
    onNotification: function (name, fn) { __handlers[name] = fn; return function () {}; }
  },
  ui: {}
};
window.__sessionEnd = function (payload) {
  if (__handlers["session-end"]) __handlers["session-end"](payload);
};
(async function(){
  var code = await (await fetch("/ui/session.js")).text();
  var run = new Function("ms", "env", "plugin", "host", "keyword", "inputValue", "onSubKeyword", "md2html", "openExternal", code);
  run(ms, {}, { id: "com.zhuangjie.lan-remote" }, document.getElementById("plugin-window-root"), "", "", function(){}, function(x){return x;}, function(){});
  window.__ready = true;
})();
`;

const html = `<!doctype html><html><head><meta charset="utf-8"><style>${sessionCss}</style></head>
<body style="margin:0;background:#05070c"><div id="plugin-window-root">${sessionHtml}</div>
<script src="/harness.js"></script></body></html>`;

const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(html); return; }
    if (u === "/harness.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); res.end(harness); return; }
    if (u === "/ui/session.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); res.end(sessionJs); return; }
    if (u === "/stream") {
      res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=frame", "Cache-Control": "no-store" });
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nX-LR-X: 0\r\nX-LR-Y: 0\r\nX-LR-W: 1280\r\nX-LR-H: 720\r\nContent-Length: ${frame.length}\r\n\r\n`);
      res.write(frame);
      res.write("\r\n");
      setTimeout(() => { try { res.end(); } catch { /* ignore */ } }, 2000);
      return;
    }
    if (u === "/frame.jpg") { res.writeHead(200, { "Content-Type": "image/jpeg" }); res.end(frame); return; }
    if (u === "/input" || u === "/state") { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); return; }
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
if (!bin) { console.log("未找到浏览器"); server.close(); process.exit(0); }

const userDir = path.join(root, "test", "_chrome-profile-lan-remote-session");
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
async function waitFor(expr, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await ev(expr)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("等待超时: " + expr);
}
await S("Page.navigate", { url: base + "/" }, sessionId);
await waitFor("window.__ready === true");
await new Promise((r) => setTimeout(r, 500));
await ev("document.getElementById('s-stage').dispatchEvent(new MouseEvent('mousemove',{clientX:640,clientY:400,bubbles:true}))");
await new Promise((r) => setTimeout(r, 100));
const shot = await S("Page.captureScreenshot", { format: "png" }, sessionId);
await writeFile(path.join(root, "test", "_shot-lan-remote-session.png"), Buffer.from(shot.result.data, "base64"));
console.log("errors", errors);
console.log("overlay hidden", await ev("document.getElementById('s-overlay').hidden"));
console.log("cursor hidden", await ev("document.getElementById('s-cursor').hidden"));
console.log("cursor pos", await ev("document.getElementById('s-cursor').style.left + ' ' + document.getElementById('s-cursor').style.top"));
console.log("resolution", await ev("document.getElementById('s-resolution').textContent"));
console.log("fps options", await ev("[...document.getElementById('s-fps').options].map(o=>o.value).join('/')"));
if (!(await ev("[...document.getElementById('s-fps').options].some(o=>o.value==='144')"))) throw new Error("会话页缺少 144fps 档位");
console.log("display select visible", await ev("!document.getElementById('s-display-wrap').hidden"));
console.log("display options", await ev("[...document.getElementById('s-display').options].map(o=>o.textContent).join(' | ')"));
await ev("document.getElementById('s-display').value='display-2'; document.getElementById('s-display').dispatchEvent(new Event('change'))");
await waitFor("document.getElementById('s-resolution').textContent.indexOf('1920') === 0");
console.log("display switched", await ev("document.getElementById('s-display').value + ' ' + document.getElementById('s-resolution').textContent"));

/* ---------- 剪贴板同步 / 拖拽发文件 ---------- */
const clipOn = await ev("document.getElementById('s-clip-btn').classList.contains('on')");
const clipCalls = await ev("JSON.stringify(window.__callLog.filter(function (c) { return c.method === 'remote.clipboardSync'; }))");
console.log("clipboard on", clipOn, clipCalls);
if (!clipOn) throw new Error("会话建立后剪贴板同步没有默认开启");
if (clipCalls.indexOf('"on":true') < 0) throw new Error("没有向后台发送开启剪贴板同步");

await ev("document.getElementById('s-clip-btn').click()");
await waitFor("document.getElementById('s-clip-btn').classList.contains('on') === false");
console.log("clipboard toggled off", await ev("document.getElementById('s-clip-text').textContent"));
await ev("document.getElementById('s-clip-btn').click()");
await waitFor("document.getElementById('s-clip-btn').classList.contains('on') === true");

// 「发送文件」：选完文件先确认远端保存位置，默认是「下载 · 局域网远控接收」。
await ev("document.getElementById('s-send').click()");
await waitFor("document.getElementById('s-pick').hidden === false");
const pickerDefault = await ev("document.getElementById('s-pick-path').value");
const pickerSummary = await ev("document.getElementById('s-pick-summary').textContent");
console.log("picker default", pickerDefault, "|", pickerSummary);
if (pickerDefault.indexOf("局域网远控接收") < 0) throw new Error("选择器默认路径不是接收目录: " + pickerDefault);
if (pickerSummary.indexOf("2 个") < 0) throw new Error("选择器没有列出选中的文件数: " + pickerSummary);
await ev("document.getElementById('s-pick-ok').click()");
await waitFor("window.__callLog.some(function (c) { return c.method === 'remote.sendFiles'; })");
const sentByDialog = await ev("JSON.stringify((window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).pop() || {}).params)");
console.log("sendFiles via dialog", sentByDialog);
if (sentByDialog.indexOf("lr-a.txt") < 0 || sentByDialog.indexOf("lr-b.txt") < 0) {
  throw new Error("选择框返回的路径没有传给后台: " + sentByDialog);
}
if (sentByDialog.indexOf("局域网远控接收") < 0) throw new Error("没有把默认保存目录传给后台: " + sentByDialog);
if (!(await ev("document.getElementById('s-pick').hidden"))) throw new Error("确认后选择器没有关闭");

// 原生拖放：宿主开着拖放处理器，页面只能收到 tauri://drag-*。
// 带 position 时先解析远端落点，落在资源管理器窗口里就直接存进那个文件夹。
const dropPoint = JSON.parse(
  await ev("(function(){var r=document.getElementById('s-stream').getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});})()")
);
await ev("window.__emit('tauri://drag-enter', { paths: ['C:\\\\tmp\\\\拖入.txt'] })");
const dragHint = await ev("document.getElementById('s-foot-hint').textContent");
console.log("drag hint", dragHint);
if (dragHint.indexOf("松手即发送") < 0) throw new Error("拖拽时底栏没有给出落点提示");
if (await ev("document.getElementById('s-drop') !== null")) throw new Error("拖拽遮罩应已删除，不能再挡画面");
const beforeDrop = await ev("window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).length");
await ev(`window.__emit('tauri://drag-over', { paths: ['C:\\\\tmp\\\\拖入.txt'], position: { x: ${dropPoint.x}, y: ${dropPoint.y} } })`);
await ev(`window.__emit('tauri://drag-drop', { paths: ['C:\\\\tmp\\\\拖入.txt'], position: { x: ${dropPoint.x}, y: ${dropPoint.y} } })`);
await waitFor(`window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).length > ${beforeDrop}`, 4000);
await waitFor("document.getElementById('s-foot-hint').textContent.indexOf('Esc') >= 0");
const sentByDrop = await ev("JSON.stringify((window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).pop() || {}).params)");
console.log("sendFiles via drop", sentByDrop);
if (sentByDrop.indexOf("拖入.txt") < 0) throw new Error("拖入的文件路径没有传给后台: " + sentByDrop);
if (sentByDrop.indexOf("远端目标") < 0) throw new Error("松手落点没有决定保存目录: " + sentByDrop);
if (!(await ev("document.getElementById('s-pick').hidden"))) throw new Error("落点解析成功时不应该弹选择器");
if (!(await ev("window.__callLog.some(function (c) { return c.method === 'remote.dropTarget'; })"))) {
  throw new Error("拖拽落点没有向后台请求解析");
}

// 落点解析不到（桌面/别的程序）→ 不弹任何模态框，直接存默认接收目录，只给一条说明。
await ev("window.__dropMiss = true");
const beforeMiss = await ev("window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).length");
await ev(`window.__emit('tauri://drag-drop', { paths: ['C:\\\\tmp\\\\桌面.txt'], position: { x: ${dropPoint.x}, y: ${dropPoint.y} } })`);
await waitFor(`window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).length > ${beforeMiss}`, 6000);
const sentByMiss = await ev("JSON.stringify((window.__callLog.filter(function (c) { return c.method === 'remote.sendFiles'; }).pop() || {}).params)");
console.log("sendFiles after miss", sentByMiss);
if (sentByMiss.indexOf("桌面.txt") < 0) throw new Error("落点失败后文件没有发出去: " + sentByMiss);
if (sentByMiss.indexOf("远端目标") >= 0) throw new Error("落点失败时不该沿用上一次目录: " + sentByMiss);
if (!(await ev("document.getElementById('s-pick').hidden"))) throw new Error("落点失败不应弹出模态框");
await ev("window.__dropMiss = false");

/* ---------- 拖拽取回：按住远端文件拖到画面底部松手 ---------- */
if (!(await ev("document.getElementById('s-pull-zone') !== null"))) throw new Error("缺少拖拽取回的落点提示");
if (!(await ev("document.getElementById('s-pull-zone').hidden"))) throw new Error("取回提示应默认隐藏");
const stageBox = JSON.parse(
  await ev("(function(){var r=document.getElementById('s-stage').getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),top:Math.round(r.top+r.height*0.3),bottom:Math.round(r.bottom)});})()")
);
await ev(
  `(function(){var s=document.getElementById('s-stage');` +
    `s.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:${stageBox.x},clientY:${stageBox.top},button:0}));` +
    `s.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:${stageBox.x},clientY:${stageBox.bottom - 30},button:0}));})()`
);
await waitFor("document.getElementById('s-pull-zone').hidden === false");
const zoneBox = JSON.parse(
  await ev("(function(){var r=document.getElementById('s-pull-zone').getBoundingClientRect();return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)});})()")
);
console.log("pull zone shown");
await ev(`document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:${zoneBox.x},clientY:${zoneBox.y},button:0}))`);
await waitFor("window.__callLog.some(function (c) { return c.method === 'remote.pull'; })", 4000);
const pulled = await ev("JSON.stringify((window.__callLog.filter(function (c) { return c.method === 'remote.pull'; }).pop() || {}).params)");
console.log("pull via drag", pulled);
if (pulled.indexOf("季度报告.pdf") < 0) throw new Error("拖拽取回没有把文件路径发给后台: " + pulled);
if (!(await ev("document.getElementById('s-pull-zone').hidden"))) throw new Error("松手后取回提示没有收起");

/* ---------- 拖出窗口：拖到窗口外松手，按屏幕落点取回 ---------- */
await ev(
  `(function(){var s=document.getElementById('s-stage');` +
    `s.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:640,clientY:300,button:0}));` +
    `s.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:1300,clientY:400,button:0,screenX:1400,screenY:500}));})()`
);
await waitFor("window.__callLog.some(function (c) { return c.method === 'remote.dragOutBegin'; })", 4000);
console.log("drag out begin");
await ev(`document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:1300,clientY:400,button:0,screenX:1400,screenY:500}))`);
await waitFor("window.__callLog.some(function (c) { return c.method === 'remote.dragOutDrop'; })", 4000);
const dropCall = await ev("JSON.stringify((window.__callLog.filter(function (c) { return c.method === 'remote.dragOutDrop'; }).pop() || {}).params)");
console.log("drag out drop", dropCall);
if (dropCall.indexOf("1400") < 0) throw new Error("拖出窗口的屏幕落点没有传给后台: " + dropCall);

// 进度面板：sending 显示百分比，done 显示完成。
await ev("__handlers['file-progress']({ batchId: 'b1', index: 0, name: '季度报告.pdf', size: 1000, sent: 400, state: 'sending' })");
await waitFor("document.querySelectorAll('.s-xfer').length > 0");
console.log("xfer row", await ev("document.querySelector('.s-xfer .p').textContent"));
if ((await ev("document.querySelector('.s-xfer .p').textContent")) !== "40%") throw new Error("进度百分比不正确");
await ev("__handlers['file-progress']({ batchId: 'b1', index: 0, name: '季度报告.pdf', size: 1000, sent: 1000, state: 'done', path: 'C:\\\\Users\\\\x\\\\Downloads\\\\局域网远控接收\\\\季度报告.pdf' })");
await waitFor("document.querySelector('.s-xfer').className.indexOf('done') >= 0");
console.log("xfer done", await ev("document.querySelector('.s-xfer .p').textContent"));
// 完成后的卡片必须自动消失，不能一直挂在右下角。
await waitFor("document.querySelectorAll('.s-xfer').length === 0", 8000);
console.log("xfer auto hidden");
console.log("clipboard/files ok");

// 留一张“拖拽提示 + 传输进度”的界面截图：没有遮罩，只在底栏给一句落点说明。
await ev("window.__emit('tauri://drag-enter', { paths: ['C:\\\\tmp\\\\设计稿.zip','C:\\\\tmp\\\\说明.pdf'] })");
await ev("__handlers['file-progress']({ batchId: 'b2', index: 0, name: '设计稿.zip', size: 52428800, sent: 18350080, state: 'sending' })");
await new Promise((r) => setTimeout(r, 400));
const shotFiles = await S("Page.captureScreenshot", { format: "png" }, sessionId);
await writeFile(
  path.join(root, "test", "_shot-lan-remote-files.png"),
  Buffer.from(shotFiles.result.data, "base64")
);
await ev("window.__emit('tauri://drag-leave', {})");

// 再留一张“远端保存位置选择器”的截图。
await ev("document.getElementById('s-send').click()");
await waitFor("document.getElementById('s-pick').hidden === false");
await new Promise((r) => setTimeout(r, 300));
const shotPicker = await S("Page.captureScreenshot", { format: "png" }, sessionId);
await writeFile(
  path.join(root, "test", "_shot-lan-remote-picker.png"),
  Buffer.from(shotPicker.result.data, "base64")
);
await ev("document.getElementById('s-pick-cancel').click()");
// 会话结束自动关闭窗口回归：必须走 Tauri 的 plugin:window|close，
// 不能退回 window.close()（Windows 上会留下黑色空窗口）。
await ev("window.__sessionEnd({direction:'out',sessionId:'demo-session-001',reason:'被控端已断开'})");
await waitFor("window.__closeCalls.length > 0", 3000);
const closeCall = await ev("window.__closeCalls[0]");
console.log("close call", JSON.stringify(closeCall));
if (!closeCall || closeCall.cmd !== "plugin:window|close" || closeCall.args.label !== "plugin-win-test") {
  throw new Error("会话结束后没有通过 plugin:window|close 关闭窗口");
}
console.log("overlay after end", await ev("document.getElementById('s-overlay').hidden + ' / ' + document.getElementById('s-overlay-title').textContent"));
console.log("errors after switch", errors);
chrome.kill();
server.close();
process.exit(0);
