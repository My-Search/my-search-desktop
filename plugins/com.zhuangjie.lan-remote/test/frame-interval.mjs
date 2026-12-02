/** 直接 TCP 连接，统计目标端发出的帧间隔与大小。仅开发期使用。 */
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../backend/config.mjs";
import { connectRemote, RemoteSession } from "../backend/client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const data = path.join(root, "test/.tmp-interval");
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });
const cfg = defaultConfig();
cfg.deviceName = "帧间隔被控端";
cfg.listenPort = 47951;
cfg.udpPort = 47950;
writeFileSync(path.join(data, "config.json"), JSON.stringify(cfg, null, 2));

const back = spawn(process.execPath, [path.join(root, "backend/index.mjs")], {
  cwd: path.join(root, "backend"),
  env: { ...process.env, MS_PLUGIN_DATA_DIR: data },
  stdio: ["pipe", "pipe", "pipe"],
});
back.stderr.on("data", (d) => process.stderr.write(d));
let buf = "";
const pending = new Map();
let id = 1;
back.stdout.on("data", (d) => {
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
  back.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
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

await call("init", {});
const st = await call("status");
const ctl = st.result.control;
const conn = await connectRemote({
  host: "127.0.0.1",
  port: st.result.service.listenPort,
  code: ctl.code,
  viewerId: cfg.deviceId,
  viewerName: "帧间隔查看器",
  authMode: "temp",
  password: ctl.tempPassword,
});
const session = new RemoteSession({
  socket: conn.socket,
  reader: conn.reader,
  key: conn.key,
  sendState: conn.sendState,
  ready: conn.ready,
  challenge: conn.challenge,
  viewerId: cfg.deviceId,
  viewerName: "帧间隔查看器",
  host: "127.0.0.1",
  port: st.result.service.listenPort,
});
let last = 0;
let count = 0;
let start = 0;
session.attach({
  onFrame: (f) => {
    count++;
    if (!start) start = f.ts;
    const delta = last ? f.ts - last : 0;
    last = f.ts;
    if (count <= 20 || count % 20 === 0) {
      console.log(`frame ${count} seq=${f.seq} ts=${f.ts} dt=${delta}ms xy=${f.x},${f.y} jpeg=${f.jpeg.length}`);
    }
    if (f.ts - start > 5000) {
      const fps = (count - 1) / ((f.ts - start) / 1000);
      console.log(`RESULT frames=${count} span=${f.ts - start}ms fps=${fps.toFixed(1)}`);
      session.close("done");
      setTimeout(() => {
        back.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
        back.kill();
        process.exit(0);
      }, 300);
    }
  },
  onClose: () => {},
});
setTimeout(() => {
  console.log("TIMEOUT");
  back.kill();
  process.exit(1);
}, 12000);
