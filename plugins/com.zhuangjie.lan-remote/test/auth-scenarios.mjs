import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { defaultConfig } from "../backend/config.mjs";

const root = "D:/code/my-search-desktop/plugins/com.zhuangjie.lan-remote";
const dataA = join(root, "test/.tmp-auth-a");
const dataB = join(root, "test/.tmp-auth-b");
for (const d of [dataA, dataB]) {
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
}
const cfgA = defaultConfig();
cfgA.deviceName = "被控端A";
cfgA.listenPort = 47931;
cfgA.udpPort = 47930;
const cfgB = defaultConfig();
cfgB.deviceName = "查看器B";
cfgB.listenPort = 48931;
cfgB.udpPort = 48930;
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
  child.stderr.on("data", (d) => {
    const s = d.toString().trim();
    if (s && !s.includes("helper:")) process.stderr.write(`[${label}] ${s}\n`);
  });
  let buf = "";
  const pending = new Map();
  let nextId = 1;
  child.stdout.on("data", (d) => {
    buf += d.toString();
    while (buf.includes("\n")) {
      const line = buf.slice(0, buf.indexOf("\n"));
      buf = buf.slice(buf.indexOf("\n") + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p(msg);
      }
    }
  });
  function call(method, params, timeout = 15000) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error("timeout " + method)); }, timeout);
      pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    });
  }
  return { child, call };
}

const A = start(dataA, "A");
const B = start(dataB, "B");
await A.call("init", {});
await B.call("init", {});
const stA = await A.call("status");
const portA = stA.result.service.listenPort;
const idA = stA.result.device.id;
const tempA = stA.result.control;

await A.call("password.setFixed", { password: "FixedPass123" });

console.log("1) 固定密码认证");
let r = await B.call("remote.connect", {
  host: "127.0.0.1", port: portA, code: tempA.code, authMode: "fixed", password: "FixedPass123",
});
console.log("fixed connect", r.result.ok, r.result.code || "");
if (!r.result.ok) throw new Error("固定密码连接失败");
await B.call("remote.disconnect", {});

console.log("2) 固定密码历史免密重连（DPAPI 凭据）");
const stB = await B.call("status");
const hist = stB.result.history.find((h) => h.id === idA);
console.log("history", hist && { id: hist.id, authMode: hist.authMode, online: hist.online });
if (!hist || hist.authMode !== "fixed") throw new Error("历史没记录固定密码");
r = await B.call("remote.connect", { peerId: idA });
console.log("one-click", r.result.ok, r.result.code || "", r.result.message || "");
if (!r.result.ok) throw new Error("固定密码免密重连失败：" + (r.result.code || r.result.message));
await B.call("remote.disconnect", {});

console.log("3) 临时密码 + 轮换后的旧 epoch 提示");
let current = (await A.call("status")).result.control;
r = await B.call("remote.connect", {
  host: "127.0.0.1", port: portA, code: current.code, authMode: "temp", password: current.tempPassword,
});
console.log("temp connect", r.result.ok, r.result.code || "");
if (!r.result.ok) throw new Error("临时密码连接失败：" + (r.result.code || r.result.message));
await B.call("remote.disconnect", {});

console.log("3a) 临时密码历史免密重连（未轮换时应一键连上）");
r = await B.call("remote.connect", { peerId: idA });
console.log("temp one-click", r.result.ok, r.result.code || "");
if (!r.result.ok) throw new Error("临时密码未轮换时免密重连失败：" + (r.result.code || r.result.message));
await B.call("remote.disconnect", {});

await A.call("password.rotateTemp");
r = await B.call("remote.connect", { peerId: idA });
console.log("stale one-click", r.result.ok, r.result.code, r.result.message);
if (r.result.code !== "E_PASSWORD_STALE") throw new Error("未返回 E_PASSWORD_STALE");
const newTemp = (await A.call("status")).result.control;
r = await B.call("remote.connect", {
  peerId: idA, code: newTemp.code, authMode: "temp", password: newTemp.tempPassword, passwordEpoch: 0,
});
console.log("new temp", r.result.ok, r.result.code || "");
if (!r.result.ok) throw new Error("新临时密码连接失败");
await B.call("remote.disconnect", {});

console.log("4) 错误密码");
r = await B.call("remote.connect", {
  host: "127.0.0.1", port: portA, code: newTemp.code, authMode: "temp", password: "WRONG123",
});
console.log("bad", r.result.ok, r.result.code);
if (r.result.code !== "E_BAD_PASSWORD") throw new Error("未返回 E_BAD_PASSWORD");

console.log("PASS 固定密码、DPAPI 免密重连、临时密码轮换、错误密码");
A.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
B.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
await new Promise((r2) => setTimeout(r2, 800));
A.child.kill();
B.child.kill();
