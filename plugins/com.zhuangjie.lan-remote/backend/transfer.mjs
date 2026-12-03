/**
 * 文件传输：拖拽/选择本地文件 → 经加密控制通道送到被控端并落盘。
 *
 * 只有查看器 → 被控端一个方向（拖进远控窗口 = 上传到对方）。
 * 大文件不在内存里整块拼装：发送端按 96KB 分块、最多 2 块在途（等对方 ack），
 * 接收端串行写盘后再 ack，天然形成背压，内存占用恒定在几百 KB。
 */
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { randomBytes } from "node:crypto";

/** 单块原始字节数；base64 后约 128KB，既能跑满局域网又不至于让帧/输入排太久。 */
const CHUNK_BYTES = 96 * 1024;
/** 同时在途的块数。 */
const CHUNK_WINDOW = 2;
/** 单个文件上限：2GiB（再大就该用专业传输工具了）。 */
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** 一次最多拖多少个文件。 */
const MAX_FILES = 50;
/** 等对方 ack / 回执的超时。 */
const ACK_TIMEOUT_MS = 15000;
const END_TIMEOUT_MS = 30000;

const BAD_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;
const RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/** 被控端接收目录：优先「下载」，没有就退到用户目录。 */
export function receiveDir() {
  return join(homedir(), "Downloads", "局域网远控接收");
}

/** 用户可能想放文件的常用位置。 */
export function commonDirs() {
  const home = homedir();
  return [
    { name: "下载 · 局域网远控接收", path: receiveDir() },
    { name: "下载", path: join(home, "Downloads") },
    { name: "桌面", path: join(home, "Desktop") },
    { name: "文档", path: join(home, "Documents") },
  ];
}

/**
 * 列远端目录（只列文件夹）。
 * path 为空时返回盘符 + 常用目录，供选择器做起点。
 */
export async function listDirs(rawPath) {
  const raw = String(rawPath || "").trim();
  if (!raw) {
    const roots = [];
    for (let c = 65; c <= 90; c++) {
      const drive = `${String.fromCharCode(c)}:\\`;
      try {
        await stat(drive);
        roots.push({ name: drive.slice(0, 2), path: drive });
      } catch {
        /* 不存在的盘符跳过 */
      }
    }
    return { path: "", parent: null, dirs: [], roots, common: commonDirs() };
  }
  const target = raw;
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch (e) {
    const err = new Error(e?.code === "EACCES" ? "对方没有权限访问这个目录" : "对方找不到这个目录");
    err.code = e?.code || "E_FS";
    throw err;
  }
  const dirs = entries
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, path: join(target, d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
    .slice(0, 500);
  return { path: target, parent: dirname(target), dirs, roots: [], common: commonDirs() };
}

/** 校验并创建上传目标目录；空值回落到默认接收目录。 */
export async function ensureDir(rawDir) {
  const raw = String(rawDir || "").trim();
  const target = raw || receiveDir();
  if (raw && !/^[a-zA-Z]:[\\/]/.test(raw) && !raw.startsWith("\\\\")) {
    throw Object.assign(new Error("保存位置必须是绝对路径"), { code: "E_BAD_DIR" });
  }
  await mkdir(target, { recursive: true });
  return target;
}

/** 清洗文件名：去掉路径分隔符/控制字符/Windows 保留名，限制长度。 */
export function safeFileName(raw, fallback = "未命名文件") {
  let name = String(raw ?? "").split(/[\\/]/).pop() || "";
  name = name.replace(BAD_NAME_CHARS, "").trim();
  name = name.replace(/[. ]+$/, "");
  if (!name) name = fallback;
  const ext = extname(name).slice(0, 20);
  const stem = name.slice(0, Math.max(1, name.length - ext.length)).slice(0, 120);
  let out = (stem + ext) || fallback;
  if (RESERVED_NAMES.has(out.toLowerCase())) out = `_${out}`;
  return out.slice(0, 160);
}

/** 同名文件自动加 (1)(2)…，绝不覆盖对方已有文件。 */
async function uniquePath(dir, name) {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 500; i++) {
    const candidate = join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    try {
      await stat(candidate);
      continue;
    } catch {
      return candidate;
    }
  }
  return join(dir, `${randomBytes(4).toString("hex")}-${name}`);
}

/**
 * 接收端：被控端每路会话一个实例。
 * 只认 file-begin / file-chunk / file-end，全部落进 receiveDir()。
 */
export class FileReceiver {
  constructor({ notify, log, dir }) {
    this.notify = notify || (() => {});
    this.log = log || (() => {});
    this.dir = dir || receiveDir();
    this.active = new Map();
    // 所有写盘串成一条链，保证分块按序落盘且内存可控。
    this.chain = Promise.resolve();
  }

  isFileMessage(t) {
    return t === "file-begin" || t === "file-chunk" || t === "file-end" || t === "file-abort";
  }

  async handle(session, data) {
    if (!data || typeof data.id !== "string" || !/^[a-zA-Z0-9]{4,40}$/.test(data.id)) return;
    if (data.t === "file-begin") {
      await this.begin(session, data);
      return;
    }
    const entry = this.active.get(data.id);
    if (!entry) return;
    if (data.t === "file-chunk") {
      this.chain = this.chain.then(() => this.writeChunk(session, entry, data)).catch(() => {});
      return;
    }
    if (data.t === "file-end") {
      this.chain = this.chain.then(() => this.finish(session, entry, data)).catch(() => {});
      return;
    }
    if (data.t === "file-abort") {
      this.chain = this.chain.then(() => this.abort(entry, data.reason)).catch(() => {});
    }
  }

  async begin(session, data) {
    const id = data.id;
    const name = safeFileName(data.name);
    const size = Number(data.size) || 0;
    if (size <= 0 || size > MAX_FILE_BYTES) {
      session.sendJson({ t: "file-ready", id, ok: false, message: "文件大小不合法" });
      return;
    }
    try {
      // 查看器可以指定远端保存目录；非法或建不出来就回落到默认接收目录。
      let targetDir = this.dir;
      if (typeof data.dir === "string" && data.dir.trim()) {
        try {
          targetDir = await ensureDir(data.dir);
        } catch {
          targetDir = this.dir;
        }
      }
      await mkdir(targetDir, { recursive: true });
      const target = await uniquePath(targetDir, name);
      const part = `${target}.lrpart`;
      const stream = createWriteStream(part);
      const entry = { id, name, size, received: 0, target, part, stream, closed: false, timer: null, dir: targetDir };
      entry.timer = setTimeout(() => {
        this.log("warn", `接收文件超时：${name}`);
        void this.abort(entry, "传输超时");
      }, 120000);
      entry.timer.unref?.();
      this.active.set(id, entry);
      session.sendJson({ t: "file-ready", id, ok: true, name });
    } catch (e) {
      session.sendJson({ t: "file-ready", id, ok: false, message: e?.message || "无法创建接收文件" });
    }
  }

  async writeChunk(session, entry, data) {
    if (entry.closed) return;
    const seq = Number(data.seq) || 0;
    let buf;
    try {
      buf = Buffer.from(String(data.data || ""), "base64");
    } catch {
      await this.abort(entry, "分块解码失败");
      return;
    }
    if (!buf.length) {
      session.sendJson({ t: "file-ack", id: entry.id, seq });
      return;
    }
    if (entry.received + buf.length > entry.size) {
      await this.abort(entry, "收到的数据超过文件大小");
      return;
    }
    await new Promise((resolve) => entry.stream.write(buf, resolve));
    entry.received += buf.length;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.timer = setTimeout(() => {
      this.log("warn", `接收文件超时：${entry.name}`);
      void this.abort(entry, "传输超时");
    }, 120000);
    entry.timer.unref?.();
    session.sendJson({ t: "file-ack", id: entry.id, seq });
  }

  async finish(session, entry, data) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.active.delete(entry.id);
    await new Promise((resolve) => entry.stream.end(resolve));
    if (entry.received !== entry.size) {
      await unlink(entry.part).catch(() => {});
      session.sendJson({
        t: "file-done",
        id: entry.id,
        ok: false,
        message: `文件不完整（${entry.received}/${entry.size} 字节）`,
      });
      return;
    }
    try {
      await rename(entry.part, entry.target);
      session.sendJson({ t: "file-done", id: entry.id, ok: true, path: entry.target, name: entry.name, dir: entry.dir });
      this.notify("file-received", { name: entry.name, path: entry.target, size: entry.size });
      this.log("info", `已接收文件：${entry.target}`);
    } catch (e) {
      await unlink(entry.part).catch(() => {});
      session.sendJson({ t: "file-done", id: entry.id, ok: false, message: e?.message || "写入失败" });
    }
  }

  async abort(entry, reason) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.active.delete(entry.id);
    try {
      entry.stream.destroy();
    } catch {
      /* ignore */
    }
    await unlink(entry.part).catch(() => {});
    this.log("warn", `文件接收中止：${entry.name}（${reason}）`);
  }

  dispose() {
    for (const entry of [...this.active.values()]) {
      entry.closed = true;
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.stream.destroy();
      } catch {
        /* ignore */
      }
      void unlink(entry.part).catch(() => {});
    }
    this.active.clear();
  }
}

/**
 * 发送端：把本地路径列表推给对端。
 * 先同步校验（存在性/大小/数量），通过后才返回；真正发送在后台进行，
 * 进度通过 onProgress 回调（UI 再转成通知）。
 */
export async function startFileBatch({ session, paths, dir, onProgress, log }) {
  const remoteDir = String(dir || "").trim();
  const list = Array.isArray(paths) ? paths.map((p) => String(p || "")).filter(Boolean) : [];
  if (!list.length) throw Object.assign(new Error("没有可发送的文件"), { code: "E_NO_FILE" });
  if (list.length > MAX_FILES) {
    throw Object.assign(new Error(`一次最多发送 ${MAX_FILES} 个文件`), { code: "E_TOO_MANY_FILES" });
  }
  const files = [];
  for (const p of list) {
    let info;
    try {
      info = await stat(p);
    } catch {
      throw Object.assign(new Error(`文件不存在：${basename(p)}`), { code: "E_NO_FILE" });
    }
    if (!info.isFile()) {
      throw Object.assign(new Error(`只能发送文件：${basename(p)}`), { code: "E_NOT_FILE" });
    }
    if (info.size <= 0) {
      throw Object.assign(new Error(`空文件不支持：${basename(p)}`), { code: "E_EMPTY_FILE" });
    }
    if (info.size > MAX_FILE_BYTES) {
      throw Object.assign(new Error(`文件超过 2GB：${basename(p)}`), { code: "E_TOO_LARGE" });
    }
    files.push({ path: p, name: basename(p), size: info.size });
  }
  const batchId = randomBytes(4).toString("hex");
  const report = (index, file, extra) => {
    try {
      onProgress && onProgress({ batchId, index, count: files.length, name: file.name, size: file.size, ...extra });
    } catch {
      /* 回调异常不能影响传输 */
    }
  };
  void (async () => {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!session || session.closed) {
        report(i, file, { state: "failed", message: "会话已断开" });
        return;
      }
      report(i, file, { state: "sending", sent: 0 });
      try {
        const remotePath = await sendOne(session, file, remoteDir, (sent) => report(i, file, { state: "sending", sent }));
        report(i, file, { state: "done", sent: file.size, path: remotePath });
      } catch (e) {
        log?.("warn", `发送文件失败 ${file.name}: ${e?.message || e}`);
        report(i, file, { state: "failed", message: e?.message || String(e) });
      }
    }
  })();
  return { ok: true, batchId, count: files.length };
}

async function sendOne(session, file, remoteDir, onSent) {
  const id = randomBytes(8).toString("hex").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16) || "xfer";
  const waiters = new Map();
  let doneResolve = null;
  let doneReject = null;
  let ackedSeq = 0;

  const onTransfer = (data) => {
    if (!data || data.id !== id) return;
    if (data.t === "file-ready") {
      if (data.ok) return;
      failAll(new Error(data.message || "对端拒绝接收"));
      return;
    }
    if (data.t === "file-ack") {
      const seq = Number(data.seq) || 0;
      if (seq > ackedSeq) ackedSeq = seq;
      for (const [want, w] of [...waiters]) {
        if (want <= ackedSeq) {
          waiters.delete(want);
          clearTimeout(w.timer);
          w.resolve();
        }
      }
      return;
    }
    if (data.t === "file-done") {
      if (data.ok) doneResolve && doneResolve(String(data.path || ""));
      else failAll(new Error(data.message || "对端写入失败"));
    }
  };
  const failAll = (err) => {
    for (const [, w] of waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    waiters.clear();
    doneReject && doneReject(err);
  };
  session.on("transfer", onTransfer);

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("对端未响应文件传输")), ACK_TIMEOUT_MS);
    const once = (data) => {
      if (!data || data.id !== id || data.t !== "file-ready") return;
      session.off("transfer", once);
      clearTimeout(timer);
      if (data.ok) resolve();
      else reject(new Error(data.message || "对端拒绝接收"));
    };
    session.on("transfer", once);
  });

  try {
    if (!session.sendInput({ t: "file-begin", id, name: file.name, size: file.size, dir: remoteDir || undefined })) {
      throw new Error("控制通道已断开");
    }
    await ready;

    const fh = await open(file.path, "r");
    let seq = 0;
    const inflight = [];
    try {
      let pos = 0;
      while (pos < file.size) {
        while (inflight.length >= CHUNK_WINDOW) {
          await inflight.shift();
        }
        const len = Math.min(CHUNK_BYTES, file.size - pos);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        if (!bytesRead) throw new Error("读取本地文件失败");
        const chunk = buf.subarray(0, bytesRead);
        seq += 1;
        const wait = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiters.delete(seq);
            reject(new Error("对端确认超时"));
          }, ACK_TIMEOUT_MS);
          waiters.set(seq, { resolve, reject, timer });
        });
        wait.catch(() => {});
        if (!session.sendInput({ t: "file-chunk", id, seq, data: chunk.toString("base64") })) {
          throw new Error("控制通道已断开");
        }
        inflight.push(wait);
        pos += bytesRead;
        onSent && onSent(pos);
      }
      await Promise.all(inflight);
    } finally {
      await fh.close().catch(() => {});
    }

    const done = new Promise((resolve, reject) => {
      let timer = null;
      doneResolve = (path) => {
        clearTimeout(timer);
        resolve(path);
      };
      doneReject = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      timer = setTimeout(() => reject(new Error("对端落盘超时")), END_TIMEOUT_MS);
      timer.unref?.();
    });
    if (!session.sendInput({ t: "file-end", id })) throw new Error("控制通道已断开");
    return await done;
  } finally {
    for (const [, w] of waiters) clearTimeout(w.timer);
    waiters.clear();
    session.off("transfer", onTransfer);
  }
}
