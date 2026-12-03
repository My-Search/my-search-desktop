/**
 * Rust 辅助进程 stdio 客户端。
 * 辅助进程负责抓屏 / SendInput / DPAPI；Node 只做网络与鉴权。
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = process.pkg ? dirname(process.execPath) : dirname(fileURLToPath(import.meta.url));
export const HELPER_PATH = join(HERE, "bin", process.platform === "win32" ? "ms-remote-agent.exe" : "ms-remote-agent");

export class Helper extends EventEmitter {
  constructor(log) {
    super();
    this.log = log || (() => {});
    this.proc = null;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.starting = false;
  }

  get running() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode == null);
  }

  async start() {
    if (this.running || this.starting) return { ok: true };
    if (!existsSync(HELPER_PATH)) {
      throw new Error("辅助进程不存在，请重新安装插件（缺少 backend/bin/ms-remote-agent.exe）");
    }
    this.starting = true;
    try {
      const proc = spawn(HELPER_PATH, [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;
      proc.on("error", (e) => {
        this.log("error", `辅助进程启动失败: ${e?.message || e}`);
        this.failAll(e);
      });
      proc.on("exit", (code) => {
        this.log("warn", `辅助进程退出：code=${code}`);
        this.proc = null;
        this.failAll(new Error("辅助进程已退出"));
        this.emit("exit", code);
      });
      proc.stderr.on("data", (d) => {
        const text = d.toString("utf8").trim();
        if (text) this.log("debug", text.slice(0, 500));
      });
      proc.stdout.on("data", (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        this.drain();
      });
      const hello = await this.call("hello", {}, 5000);
      return { ok: true, hello };
    } finally {
      this.starting = false;
    }
  }

  drain() {
    while (this.buf.length >= 4) {
      const total = this.buf.readUInt32LE(0);
      if (total < 1 || total > 16 * 1024 * 1024) {
        this.log("error", "辅助进程返回了异常帧长度，重置缓冲");
        this.buf = Buffer.alloc(0);
        return;
      }
      if (this.buf.length < 4 + total) break;
      const body = this.buf.subarray(4, 4 + total);
      this.buf = this.buf.subarray(4 + total);
      const type = body[0];
      const payload = body.subarray(1);
      if (type === 1) {
        let msg;
        try {
          msg = JSON.parse(payload.toString("utf8"));
        } catch {
          continue;
        }
        if (msg.id != null && this.pending.has(msg.id)) {
          const pending = this.pending.get(msg.id);
          clearTimeout(pending.timer);
          this.pending.delete(msg.id);
          if (msg.ok) pending.resolve(msg.result ?? {});
          else pending.reject(new Error(msg.error || "辅助进程返回失败"));
        } else if (msg.event) {
          this.emit("event", msg);
        }
      } else if (type === 2) {
        if (payload.length < 41) continue;
        const seq = payload.readUInt32LE(0);
        const ts = Number(payload.readBigUInt64LE(4));
        const width = payload.readUInt32LE(12);
        const height = payload.readUInt32LE(16);
        const cursorX = payload.readInt32LE(20);
        const cursorY = payload.readInt32LE(24);
        const visible = payload[28] === 1;
        const x = payload.readUInt32LE(29);
        const y = payload.readUInt32LE(33);
        const len = payload.readUInt32LE(37);
        if (len > payload.length - 41) continue;
        this.emit("frame", {
          seq,
          ts,
          width,
          height,
          cursorX,
          cursorY,
          cursorVisible: visible,
          x,
          y,
          jpeg: payload.subarray(41, 41 + len),
        });
      }
    }
  }

  call(cmd, params = {}, timeoutMs = 10000) {
    if (!this.running) return Promise.reject(new Error("辅助进程未运行"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`辅助进程 ${cmd} 超时`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, cmd, params }) + "\n");
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async protect(dataBuffer) {
    const r = await this.call("vault.protect", { data: dataBuffer.toString("base64") }, 5000);
    return String(r?.data ?? "");
  }

  async unprotect(blob) {
    const r = await this.call("vault.unprotect", { data: String(blob) }, 5000);
    return Buffer.from(String(r?.data ?? ""), "base64");
  }

  async captureStart({ maxW = 1280, quality = 80, fps = 60, cursor = true, display = undefined } = {}) {
    return await this.call("capture.start", { maxW, quality, fps, cursor, display });
  }

  async captureStop() {
    if (!this.running) return;
    try {
      await this.call("capture.stop", {}, 5000);
    } catch {
      /* ignore */
    }
  }

  async displaysList() {
    return await this.call("displays.list", {}, 5000);
  }

  /** 剪贴板序列号：本机剪贴板每次被写入都会变，用来便宜地判断“有没有更新”。 */
  async clipSeq() {
    const r = await this.call("clipboard.seq", {}, 3000);
    return Number(r?.seq) || 0;
  }

  async clipGet(limit = 0) {
    const r = await this.call("clipboard.get", { limit }, 5000);
    return {
      text: String(r?.text ?? ""),
      truncated: r?.truncated === true,
      seq: Number(r?.seq) || 0,
    };
  }

  async clipSet(text) {
    return await this.call("clipboard.set", { text: String(text ?? "") }, 6000);
  }

  /** 剪贴板里现在有文本/图片：轮询先用它判断，避免每次都搬位图。 */
  async clipKind() {
    const r = await this.call("clipboard.kind", {}, 3000);
    return {
      text: r?.text === true,
      image: r?.image === true,
      seq: Number(r?.seq) || 0,
    };
  }

  /** 读剪贴板位图：CF_DIB 原始字节（不转码，交回上层压缩后传输）。 */
  async clipGetImage() {
    const r = await this.call("clipboard.getImage", {}, 12000);
    const dib = Buffer.from(String(r?.dib ?? ""), "base64");
    if (!dib.length) throw new Error("剪贴板位图为空");
    return { dib, w: Number(r?.w) || 0, h: Number(r?.h) || 0, seq: Number(r?.seq) || 0 };
  }

  /** 把 CF_DIB 原始字节写进剪贴板。 */
  async clipSetImage(dib) {
    const buf = Buffer.isBuffer(dib) ? dib : Buffer.from(dib || []);
    return await this.call("clipboard.setImage", { dib: buf.toString("base64") }, 12000);
  }

  async stop() {
    const proc = this.proc;
    if (!proc) return;
    try {
      await this.call("shutdown", {}, 3000);
    } catch {
      /* ignore */
    }
    this.proc = null;
    this.failAll(new Error("辅助进程已停止"));
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
  }

  failAll(err) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }
}
