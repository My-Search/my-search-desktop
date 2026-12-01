/**
 * 局域网互传 —— 可选加密的实现（只用 node:crypto，无第三方依赖）。
 *
 * 设计取舍（README 里也对用户解释了）：
 *   - 共享口令，不做证书/配对：两端填同一个口令即可。口令经 scrypt 派生，
 *     每次传输使用随机 salt，再 HKDF 拆成「签名密钥」和「数据密钥」两把。
 *   - 数据用 AES-256-GCM 分块（1 MiB 一块）：每块独立 nonce（8B 随机基值 +
 *     4B 递增计数）与 AAD（transferId/idx/块号），任何一块被改、被重排、被截断
 *     都会在解密时失败。
 *   - 控制请求（offer / complete）用 HMAC-SHA256 签名并带时间窗与 nonce 去重，
 *     防重放；blob 流用一次性 token + 签名绑定大小/文件名，避免「拿到了 token
 *     就能随便塞数据」。
 *
 * 注意：这里的加密保护的是「传输内容」和「请求完整性」，不隐藏设备在线状态——
 * 发现报文本来就是明文的，隐私要求高时可以在设置里关掉自动发现。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { Transform } from "node:stream";
import { promisify } from "node:util";

import { CHUNK_SIZE, GCM_TAG_LEN } from "./protocol.mjs";

const scryptAsync = promisify(scrypt);

/** scrypt 参数：约 16 MB 内存、单次 ~60-120ms，桌面端可以接受且不拖慢启动 */
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;
export const SALT_BYTES = 16;
export const BASE_NONCE_BYTES = 8;

export function newSaltB64() {
  return randomBytes(SALT_BYTES).toString("base64");
}

export function newBaseNonceB64() {
  return randomBytes(BASE_NONCE_BYTES).toString("base64");
}

export function newNonceHex() {
  return randomBytes(16).toString("hex");
}

export function newToken() {
  return randomBytes(18).toString("hex");
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * 口令 + 每次传输的随机 salt → 两把 32 字节密钥。
 * 同一口令 + 不同 salt 得到完全不同的密钥，历史传输的密文不会被新传输复用。
 */
export async function deriveTransferKeys(passphrase, saltB64) {
  const salt = Buffer.from(String(saltB64 ?? ""), "base64");
  if (salt.length !== SALT_BYTES) throw new Error("加密参数缺失（salt 非法）");
  const base = await scryptAsync(String(passphrase ?? ""), salt, KEY_LEN, SCRYPT_OPTIONS);
  const authKey = Buffer.from(
    hkdfSync("sha256", base, salt, Buffer.from("lan-transfer/auth/v1", "utf8"), KEY_LEN)
  );
  const dataKey = Buffer.from(
    hkdfSync("sha256", base, salt, Buffer.from("lan-transfer/data/v1", "utf8"), KEY_LEN)
  );
  return { authKey, dataKey };
}

export function signRequest(authKey, canonical) {
  return createHmac("sha256", authKey).update(String(canonical), "utf8").digest("hex");
}

export function verifyRequestMac(authKey, canonical, macHex) {
  if (typeof macHex !== "string" || !/^[a-f0-9]{64}$/.test(macHex)) return false;
  const expected = createHmac("sha256", authKey).update(String(canonical), "utf8").digest();
  const actual = Buffer.from(macHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 明文总长 → 加密后的 HTTP body 长度（发送端据此设 Content-Length） */
export function encryptedSize(plainSize) {
  const size = Number(plainSize);
  if (!Number.isFinite(size) || size <= 0) return 0;
  const chunks = Math.ceil(size / CHUNK_SIZE);
  return size + chunks * (4 + GCM_TAG_LEN);
}

function makeIv(baseNonce, counter) {
  const iv = Buffer.alloc(12);
  baseNonce.copy(iv, 0);
  iv.writeUInt32BE(counter >>> 0, 8);
  return iv;
}

function makeAad(transferId, idx, counter) {
  return Buffer.from(`lt1:${transferId}:${idx}:${counter}`, "utf8");
}

/**
 * 明文流 → 加密帧流。帧格式：[4B 明文长度][密文][16B GCM tag]。
 * 内部按 1 MiB 切块；最后一块不足 1 MiB 也单独成帧。
 */
export function makeEncryptStream({ dataKey, transferId, idx, baseNonce: baseNonceB64 }) {
  const key = Buffer.from(dataKey);
  if (key.length !== KEY_LEN) throw new Error("数据密钥长度非法");
  const baseNonce = Buffer.from(String(baseNonceB64 ?? ""), "base64");
  if (baseNonce.length !== BASE_NONCE_BYTES) throw new Error("加密参数缺失（nonce 非法）");

  const pending = Buffer.alloc(CHUNK_SIZE);
  let pendingLen = 0;
  let counter = 0;

  const stream = new Transform({
    transform(chunk, _enc, cb) {
      try {
        let offset = 0;
        while (offset < chunk.length) {
          const take = Math.min(CHUNK_SIZE - pendingLen, chunk.length - offset);
          chunk.copy(pending, pendingLen, offset, offset + take);
          pendingLen += take;
          offset += take;
          if (pendingLen === CHUNK_SIZE) {
            stream.push(encryptFrame(pending.subarray(0, pendingLen)));
            pendingLen = 0;
          }
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      try {
        if (pendingLen > 0) stream.push(encryptFrame(pending.subarray(0, pendingLen)));
        cb();
      } catch (e) {
        cb(e);
      }
    },
  });

  function encryptFrame(plain) {
    if (counter > 0xffffffff) throw new Error("文件过大，分块计数溢出");
    const iv = makeIv(baseNonce, counter);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(makeAad(transferId, idx, counter));
    const body = cipher.update(plain);
    cipher.final();
    const tag = cipher.getAuthTag();
    const frame = Buffer.allocUnsafe(4 + body.length + GCM_TAG_LEN);
    frame.writeUInt32BE(plain.length, 0);
    body.copy(frame, 4);
    tag.copy(frame, 4 + body.length);
    counter++;
    return frame;
  }

  return stream;
}

/** 加密帧流 → 明文流；帧不完整 / 长度非法 / 认证失败都会 destroy 整条管道 */
export function makeDecryptStream({ dataKey, transferId, idx, baseNonce: baseNonceB64 }) {
  const key = Buffer.from(dataKey);
  if (key.length !== KEY_LEN) throw new Error("数据密钥长度非法");
  const baseNonce = Buffer.from(String(baseNonceB64 ?? ""), "base64");
  if (baseNonce.length !== BASE_NONCE_BYTES) throw new Error("加密参数缺失（nonce 非法）");

  const queue = new ByteQueue();
  let counter = 0;

  const stream = new Transform({
    transform(chunk, _enc, cb) {
      try {
        queue.push(chunk);
        while (queue.length >= 4) {
          const len = queue.peekUInt32();
          if (len <= 0 || len > CHUNK_SIZE) throw new Error("加密块长度非法");
          const need = 4 + len + GCM_TAG_LEN;
          if (queue.length < need) break;
          const frame = queue.take(need);
          const iv = makeIv(baseNonce, counter);
          const decipher = createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAAD(makeAad(transferId, idx, counter));
          decipher.setAuthTag(frame.subarray(4 + len, need));
          const plain = Buffer.concat([decipher.update(frame.subarray(4, 4 + len)), decipher.final()]);
          counter++;
          if (plain.length !== len) throw new Error("解密长度不一致");
          stream.push(plain);
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      if (queue.length !== 0) return cb(new Error("加密数据不完整（收到半截文件）"));
      cb();
    },
  });

  return stream;
}

/** 简易字节队列：避免「每次都 concat 全部缓冲」导致的 O(n²) 拷贝 */
class ByteQueue {
  constructor() {
    this.parts = [];
    this.offset = 0;
    this.length = 0;
  }

  push(buf) {
    if (!buf || buf.length === 0) return;
    this.parts.push(buf);
    this.length += buf.length;
  }

  peekUInt32() {
    let value = 0;
    let read = 0;
    let index = 0;
    let off = this.offset;
    while (read < 4) {
      const part = this.parts[index];
      if (!part) return -1;
      const take = Math.min(part.length - off, 4 - read);
      for (let i = 0; i < take; i++) value = value * 256 + part[off + i];
      read += take;
      off += take;
      if (off >= part.length) {
        index++;
        off = 0;
      }
    }
    return value;
  }

  take(n) {
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const part = this.parts[0];
      const available = part.length - this.offset;
      const take = Math.min(available, n - written);
      part.copy(out, written, this.offset, this.offset + take);
      written += take;
      this.offset += take;
      if (this.offset >= part.length) {
        this.parts.shift();
        this.offset = 0;
      }
    }
    this.length -= n;
    return out;
  }
}
