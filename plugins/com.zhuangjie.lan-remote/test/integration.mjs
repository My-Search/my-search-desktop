import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:http";

import { defaultConfig } from "../backend/config.mjs";

const root = "D:/code/my-search-desktop/plugins/com.zhuangjie.lan-remote";
const dataA = join(root, "test/.tmp-a");
const dataB = join(root, "test/.tmp-b");
for (const d of [dataA, dataB]) {
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
}
const cfgA = defaultConfig();
cfgA.deviceName = "被控端A";
cfgA.listenPort = 45931;
cfgA.udpPort = 45930;
const cfgB = defaultConfig();
cfgB.deviceName = "查看器B";
cfgB.listenPort = 46931;
cfgB.udpPort = 46930;
writeFileSync(join(dataA, "config.json"), JSON.stringify(cfgA, null, 2));
writeFileSync(join(dataB, "config.json"), JSON.stringify(cfgB, null, 2));

function start(data, label) {
  const exe = process.env.LR_BACKEND_EXE;
  const child = exe
    ? spawn(join(root, exe), [], {
        cwd: join(root, "backend"),
        env: { ...process.env, MS_PLUGIN_DATA_DIR: data },
        stdio: ["pipe", "pipe", "pipe"],
      })
    : spawn(process.execPath, [join(root, "backend/index.mjs")], {
        cwd: join(root, "backend"),
        env: { ...process.env, MS_PLUGIN_DATA_DIR: data },
        stdio: ["pipe", "pipe", "pipe"],
      });
  child.stderr.on("data", (d) => process.stderr.write(`[${label}] ` + d.toString()));
  let buf = "";
  const pending = new Map();
  let nextId = 1;
  const notifications = [];
  child.stdout.on("data", (d) => {
    buf += d.toString();
    while (buf.includes("\n")) {
      const line = buf.slice(0, buf.indexOf("\n"));
      buf = buf.slice(buf.indexOf("\n") + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id) {
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p(msg); }
      } else {
        notifications.push(msg);
        if (msg.method === "log") process.stderr.write(`[${label} notify] ${msg.params.message}\n`);
      }
    }
  });
  child.on("exit", (c) => console.log(`[${label}] exit`, c));
  function call(method, params, timeout = 15000) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error("timeout " + method)); }, timeout);
      pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    });
  }
  return { child, call, notifications };
}

function fetchFirstChunk(url, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const req = request(url, { timeout }, (res) => {
      console.log("stream status", res.statusCode, res.headers["content-type"]);
      let total = 0;
      const timer = setTimeout(() => { req.destroy(); reject(new Error("no stream data")); }, timeout);
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total > 4) {
          clearTimeout(timer);
          req.destroy();
          resolve(total);
        }
      });
    });
    req.on("error", (e) => { if (e.code !== "ECONNRESET") reject(e); });
    req.end();
  });
}

const A = start(dataA, "A");
const B = start(dataB, "B");
const initA = await A.call("init", {});
console.log("A init", JSON.stringify(initA.result).slice(0, 500));
const initB = await B.call("init", {});
console.log("B init", JSON.stringify(initB.result).slice(0, 500));

const stA = await A.call("status");
const ctl = stA.result.control;
const portA = stA.result.service.listenPort;
console.log("A control", ctl, "port", portA);

const conn = await B.call("remote.connect", {
  host: "127.0.0.1",
  port: portA,
  code: ctl.code,
  authMode: "temp",
  password: ctl.tempPasswordFormatted,
});
console.log("connect", JSON.stringify(conn.result).slice(0, 900));
if (!conn.result?.ok) {
  console.log("FAIL connect");
} else {
  const s = conn.result.session;
  const bytes = await fetchFirstChunk(s.streamUrl);
  console.log("stream first bytes", bytes);
  const stB = await B.call("status");
  console.log("B active", JSON.stringify(stB.result.active));
  const inRes = await new Promise((resolve, reject) => {
    const req = request(s.inputUrl, { method: "POST" }, (res) => {
      let b = ""; res.on("data", (d) => b += d); res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ t: "mouse", action: "move", nx: 0.5, ny: 0.5 }));
  });
  console.log("input", inRes);
  const disc = await B.call("remote.disconnect", { sessionId: s.sessionId });
  console.log("disconnect", JSON.stringify(disc.result));
  await new Promise((r) => setTimeout(r, 300));
  const stAfter = await B.call("status");
  console.log("B active after disconnect", JSON.stringify(stAfter.result.active));
  if (stAfter.result.active) console.log("FAIL stale active after disconnect");

  // 模拟会话窗口被关闭、页面卸载 RPC 没送达：画面流断开后应自动清掉 active。
  const conn2 = await B.call("remote.connect", {
    host: "127.0.0.1",
    port: portA,
    code: ctl.code,
    authMode: "temp",
    password: ctl.tempPasswordFormatted,
  });
  if (conn2.result?.ok) {
    await fetchFirstChunk(conn2.result.session.streamUrl);
    console.log("viewer stream closed, waiting for no-viewer teardown");
    await new Promise((r) => setTimeout(r, 5200));
    const stStale = await B.call("status");
    console.log("B active after viewer close", JSON.stringify(stStale.result.active));
    if (stStale.result.active) console.log("FAIL stale active after viewer close");
  } else {
    console.log("FAIL reconnect for viewer-close test", JSON.stringify(conn2.result));
  }
}
await new Promise((r) => setTimeout(r, 800));
console.log("A notifications", A.notifications.filter(x => x.method !== "log").map(x => x.method + ":" + JSON.stringify(x.params).slice(0, 160)).slice(-8));
console.log("B notifications", B.notifications.filter(x => x.method !== "log").map(x => x.method + ":" + JSON.stringify(x.params).slice(0, 160)).slice(-8));
A.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
B.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
await new Promise((r) => setTimeout(r, 1000));
A.child.kill();
B.child.kill();
