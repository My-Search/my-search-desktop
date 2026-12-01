import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { defaultConfig } from "../backend/config.mjs";

const root = "D:/code/my-search-desktop/plugins/com.zhuangjie.lan-remote";
const dataA = join(root, "test/.tmp-disc-a");
const dataB = join(root, "test/.tmp-disc-b");
for (const d of [dataA, dataB]) { rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); }
const a = defaultConfig(); a.deviceName = "发现A"; a.listenPort = 45931; a.udpPort = 45930;
const b = defaultConfig(); b.deviceName = "发现B"; b.listenPort = 46931; b.udpPort = 45930;
writeFileSync(join(dataA, "config.json"), JSON.stringify(a, null, 2));
writeFileSync(join(dataB, "config.json"), JSON.stringify(b, null, 2));

function start(data, label) {
  const child = spawn(process.execPath, [join(root, "backend/index.mjs")], {
    cwd: join(root, "backend"),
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
  function call(method, params, timeout = 10000) {
    const n = id++;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(n); reject(new Error("timeout " + method)); }, timeout);
      pending.set(n, (m) => { clearTimeout(t); resolve(m); });
    });
  }
  return { child, call };
}

const A = start(dataA, "A");
const B = start(dataB, "B");
await A.call("init", {});
await B.call("init", {});
await B.call("peers.refresh");
await new Promise((r) => setTimeout(r, 2500));
const sa = await A.call("status");
const sb = await B.call("status");
console.log("A peers", sa.result.peers.map((p) => p.name));
console.log("B peers", sb.result.peers.map((p) => p.name));
if (!sa.result.peers.some((p) => p.name === "发现B")) throw new Error("A 未发现 B");
if (!sb.result.peers.some((p) => p.name === "发现A")) throw new Error("B 未发现 A");
console.log("PASS UDP 发现与在线状态");
A.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
B.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
await new Promise((r) => setTimeout(r, 600));
A.child.kill(); B.child.kill();
