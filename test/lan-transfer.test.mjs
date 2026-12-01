/**
 * 局域网互传插件测试。
 *
 * 覆盖：
 *   1. 路径安全（绝对路径 / `..` / Windows 保留名 / 非法字符）；
 *   2. 分块 AES-256-GCM 往返、长度计算、篡改拒绝；
 *   3. 真实双后端端到端：明文传输（单文件 + 文件夹 + 空文件）；
 *   4. 加密传输（两端同一口令）；
 *   5. 口令不一致时的可读失败。
 *
 * 用法: node test/lan-transfer.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = (() => {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..");
})();
const pluginDir = join(root, "plugins", "com.zhuangjie.lan-transfer");
const backendDir = join(pluginDir, "backend");
const backendModule = (name) => pathToFileURL(join(backendDir, name)).href;

const {
  sanitizeRelPath,
  canonicalRequest,
  blobPath,
  buildBeacon,
  parseBeacon,
} = await import(backendModule("protocol.mjs"));
const { encryptedSize, deriveTransferKeys, makeEncryptStream, makeDecryptStream, newSaltB64, newBaseNonceB64 } =
  await import(backendModule("crypto.mjs"));

let pass = 0;
let fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) {
    pass++;
    console.log("PASS ", name, extra ? `— ${extra}` : "");
  } else {
    fail++;
    console.log("FAIL ", name, extra ? `— ${extra}` : "");
  }
};
const throws = (fn, re, name) => {
  try {
    fn();
    check(name, false, "未抛错");
  } catch (e) {
    check(name, re.test(String(e?.message || e)), String(e?.message || e));
  }
};

/* ======================= 1. 路径安全 ======================= */

throws(() => sanitizeRelPath("../secret.txt"), /上级目录/, "拒绝 ../ 路径");
throws(() => sanitizeRelPath("/etc/passwd"), /绝对路径/, "拒绝 Unix 绝对路径");
throws(() => sanitizeRelPath("C:\\Windows\\win.ini"), /绝对路径/, "拒绝 Windows 绝对路径");
throws(() => sanitizeRelPath("dir/../../x"), /上级目录/, "拒绝夹在中间的 ..");
throws(() => sanitizeRelPath("CON.txt"), /保留名/, "拒绝 Windows 保留名");
throws(() => sanitizeRelPath("a:b.txt"), /绝对路径|不支持的字符/, "拒绝冒号");
throws(() => sanitizeRelPath("a/b\u0000c"), /控制字符/, "拒绝控制字符");
check("接受正常相对路径", sanitizeRelPath("文档/说明 1.txt") === "文档/说明 1.txt");
check("反斜杠归一化", sanitizeRelPath("a\\b\\c.txt") === "a/b/c.txt");
check("去掉空段", sanitizeRelPath("a//b.txt") === "a/b.txt");
check("canonical 字段顺序稳定", canonicalRequest("blob", "/v1/blob?tid=abc&idx=0", 1, "n", {
  transferId: "abc",
  idx: 0,
  size: 10,
  name: "a.txt",
}) === "lt1\nblob\n/v1/blob?tid=abc&idx=0\n1\nn\n\nabc\n0\n10\na.txt");
check("blobPath 可被接收端原样匹配", blobPath("abc", 2).startsWith("/v1/blob?tid=abc&idx=2"));

{
  const raw = buildBeacon({ id: "a1b2c3d4e5f60718", name: "书房电脑", port: 45921, enc: true, version: "1.0.0", os: "win32", query: true });
  const parsed = parseBeacon(raw);
  check("发现报文可往返", parsed && parsed.id === "a1b2c3d4e5f60718" && parsed.port === 45921 && parsed.enc === true && parsed.query === true);
  check("非本协议报文被丢弃", parseBeacon(JSON.stringify({ hello: "world" })) === null);
  check("坏 JSON 被丢弃", parseBeacon("{oops") === null);
  check("非法端口被丢弃", parseBeacon(buildBeacon({ id: "a1b2c3d4e5f60718", name: "x", port: 0 })) === null);
}

/* ======================= 2. 加密往返 ======================= */

{
  const data = Buffer.from("局域网加密测试 " + "x".repeat(2_500_000));
  const salt = newSaltB64();
  const baseNonce = newBaseNonceB64();
  const keys = await deriveTransferKeys("test-pass-123", salt);
  const encChunks = [];
  await pipeline(
    Readable.from(data),
    makeEncryptStream({ dataKey: keys.dataKey, transferId: "abcdefabcdefabcdef", idx: 0, baseNonce }),
    new Writable({ write(c, _e, cb) { encChunks.push(c); cb(); } })
  );
  const enc = Buffer.concat(encChunks);
  check("加密长度与公式一致", enc.length === encryptedSize(data.length), `${enc.length} vs ${encryptedSize(data.length)}`);
  const decChunks = [];
  await pipeline(
    Readable.from(enc),
    makeDecryptStream({ dataKey: keys.dataKey, transferId: "abcdefabcdefabcdef", idx: 0, baseNonce }),
    new Writable({ write(c, _e, cb) { decChunks.push(c); cb(); } })
  );
  const dec = Buffer.concat(decChunks);
  check("加密往返内容一致", dec.equals(data));

  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0xff;
  let failed = false;
  try {
    await pipeline(
      Readable.from(tampered),
      makeDecryptStream({ dataKey: keys.dataKey, transferId: "abcdefabcdefabcdef", idx: 0, baseNonce }),
      new Writable({ write(c, _e, cb) { cb(); } })
    );
  } catch {
    failed = true;
  }
  check("篡改密文被 GCM 拒绝", failed);

  let wrongKeyFailed = false;
  try {
    await pipeline(
      Readable.from(enc),
      makeDecryptStream({
        dataKey: (await deriveTransferKeys("other-pass-123", salt)).dataKey,
        transferId: "abcdefabcdefabcdef",
        idx: 0,
        baseNonce,
      }),
      new Writable({ write(c, _e, cb) { cb(); } })
    );
  } catch {
    wrongKeyFailed = true;
  }
  check("错误口令无法解密", wrongKeyFailed);
}

/* ======================= 双后端工具 ======================= */

class Backend {
  constructor(label, dataDir, config) {
    this.label = label;
    this.dataDir = dataDir;
    this.config = config;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.listeners = new Set();
    this.stderr = [];
    this.proc = null;
    this.rl = null;
  }

  async start() {
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(join(this.dataDir, "config.json"), JSON.stringify(this.config, null, 2));
    this.proc = spawn(process.execPath, [join(backendDir, "index.mjs")], {
      cwd: pluginDir,
      env: {
        ...process.env,
        MS_PLUGIN_PROTOCOL: "1",
        MS_PLUGIN_ID: "com.zhuangjie.lan-transfer",
        MS_PLUGIN_DATA_DIR: this.dataDir,
        MS_PLUGIN_HOST_VERSION: "test",
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.rl = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.onLine(line));
    this.proc.stderr.on("data", (buf) => {
      const text = String(buf);
      for (const line of text.split(/\r?\n/)) if (line.trim()) this.stderr.push(line);
      if (this.stderr.length > 200) this.stderr.shift();
    });
    this.proc.on("exit", () => {
      for (const { reject } of this.pending.values()) reject(new Error(`${this.label} 进程已退出`));
      this.pending.clear();
    });
    await this.call("init", { apiVersion: 1, pluginId: "com.zhuangjie.lan-transfer", dataDir: this.dataDir }, 15000);
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id != null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || "后台返回错误"));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "log") return;
    this.notifications.push({ method: msg.method, params: msg.params });
    for (const fn of [...this.listeners]) fn(msg.method, msg.params);
  }

  call(method, params = {}, timeoutMs = 30000) {
    if (!this.proc || this.proc.exitCode != null) return Promise.reject(new Error(`${this.label} 未运行`));
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    this.proc.stdin.write(line + "\n");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.label} 调用 ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  waitFor(method, predicate, timeoutMs = 60000, fresh = false) {
    const hit = fresh ? null : this.notifications.find((n) => n.method === method && predicate(n.params));
    if (hit) return Promise.resolve(hit.params);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(fn);
        reject(new Error(`${this.label} 等待通知 ${method} 超时`));
      }, timeoutMs);
      const fn = (m, p) => {
        if (m !== method || !predicate(p)) return;
        clearTimeout(timer);
        this.listeners.delete(fn);
        resolve(p);
      };
      this.listeners.add(fn);
    });
  }

  async stop() {
    if (!this.proc || this.proc.exitCode != null) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "deactivate" }) + "\n");
    } catch {
      /* ignore */
    }
    const exited = new Promise((resolve) => this.proc.once("exit", resolve));
    const timeout = new Promise((resolve) => setTimeout(resolve, 3000));
    await Promise.race([exited, timeout]);
    if (this.proc.exitCode == null) {
      try {
        this.proc.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

function walkFiles(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walkFiles(abs, base, out);
    else out.push(relative(base, abs).replace(/\\/g, "/"));
  }
  return out;
}

function freshDeviceId() {
  return Buffer.from(String(Date.now()) + Math.random()).toString("hex").slice(0, 16);
}

/* ======================= 3. 端到端 ======================= */

const tempRoot = mkdtempSync(join(tmpdir(), "lt-e2e-"));
const backends = [];
let failedHard = false;

try {
  const aData = join(tempRoot, "a-data");
  const bData = join(tempRoot, "b-data");
  const aInbox = join(tempRoot, "a-inbox");
  const bInbox = join(tempRoot, "b-inbox");
  mkdirSync(aInbox, { recursive: true });
  mkdirSync(bInbox, { recursive: true });

  const baseConfig = (name, inbox) => ({
    deviceId: freshDeviceId(),
    deviceName: name,
    serviceEnabled: true,
    httpPort: 0,
    udpPort: 45920,
    discovery: false,
    encryption: false,
    passphrase: "",
    receivePolicy: "all",
    receiveDir: inbox,
    trusted: [],
    manualPeers: [],
  });

  const a = new Backend("A", aData, baseConfig("测试设备A", aInbox));
  const b = new Backend("B", bData, baseConfig("测试设备B", bInbox));
  backends.push(a, b);
  await a.start();
  await b.start();

  const aStatus = await a.call("status");
  const aPort = aStatus.service.httpPort;
  check("接收端 HTTP 端口已分配", Number.isInteger(aPort) && aPort > 0, String(aPort));

  const added = await b.call("peers.add", { address: "127.0.0.1", port: aPort });
  check("手动添加设备成功", Boolean(added.peer?.id), added.peer?.name || "");

  const helloFile = join(tempRoot, "hello.txt");
  const helloText = "来自 B 的问候：局域网互传测试\n";
  writeFileSync(helloFile, helloText, "utf8");

  const folder = join(tempRoot, "资料");
  mkdirSync(join(folder, "子目录"), { recursive: true });
  writeFileSync(join(folder, "说明.txt"), "目录里的文件", "utf8");
  writeFileSync(join(folder, "子目录", "空文件.bin"), Buffer.alloc(0));

  const aDone = a.waitFor("transfer", (p) => p.direction === "in" && p.phase === "done", 60000, true);
  const bDone = b.waitFor("transfer", (p) => p.direction === "out" && p.phase === "done", 60000, true);
  await b.call("send", { peerId: added.peer.id, paths: [helloFile, folder] });
  const [aDoneEvent] = await Promise.all([aDone, bDone]);

  check("明文：接收端报告完成", Boolean(aDoneEvent.savedTo), aDoneEvent.savedTo || "");
  const savedRoot = aDoneEvent.savedTo;
  const receivedFiles = walkFiles(savedRoot);
  check("明文：单文件落到接收目录", receivedFiles.includes("hello.txt"), receivedFiles.join(", "));
  check("明文：文件夹结构保留", receivedFiles.includes("资料/说明.txt") && receivedFiles.includes("资料/子目录/空文件.bin"));
  check("明文：内容一致", readFileSync(join(savedRoot, "hello.txt"), "utf8") === helloText);

  const aHistory = await a.call("history.list");
  check("明文：历史记录写入", aHistory.history.some((h) => h.direction === "in" && h.status === "done"));

  /* ---------- 每次确认策略 ---------- */
  await a.call("settings.set", { receivePolicy: "ask" });
  const offerWait = a.waitFor("offer", (p) => Boolean(p?.id), 30000, true);
  await b.call("send", { peerId: added.peer.id, paths: [helloFile] });
  const offer = await offerWait;
  check("每次确认：接收端收到待确认请求", offer.peer?.name === "测试设备B" && offer.files?.length === 1, JSON.stringify({ peer: offer.peer, files: offer.files }));
  const aDoneAsk = a.waitFor("transfer", (p) => p.direction === "in" && p.phase === "done", 60000, true);
  await a.call("respond", { transferId: offer.id, accept: true, trust: true });
  const askDone = await aDoneAsk;
  check("每次确认：确认后可以完成接收", Boolean(askDone.savedTo), askDone.savedTo || "");
  const aTrusted = await a.call("status");
  check("每次确认：接收并信任会写入信任列表", (aTrusted.trusted || []).some((t) => t.id === offer.peer?.id), offer.peer?.id || "");
  check("明文：单文件直接落在接收目录根", readFileSync(join(askDone.savedTo, "hello.txt"), "utf8") === helloText);
  await a.call("settings.set", { receivePolicy: "all" });

  const aDoneCollision = a.waitFor("transfer", (p) => p.direction === "in" && p.phase === "done", 60000, true);
  const bDoneCollision = b.waitFor("transfer", (p) => p.direction === "out" && p.phase === "done", 60000, true);
  await b.call("send", { peerId: added.peer.id, paths: [helloFile] });
  const [collisionEvent] = await Promise.all([aDoneCollision, bDoneCollision]);
  check("同名文件自动加 (1)", existsSync(join(collisionEvent.savedTo, "hello (1).txt")));

  /* ---------- 加密 ---------- */
  await a.call("settings.set", { encryption: true, passphrase: "shared-pass-123" });
  await b.call("settings.set", { encryption: true, passphrase: "shared-pass-123" });
  const reAdded = await b.call("peers.add", { address: "127.0.0.1", port: aPort });
  check("加密：对端标记为已加密", reAdded.peer?.enc === true);

  const secretFile = join(tempRoot, "secret.txt");
  const secretText = "这是加密传输的内容 " + "z".repeat(200000);
  writeFileSync(secretFile, secretText, "utf8");

  const aDoneEnc = a.waitFor("transfer", (p) => p.direction === "in" && p.phase === "done", 60000, true);
  const bDoneEnc = b.waitFor("transfer", (p) => p.direction === "out" && p.phase === "done", 60000, true);
  await b.call("send", { peerId: reAdded.peer.id, paths: [secretFile] });
  const [aEncEvent] = await Promise.all([aDoneEnc, bDoneEnc]);
  check(
    "加密：接收内容与原文一致",
    readFileSync(join(aEncEvent.savedTo, "secret.txt"), "utf8") === secretText
  );

  const emptyEncFile = join(tempRoot, "empty-encrypted.bin");
  writeFileSync(emptyEncFile, Buffer.alloc(0));
  const aDoneEmpty = a.waitFor("transfer", (p) => p.direction === "in" && p.phase === "done", 60000, true);
  const bDoneEmpty = b.waitFor("transfer", (p) => p.direction === "out" && p.phase === "done", 60000, true);
  await b.call("send", { peerId: reAdded.peer.id, paths: [emptyEncFile] });
  const [aEmptyEvent] = await Promise.all([aDoneEmpty, bDoneEmpty]);
  const emptyTarget = join(aEmptyEvent.savedTo, "empty-encrypted.bin");
  check("加密：零字节文件也能传", statSync(emptyTarget).isFile() && statSync(emptyTarget).size === 0);

  /* ---------- 口令不一致 ---------- */
  await b.call("settings.set", { passphrase: "wrong-pass-999" });
  await b.call("peers.add", { address: "127.0.0.1", port: aPort });
  const bFail = b.waitFor(
    "transfer",
    (p) => p.direction === "out" && (p.phase === "failed" || p.phase === "canceled"),
    30000,
    true
  );
  await b.call("send", { peerId: reAdded.peer.id, paths: [secretFile] });
  const failure = await bFail;
  check("口令不一致：发送失败且提示口令", failure.phase === "failed" && /口令/.test(failure.error || ""), failure.error || "");
} catch (e) {
  failedHard = true;
  console.log("FAIL  端到端流程异常 —", e?.stack || e);
  for (const bk of backends) {
    console.log(`\n[${bk.label}] 最近通知：`);
    for (const n of bk.notifications.slice(-8)) console.log("  ", n.method, JSON.stringify(n.params)?.slice(0, 400));
    console.log(`[${bk.label}] stderr：`);
    for (const line of bk.stderr.slice(-10)) console.log("  ", line);
  }
} finally {
  for (const b of backends) await b.stop().catch(() => {});
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows 上偶发占用，忽略 */
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0 || failedHard) process.exit(1);
