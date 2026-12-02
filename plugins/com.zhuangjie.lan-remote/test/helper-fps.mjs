import { spawn } from "node:child_process";
import path from "node:path";

const maxW = Number(process.env.LR_MAXW || 1600);
const quality = Number(process.env.LR_QUALITY || 80);
const fps = Number(process.env.LR_FPS || 30);
const cursor = process.env.LR_CURSOR !== "0";
const limit = Number(process.env.LR_FRAMES || 8);
const exe = path.resolve(process.env.LR_HELPER || "native/target/release/ms-remote-agent.exe");
const child = spawn(exe, [], { stdio: ["pipe", "pipe", "pipe"] });
let buf = Buffer.alloc(0);
const t0 = Date.now();
let frames = 0;

child.stderr.on("data", (d) => process.stderr.write(d));
child.stdout.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const total = buf.readUInt32LE(0);
    if (buf.length < 4 + total) break;
    const body = buf.subarray(4, 4 + total);
    buf = buf.subarray(4 + total);
    if (body[0] === 1) {
      const msg = JSON.parse(body.subarray(1).toString("utf8"));
      if (msg.id === 2) console.log("capture.start", JSON.stringify(msg));
      if (msg.event) console.log("event:", msg.event, msg.message || "");
    } else if (body[0] === 2) {
      const seq = body.readUInt32LE(1);
      const w = body.readUInt32LE(13);
      const h = body.readUInt32LE(17);
      const x = body.readUInt32LE(30);
      const y = body.readUInt32LE(34);
      const len = body.readUInt32LE(38);
      frames++;
      console.log(`frame ${seq} ${w}x${h} @${x},${y} ${len}B dt=${Date.now() - t0}ms`);
      if (frames >= limit) {
        child.stdin.write(JSON.stringify({ id: 4, cmd: "capture.stop" }) + "\n");
        setTimeout(() => child.stdin.write(JSON.stringify({ id: 5, cmd: "shutdown" }) + "\n"), 200);
      }
    }
  }
});
child.on("exit", (code) => console.log("exit", code));
child.stdin.write(JSON.stringify({ id: 1, cmd: "hello" }) + "\n");
setTimeout(() => {
  child.stdin.write(JSON.stringify({ id: 2, cmd: "capture.start", params: { maxW, quality, fps, cursor } }) + "\n");
}, 300);
setTimeout(() => {
  console.log("timeout");
  child.kill();
}, 12000);
