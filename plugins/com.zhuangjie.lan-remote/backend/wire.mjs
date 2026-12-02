/**
 * TCP 消息帧：
 *   [u32 body_len][u8 type][u8 flags][payload]
 *     type 1 = JSON，type 2 = 画面（41B 帧头 + JPEG，支持变化区域）
 *     flags & 1 = payload 已加密：12B nonce + AES-256-GCM 密文 + 16B tag
 *
 * 握手阶段 flags=0；认证完成后所有消息 flags=1。AAD 绑定消息类型，防止把
 * 画面帧当控制消息重放。
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const TYPE_JSON = 1;
export const TYPE_FRAME = 2;
export const MAX_MESSAGE = 8 * 1024 * 1024;

export function createSendState(key) {
  return {
    key: key ? Buffer.from(key) : null,
    prefix: randomBytes(4),
    counter: 0n,
  };
}

function nextNonce(state) {
  const nonce = Buffer.alloc(12);
  state.prefix.copy(nonce, 0, 0, 4);
  const c = state.counter++;
  nonce.writeBigUInt64LE(c, 4);
  return nonce;
}

export function encodeMessage(type, payload, state) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let flags = 0;
  let data = body;
  if (state?.key) {
    const nonce = nextNonce(state);
    const cipher = createCipheriv("aes-256-gcm", state.key, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from([type]));
    const enc = Buffer.concat([cipher.update(body), cipher.final()]);
    const tag = cipher.getAuthTag();
    data = Buffer.concat([nonce, enc, tag]);
    flags = 1;
  }
  const head = Buffer.alloc(6);
  head.writeUInt32LE(2 + data.length, 0);
  head[4] = type;
  head[5] = flags;
  return Buffer.concat([head, data]);
}

export function decodePayload(type, flags, payload, state) {
  if ((flags & 1) === 0) return payload;
  if (!state?.key) throw new Error("消息已加密，但会话密钥不存在");
  if (payload.length < 28) throw new Error("加密消息过短");
  const nonce = payload.subarray(0, 12);
  const tag = payload.subarray(payload.length - 16);
  const enc = payload.subarray(12, payload.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", state.key, nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from([type]));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

/** 流式解析器；push 返回完整消息数组 */
export class WireDecoder {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out = [];
    while (this.buf.length >= 6) {
      const total = this.buf.readUInt32LE(0);
      if (total < 2 || total > MAX_MESSAGE) {
        throw new Error("收到异常的消息长度");
      }
      if (this.buf.length < 4 + total) break;
      const type = this.buf[4];
      const flags = this.buf[5];
      const payload = this.buf.subarray(6, 4 + total);
      this.buf = this.buf.subarray(4 + total);
      out.push({ type, flags, payload });
    }
    return out;
  }
}

/** 异步逐条读取消息（每个 socket 用一个；内部处理超时与关闭） */
export class MessageReader {
  constructor(socket) {
    this.socket = socket;
    this.decoder = new WireDecoder();
    this.queue = [];
    this.waiters = [];
    this.error = null;
    this.closed = false;
    socket.on("data", (chunk) => {
      try {
        for (const msg of this.decoder.push(chunk)) this.deliver(msg);
      } catch (e) {
        this.fail(e);
      }
    });
    socket.on("close", () => this.fail(new Error("连接已关闭")));
    socket.on("error", (e) => this.fail(e));
  }

  deliver(msg) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(msg);
    else this.queue.push(msg);
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    this.error = err;
    while (this.waiters.length) this.waiters.shift().reject(err);
  }

  next(timeoutMs = 0) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      };
      this.waiters.push(waiter);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error("等待对方响应超时"));
        }, timeoutMs);
      }
    });
  }
}

export function parseJsonMessage(msg, state) {
  if (msg.type !== TYPE_JSON) throw new Error("期望 JSON 控制消息");
  const payload = decodePayload(msg.type, msg.flags, msg.payload, state);
  try {
    return JSON.parse(payload.toString("utf8"));
  } catch {
    throw new Error("收到无法解析的 JSON");
  }
}

/** 41B 画面帧头 + JPEG（x/y 非零表示只发送了变化区域） */
export function parseFrameMessage(msg, state) {
  if (msg.type !== TYPE_FRAME) throw new Error("期望画面消息");
  const payload = decodePayload(msg.type, msg.flags, msg.payload, state);
  if (payload.length < 41) throw new Error("画面帧过短");
  const seq = payload.readUInt32LE(0);
  const ts = Number(payload.readBigUInt64LE(4));
  const width = payload.readUInt32LE(12);
  const height = payload.readUInt32LE(16);
  const cursorX = payload.readInt32LE(20);
  const cursorY = payload.readInt32LE(24);
  const cursorVisible = payload[28] === 1;
  const x = payload.readUInt32LE(29);
  const y = payload.readUInt32LE(33);
  const jpegLen = payload.readUInt32LE(37);
  if (jpegLen > payload.length - 41) throw new Error("画面帧 JPEG 长度异常");
  return {
    seq,
    ts,
    width,
    height,
    cursorX,
    cursorY,
    cursorVisible,
    x,
    y,
    jpeg: payload.subarray(41, 41 + jpegLen),
  };
}
