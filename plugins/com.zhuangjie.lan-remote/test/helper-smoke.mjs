import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const exe = path.resolve("native/target/release/ms-remote-agent.exe");
const child = spawn(exe, [], { stdio: ["pipe", "pipe", "pipe"] });

let buf = Buffer.alloc(0);
let got = false;
const t0 = Date.now();

child.stderr.on("data", (d) => process.stderr.write(d));

child.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const total = buf.readUInt32LE(0);
    if (buf.length < 4 + total) break;
    const body = buf.subarray(4, 4 + total);
    buf = buf.subarray(4 + total);
    const type = body[0];
    if (type === 1) {
      const msg = JSON.parse(body.subarray(1).toString("utf8"));
      console.log("json:", JSON.stringify(msg).slice(0, 300));
    } else if (type === 2) {
      const seq = body.readUInt32LE(1);
      const ts = Number(body.readBigUInt64LE(5));
      const w = body.readUInt32LE(13);
      const h = body.readUInt32LE(17);
      const cx = body.readInt32LE(21);
      const cy = body.readInt32LE(25);
      const vis = body[29];
      const x = body.readUInt32LE(30);
      const y = body.readUInt32LE(34);
      const len = body.readUInt32LE(38);
      const jpeg = body.subarray(42, 42 + len);
      console.log(`frame seq=${seq} ${w}x${h} @${x},${y} cursor=${cx},${cy},${vis} bytes=${len} dt=${Date.now() - t0}ms`);
      if (!got) {
        writeFileSync(path.resolve("test/helper-frame.jpg"), jpeg);
        console.log("saved test/helper-frame.jpg");
        got = true;
        child.stdin.write(JSON.stringify({ id: 4, cmd: "capture.stop" }) + "\n");
        setTimeout(() => child.stdin.write(JSON.stringify({ id: 5, cmd: "shutdown" }) + "\n"), 300);
      }
    }
  }
});

child.on("exit", (code) => console.log("exit", code));

child.stdin.write(JSON.stringify({ id: 1, cmd: "hello" }) + "\n");
setTimeout(() => {
  child.stdin.write(JSON.stringify({ id: 2, cmd: "capture.start", params: { maxW: 1280, quality: 60, fps: 10 } }) + "\n");
}, 300);

setTimeout(() => {
  console.log("timeout");
  child.kill();
}, 6000);
