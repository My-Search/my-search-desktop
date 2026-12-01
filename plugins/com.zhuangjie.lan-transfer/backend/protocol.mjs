/**
 * 局域网互传 —— 协议常量与纯函数（前端不引用，只给后台自己用）。
 *
 * 两条硬约定：
 *   1. 所有跨机传输的相对路径都必须过 `sanitizeRelPath`：拒绝绝对路径、`..`、
 *      Windows 非法字符与保留名。接收端永远只把文件写进 receiveDir 内部。
 *   2. 请求签名用的 canonical 串由 `canonicalRequest` 统一生成，发送端与接收端
 *      必须用同一份实现，否则「口令正确却 401」很难排查。
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

/** 协议版本：出现在 hello / offer，版本不一致直接给可读错误 */
export const PROTOCOL_VERSION = "1";
/** 发现报文的魔数，避免把同端口上的其它 UDP 广播当成自家报文 */
export const BEACON_MAGIC = "lt1";
/** 组播地址（本地管理地址段，避开常见 mDNS 5353 与 SSDP 1900） */
export const MULTICAST_ADDR = "239.255.77.88";

/** 分块明文大小：1 MiB（加密模式每块额外 4B 长度 + 16B GCM tag） */
export const CHUNK_SIZE = 1024 * 1024;
export const GCM_TAG_LEN = 16;

/** 发现：心跳间隔 4s，15s 没心跳视为离线 */
export const BEACON_INTERVAL_MS = 4000;
export const PEER_TTL_MS = 15000;

/** 接收确认：界面没响应时最多等 120s；过期后发送端收到明确拒绝原因 */
export const OFFER_TIMEOUT_MS = 120000;
/** 单个 offer 报文上限（文件清单 5000 条 × ~100B ≈ 500KB） */
export const MAX_OFFER_BYTES = 512 * 1024;
/** complete 报文上限（5000 个 SHA-256 + JSON 包装） */
export const MAX_COMPLETE_BYTES = 1024 * 1024;
/** 单次传输文件数上限 */
export const MAX_FILES = 5000;
/** 目录递归深度上限，防异常目录结构 */
export const MAX_DEPTH = 64;
/** 签名时间窗：允许两端时钟差 ±3 分钟（同窗内 nonce 只接受一次） */
export const AUTH_WINDOW_MS = 180000;
/** 活跃传输无活动超时：15 分钟没新字节就清理半截文件 */
export const TRANSFER_IDLE_MS = 15 * 60 * 1000;

export const HEADERS = {
  ts: "x-lt-ts",
  nonce: "x-lt-nonce",
  mac: "x-lt-mac",
  token: "x-lt-token",
  enc: "x-lt-enc",
};

const WINDOWS_RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

/** 传输 id：12 字节随机十六进制（48 位熵，局域网内足够） */
export function makeTransferId() {
  return randomBytes(12).toString("hex");
}

export function isTransferId(value) {
  return typeof value === "string" && /^[a-f0-9]{16,64}$/.test(value);
}

/** 设备名 / 对端展示名：去控制字符、压空白、限长；空值给兜底 */
export function sanitizeDisplayName(value, fallback = "设备") {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 48);
  return s || fallback;
}

/**
 * 校验并归一化「相对路径」（发送端的文件清单、接收端的落盘路径共用）。
 * 合法返回 `a/b/c.txt`；任何可疑输入直接抛错，由调用方转成可读提示。
 */
export function sanitizeRelPath(input) {
  const raw = String(input ?? "").replace(/\\/g, "/").trim();
  if (!raw) throw new Error("文件路径为空");
  if (raw.startsWith("/") || raw.startsWith("~")) throw new Error("不允许绝对路径");
  if (/^[A-Za-z]:/.test(raw)) throw new Error("不允许绝对路径");
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) throw new Error("文件路径为空");
  if (parts.length > MAX_DEPTH) throw new Error("目录层级过深");
  for (const part of parts) {
    if (part === "..") throw new Error("路径中包含上级目录（..）");
    if (part.length > 150) throw new Error("文件名过长：" + part.slice(0, 30) + "…");
    if (/[\u0000-\u001f\u007f]/.test(part)) throw new Error("文件名包含控制字符");
    // 跨平台一致：Windows 不允许的字符在 Linux 上合法，但传过去也落不了盘，
    // 因此统一按 Windows 规则拒绝。
    if (/[<>:"|?*]/.test(part)) throw new Error("文件名包含不支持的字符：" + part);
    const trimmed = part.replace(/[. ]+$/, "");
    if (!trimmed) throw new Error("文件名不合法：" + part);
    const stem = trimmed.split(".")[0].toUpperCase();
    if (WINDOWS_RESERVED.has(stem)) throw new Error("文件名是系统保留名：" + part);
  }
  const joined = parts.join("/");
  if (joined.length > 240) throw new Error("路径过长（超过 240 字符）");
  return joined;
}

/** 生成「设备名-时间」这种可直接当目录名的安全片段 */
export function safeStorageName(value, fallback = "设备") {
  let s = String(value ?? "")
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 40);
  if (!s) s = fallback;
  if (WINDOWS_RESERVED.has(s.split(".")[0].toUpperCase())) s = s + "_";
  return s;
}

/** 本地时间的目录戳：20261201-153012 */
export function folderStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    "-" +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

/** 目标已存在时追加 ` (1)` / ` (2)`，保留扩展名 */
export function uniquePathSync(dir, name) {
  const target = join(dir, name);
  if (!existsSync(target)) return target;
  const ext = extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 1000; i++) {
    const next = join(dir, `${base} (${i})${ext}`);
    if (!existsSync(next)) return next;
  }
  return join(dir, `${base}-${Date.now()}${ext}`);
}

/** target 是否严格位于 root 内（防止拼接后的路径逃逸） */
export function isInsideDir(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 请求签名的 canonical 串。字段顺序固定、用 \n 连接；`opts` 里缺省的字段
 * 一律用空串占位，保证发送端与接收端拼出的字节完全一致。
 */
export function canonicalRequest(kind, path, ts, nonce, opts = {}) {
  return [
    BEACON_MAGIC,
    kind,
    path,
    String(ts),
    String(nonce),
    opts.bodyHash ?? "",
    opts.transferId ?? "",
    opts.idx === undefined || opts.idx === null ? "" : String(opts.idx),
    opts.size === undefined || opts.size === null ? "" : String(opts.size),
    opts.name ?? "",
  ].join("\n");
}

/** blob 请求路径（发送端签名与请求都用它；接收端直接拿 req.url 校验） */
export function blobPath(transferId, idx) {
  return `/v1/blob?tid=${encodeURIComponent(transferId)}&idx=${encodeURIComponent(String(idx))}`;
}

/** 发现报文 */
export function buildBeacon({ id, name, port, enc, version, os, query = false }) {
  return JSON.stringify({
    b: BEACON_MAGIC,
    id,
    name: sanitizeDisplayName(name),
    port,
    os: String(os ?? "").slice(0, 16),
    enc: enc ? 1 : 0,
    ver: String(version ?? "").slice(0, 24),
    ts: Date.now(),
    q: query ? 1 : 0,
  });
}

/** 校验发现报文；非法/非本协议报文返回 null（静默丢弃，不记日志刷屏） */
export function parseBeacon(raw) {
  let obj;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (!obj || obj.b !== BEACON_MAGIC) return null;
  const id = String(obj.id ?? "");
  if (!/^[a-f0-9]{12,64}$/.test(id)) return null;
  const port = Number(obj.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    id,
    name: sanitizeDisplayName(obj.name),
    port,
    os: String(obj.os ?? "").slice(0, 16),
    enc: obj.enc === 1 || obj.enc === true,
    version: String(obj.ver ?? "").slice(0, 24),
    ts: Number(obj.ts) || 0,
    query: obj.q === 1 || obj.q === true,
  };
}
