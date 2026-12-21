/**
 * 真实 UI 回归：详情视图（简述内容 / 附加内容）里点正文链接 → 交给系统浏览器。
 *
 * 背景（用户反馈）：点附加内容中文本的链接「没有用浏览器打开、点了没反应」。
 * 原因：markdown 链接带 target="_blank"，主窗口是无装饰翻译层，WebView2 对该
 * 新窗口请求静默丢弃。修复：DetailView 在正文容器上做点击委托，外链走
 * openExternal（Rust open_url），页内锚点内部滚动。
 *
 * 做法：起静态服务打开构建产物 index.html，注入假的 __TAURI_INTERNALS__
 * 记录 open_url 调用，真实点击正文里的 <a>，断言：
 *   1. 外链点击 → 调用一次 open_url 且地址正确；
 *   2. 页内锚点 → 不调用 open_url；
 *   3. 相对路径 → 不调用 open_url（保持原样，不误报）。
 *
 * 用法: npm run build && node test/detail-body-link-ui.test.mjs
 * 找不到 Chrome / Edge 时跳过（退出码 0）。
 */
import { createServer } from "http";
import { readFile, mkdir, rm } from "fs/promises";
import { spawn } from "child_process";
import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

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
  ".png": "image/png",
  ".svg": "image/svg+xml",
};
const server = createServer(async (req, res) => {
  try {
    const u = decodeURIComponent(req.url.split("?")[0]);
    if (u === "/empty.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>empty</title>");
      return;
    }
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

const chrome = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].find((p) => existsSync(p));
if (!chrome) {
  console.log("跳过：未找到 Chrome / Edge，无法做真实 UI 验证。");
  server.close();
  process.exit(0);
}
const profile = path.join(root, "test", `_chrome-profile-detail-link-${process.pid}`);
await mkdir(profile, { recursive: true });

const proc = spawn(
  chrome,
  [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] }
);
const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const t = setTimeout(() => reject(new Error("DevTools timeout")), 30000);
  proc.stderr.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/ws:\/\/[^\s]+/);
    if (m) {
      clearTimeout(t);
      resolve(m[0]);
    }
  });
  proc.on("exit", (c) => reject(new Error("chrome exit " + c)));
});

let msgId = 0;
const pending = new Map();
const ws = new WebSocket(wsUrl);
await new Promise((r, j) => {
  ws.onopen = r;
  ws.onerror = j;
});
const pageErrors = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === "Runtime.exceptionThrown")
    pageErrors.push("EXC: " + (m.params.exceptionDetails.exception?.description || ""));
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
const S = (m, p) => send(m, p, sessionId);
await S("Page.enable");
await S("Runtime.enable");
const evalJs = async (expr) => {
  const r = await S("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval failed");
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// ---- 注入 Tauri 桥：记录 open_url ----
await S("Page.addScriptToEvaluateOnNewDocument", {
  source: `
    window.__openedUrls = [];
    window.__navigations = [];
    window.__TAURI_INTERNALS__ = {
      invoke(cmd, args) {
        if (cmd === 'set_window_height') { return Promise.resolve(null); }
        if (cmd === 'open_url') { window.__openedUrls.push(args.url); return Promise.resolve(null); }
        if (cmd === 'plugin:window|is_visible') { return Promise.resolve(true); }
        return Promise.resolve(null);
      },
      transformCallback(cb) { return cb; },
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      plugins: {},
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener(){} };
  `,
});

// ---- 种子数据：一个带 vassal 的项，附加内容里含外链 / 锚点 / 相对路径 ----
// 注意：markdown 用行内链接写法（外链会渲染成 target="_blank"，正是要覆盖的场景）；
// 锚点 / 相对路径用 raw HTML 直出，确保 href 就是 #xxx 与 ./other.md。
// vassal 正文必须跟在「----」分隔线之后（见 subscribe-parser 的 mLineFetchFun）。
// 订阅指纹必须与「当前订阅原文」一致，否则 isCacheValid() 判定缓存失效，
// 页面会去拉真实订阅（无网络 → 数据为空 → 结果列表根本不渲染）。
const SEED = `(() => {
  const subs = '<tis::https://example.com/test.ms title="测试订阅" />';
  const vassal = [
    '# 附加内容标题',
    '',
    '外链：[示例网站](https://example.com/detail-link)',
    '锚点：<a id="anchor-link" href="#ms-page-body">回到顶部</a>',
    '相对：<a id="rel-link" href="./other.md">相对地址</a>',
  ].join('\\n');
  const items = [{
    title: '附加内容测试项',
    desc: '带 vassal 的项',
    resource: 'https://example.com/pages/[[{keyword}]]',
    vassal,
    index: 0,
  }];
  localStorage.setItem('my-search-desktop:SEARCH_DATA_KEY', JSON.stringify({
    data: items, expire: Date.now() + 12 * 3600 * 1000, failedUrls: [],
  }));
  localStorage.setItem('my-search-desktop:subscribes', JSON.stringify(subs));
  localStorage.setItem('my-search-desktop:SUBSCRIBE_FINGERPRINT_CACHE_KEY',
    JSON.stringify('https://example.com/test.ms|测试订阅||'));
  return { vassal, count: items.length };
})()`;

await S("Page.navigate", { url: base + "/empty.html" });
await sleep(400);
await evalJs(`localStorage.clear(); 1`);
await evalJs(SEED);
await S("Page.navigate", { url: base + "/index.html" });
await sleep(1400);

// 打开附加内容视图
const typeKeyword = async (kw) => {
  await evalJs(`(() => {
    const input = document.getElementById('my_search_input');
    input.focus();
    input.value = ${JSON.stringify(kw)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(750);
};
await typeKeyword("附加内容");
await evalJs(`(() => { const a = document.querySelector('#matchItems a.vassal'); if (a) a.click(); })()`);
await sleep(400);
check("附加内容视图已打开", (await evalJs(`document.getElementById('text_show').style.display`)) === "block");
check("正文里三个链接都已渲染", (await evalJs(`document.querySelectorAll('#ms-page-body a').length`)) === 3);

// 1. 点外链 → open_url 一次（markdown 渲染出的 a 只有 href，因此按 href 定位）
await evalJs(`document.querySelector('#ms-page-body a[href="https://example.com/detail-link"]').click()`);
await sleep(300);
let opened = await evalJs(`window.__openedUrls.slice()`);
check("点击外链 → 交给系统浏览器打开", opened.length === 1 && opened[0] === "https://example.com/detail-link", JSON.stringify(opened));
check("外链点击后详情视图仍在（不因点击收起）", (await evalJs(`document.getElementById('text_show').style.display`)) === "block");

// 2. 点锚点 → 不打开浏览器
await evalJs(`document.getElementById('anchor-link').click()`);
await sleep(300);
opened = await evalJs(`window.__openedUrls.slice()`);
check("页内锚点不打开浏览器（详情内滚动）", opened.length === 1, JSON.stringify(opened));

// 3. 点相对路径 → 不打开浏览器，且窗口不被导航走
const urlBeforeRel = await evalJs(`location.href`);
await evalJs(`document.getElementById('rel-link').click()`);
await sleep(400);
opened = await evalJs(`window.__openedUrls.slice()`);
check("相对路径不误当外链打开", opened.length === 1, JSON.stringify(opened));
check(
  "相对路径点击也不导航翻译层窗口",
  (await evalJs(`location.href`)) === urlBeforeRel,
  `before=${urlBeforeRel} after=${await evalJs(`location.href`)}`
);
check("详情视图仍在（未被导航替换）", (await evalJs(`document.getElementById('text_show').style.display`)) === "block");

check("无未捕获页面异常", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);

ws.close();
proc.kill();
server.close();
await rm(profile, { recursive: true, force: true }).catch(() => {});
process.exit(failed.length || pageErrors.length ? 1 : 0);
