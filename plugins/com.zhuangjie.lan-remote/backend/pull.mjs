/**
 * 反向取回：把被控端的文件拉回查看器（远端 → 本机）。
 *
 * 场景：在远控画面里按住远端资源管理器里的文件往外拖，松手落在会话窗口底栏，
 * 就把它取回本机。协议方向与上传相反，但同样是 96KB 分块 + 逐块确认，
 * 内存恒定、慢盘也不会把接收端撑爆。
 */
import { createWriteStream } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { randomBytes } from "node:crypto";

import { receiveDir, safeFileName } from "./transfer.mjs";

const CHUNK_BYTES = 96 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const ACK_TIMEOUT_MS = 20000;

/** 同名文件自动加 (1)(2)…，绝不覆盖本机已有文件。 */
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
 * 查看器侧接收器：写进本机接收目录，每写完一块回 pull-ack。
 */
export class PullReceiver {
  constructor({ notify, log, dir }) {
    this.notify = notify || (() => {});
    this.log = log || (() => {});
    this.dir = dir || receiveDir();
    this.active = new Map();
    // 指定落点：reqId → 目标目录（只在本次取回生效，用完即删）。
    this.dirs = new Map();
    this.chain = Promise.resolve();
  }

  /** 下一次取回落到哪个目录（拖拽松手在某个文件夹/桌面时用）。 */
  expect(reqId, dir) {
    const wanted = String(dir || "").trim();
    if (reqId && wanted) this.dirs.set(reqId, wanted);
  }

  isPullMessage(t) {
    return t === "pull-begin" || t === "pull-chunk" || t === "pull-end" || t === "pull-error";
  }

  handle(session, data) {
    if (!data || typeof data.reqId !== "string") return;
    if (data.t === "pull-begin") {
      this.chain = this.chain.then(() => this.begin(session, data)).catch(() => {});
      return;
    }
    const entry = this.active.get(data.reqId);
    if (!entry) return;
    if (data.t === "pull-chunk") {
      this.chain = this.chain.then(() => this.writeChunk(session, entry, data)).catch(() => {});
      return;
    }
    if (data.t === "pull-end") {
      this.chain = this.chain.then(() => this.finish(session, entry)).catch(() => {});
      return;
    }
    if (data.t === "pull-error") {
      this.chain = this.chain.then(() => this.abort(entry, data.message)).catch(() => {});
    }
  }

  async begin(session, data) {
    const reqId = data.reqId;
    const name = safeFileName(data.name);
    const size = Number(data.size) || 0;
    if (size <= 0 || size > MAX_FILE_BYTES) {
      session.sendInput({ t: "pull-error", reqId, message: "文件大小不合法" });
      return;
    }
    try {
      const wanted = this.dirs.get(reqId);
      this.dirs.delete(reqId);
      let dir = this.dir;
      if (wanted) {
        try {
          const st = await stat(wanted);
          if (st.isDirectory()) dir = wanted;
        } catch {
          this.log("warn", `指定落点不可用，退回接收目录：${wanted}`);
        }
      }
      await mkdir(dir, { recursive: true });
      const target = await uniquePath(dir, name);
      const part = `${target}.lrpart`;
      const stream = createWriteStream(part);
      const entry = { reqId, name, size, received: 0, target, part, stream, closed: false, timer: null };
      entry.timer = setTimeout(() => void this.abort(entry, "传输超时"), 120000);
      entry.timer.unref?.();
      this.active.set(reqId, entry);
      session.sendInput({ t: "pull-ack", reqId, seq: 0 });
      this.log("info", `开始接收远端文件：${name}（${(size / 1024 / 1024).toFixed(1)} MB）`);
      this.notify("pull-progress", { name, size, received: 0, state: "receiving" });
    } catch (e) {
      session.sendInput({ t: "pull-error", reqId, message: e?.message || "无法创建本地文件" });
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
    if (entry.received + buf.length > entry.size) {
      await this.abort(entry, "收到的数据超过文件大小");
      return;
    }
    if (buf.length) await new Promise((resolve) => entry.stream.write(buf, resolve));
    entry.received += buf.length;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.abort(entry, "传输超时"), 120000);
    entry.timer.unref?.();
    session.sendInput({ t: "pull-ack", reqId: entry.reqId, seq });
    this.notify("pull-progress", { name: entry.name, size: entry.size, received: entry.received, state: "receiving" });
  }

  async finish(session, entry) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.active.delete(entry.reqId);
    await new Promise((resolve) => entry.stream.end(resolve));
    if (entry.received !== entry.size) {
      await unlink(entry.part).catch(() => {});
      session.sendInput({ t: "pull-done", reqId: entry.reqId, ok: false, message: "文件不完整" });
      this.notify("pull-progress", { name: entry.name, size: entry.size, received: entry.received, state: "failed" });
      return;
    }
    try {
      await rename(entry.part, entry.target);
      session.sendInput({ t: "pull-done", reqId: entry.reqId, ok: true, path: entry.target, name: entry.name });
      this.notify("pull-done", { name: entry.name, path: entry.target, size: entry.size });
      this.log("info", `已取回远端文件：${entry.target}`);
    } catch (e) {
      await unlink(entry.part).catch(() => {});
      session.sendInput({ t: "pull-done", reqId: entry.reqId, ok: false, message: e?.message || "写入失败" });
      this.notify("pull-progress", { name: entry.name, size: entry.size, received: entry.received, state: "failed" });
    }
  }

  async abort(entry, reason) {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.active.delete(entry.reqId);
    try {
      entry.stream.destroy();
    } catch {
      /* ignore */
    }
    await unlink(entry.part).catch(() => {});
    this.log("warn", `取回文件中止：${entry.name}（${reason}）`);
    this.notify("pull-progress", { name: entry.name, size: entry.size, received: entry.received, state: "failed" });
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
 * 被控端侧：把指定文件流给查看器。
 * 逐块等 pull-ack 再发下一块，天然节流；任何一步失败都回 pull-error。
 */
export async function streamFileToViewer({ path, reqId, send, waitAck, log }) {
  const raw = String(path || "").trim();
  if (!raw) throw new Error("缺少文件路径");
  let info;
  try {
    info = await stat(raw);
  } catch {
    throw new Error("对方找不到这个文件（可能已移动或删除）");
  }
  if (!info.isFile()) throw new Error("只能取回文件，不能取回文件夹");
  if (info.size <= 0) throw new Error("空文件不支持取回");
  if (info.size > MAX_FILE_BYTES) throw new Error("文件超过 2GB");
  const name = basename(raw);
  send({ t: "pull-begin", reqId, name, size: info.size });
  // 等查看器为 begin 回的 seq=0 确认，确保对方已经建好临时文件。
  await waitAck(0);
  const fh = await open(raw, "r");
  try {
    let seq = 0;
    let pos = 0;
    while (pos < info.size) {
      const len = Math.min(CHUNK_BYTES, info.size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (!bytesRead) throw new Error("读取本地文件失败");
      seq += 1;
      send({ t: "pull-chunk", reqId, seq, data: buf.subarray(0, bytesRead).toString("base64") });
      await waitAck(seq);
      pos += bytesRead;
    }
    send({ t: "pull-end", reqId });
    log?.("info", `已把文件发给查看器：${raw}（${(info.size / 1024 / 1024).toFixed(1)} MB）`);
    return { name, size: info.size };
  } finally {
    await fh.close().catch(() => {});
  }
}

export { ACK_TIMEOUT_MS, MAX_FILE_BYTES };
