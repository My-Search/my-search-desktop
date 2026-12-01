import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = process.env.LR_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), "..");
const data = join(tmpdir(), "lan-remote-bundled-test");
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });

const child = spawn(join(root, "backend/ms-remote-backend.exe"), [], {
  cwd: root,
  env: { ...process.env, PATH: "C:\\Windows\\System32", MS_PLUGIN_DATA_DIR: data },
  stdio: ["pipe", "pipe", "pipe"],
});
let buf = "";
let resolved = false;
child.stdout.on("data", (d) => {
  buf += d.toString();
  while (buf.includes("\n")) {
    const line = buf.slice(0, buf.indexOf("\n"));
    buf = buf.slice(buf.indexOf("\n") + 1);
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        resolved = true;
        console.log("initResult", JSON.stringify(msg.result).slice(0, 500));
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
        setTimeout(() => child.kill(), 600);
      }
    } catch {}
  }
});
child.stderr.on("data", (d) => process.stderr.write("[stderr] " + d.toString()));
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "init", params: {} }) + "\n");
setTimeout(() => {
  if (!resolved) {
    console.error("NO_INIT_RESPONSE");
    child.kill();
    process.exit(1);
  }
}, 12000);
