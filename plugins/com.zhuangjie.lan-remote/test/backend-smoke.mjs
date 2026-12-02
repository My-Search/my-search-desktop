import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = "D:/code/my-search-desktop/plugins/com.zhuangjie.lan-remote";
const data = join(root, "test/.tmp-backend");
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });

const child = spawn(process.execPath, [join(root, "backend/index.mjs")], {
  cwd: join(root, "backend"),
  env: { ...process.env, MS_PLUGIN_DATA_DIR: data },
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write("[stderr] " + d.toString()));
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
    try { msg = JSON.parse(line); } catch { console.log("non-json", line); continue; }
    if (msg.id) {
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p(msg); }
    } else {
      console.log("notify", msg.method, JSON.stringify(msg.params).slice(0, 300));
    }
  }
});
child.on("exit", (c) => console.log("exit", c));

function call(method, params, timeout = 10000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error("timeout " + method)); }, timeout);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
  });
}

const init = await call("init", {});
console.log("init", JSON.stringify(init).slice(0, 800));
await new Promise((r) => setTimeout(r, 500));
const st = await call("status");
console.log("status", JSON.stringify(st).slice(0, 1200));
const set = await call("settings.set", { deviceName: "测试机A", rotateMinutes: 10, captureFps: 120 });
console.log("set", JSON.stringify(set).slice(0, 500));
const stFps = await call("status");
if (stFps.result.captureQuality.fps !== 120) throw new Error("captureFps 设置未生效");
console.log("captureFps set", stFps.result.captureQuality.fps);
const fixed = await call("password.setFixed", { password: "FixedPass123" });
console.log("fixed", JSON.stringify(fixed).slice(0, 400));
const temp = await call("password.rotateTemp");
console.log("temp", JSON.stringify(temp).slice(0, 400));
const st2 = await call("status");
console.log("control", JSON.stringify(st2.result.control));
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
await new Promise((r) => setTimeout(r, 800));
child.kill();
