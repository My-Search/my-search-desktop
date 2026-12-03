/**
 * 剪贴板载荷：文本走 JSON 字符串，图片走 CF_DIB 原始字节 + zlib。
 *
 * 为什么不在 Rust 侧转 PNG：那要额外引 PNG 编解码依赖，而 Node 自带 zlib；
 * DIB 未压缩时一张 2K 截图约 15MB，deflate 后通常只剩几百 KB，局域网足够快。
 * 对端收到 deflate 数据后原样还原成 DIB 写回系统剪贴板，全程不重采样、不掉色。
 */
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";

/** 同步的文本上限（字符）：太大就不是“剪贴板”了，而且会拖慢加密通道。 */
export const CLIP_TEXT_LIMIT = 256 * 1024;
/** 单张图片原始 DIB 上限：约 4096×4096×4B。 */
export const CLIP_IMAGE_RAW_MAX = 64 * 1024 * 1024;
/** 压缩后上限：避免一张异常大图把一条消息撑成几十 MB。 */
export const CLIP_IMAGE_ZIP_MAX = 8 * 1024 * 1024;

export function hashText(text) {
  return createHash("sha1").update(String(text ?? ""), "utf8").digest("hex");
}

export function hashBytes(buf) {
  return createHash("sha1").update(buf).digest("hex");
}

/**
 * DIB → 可传输的图片载荷。
 * @returns {{kind:"image", w:number, h:number, zip:"deflate", dib:string, bytes:number}}
 */
export function encodeClipImage(dib, w, h) {
  const raw = Buffer.isBuffer(dib) ? dib : Buffer.from(dib || []);
  if (!raw.length) throw new Error("剪贴板图片为空");
  if (raw.length > CLIP_IMAGE_RAW_MAX) {
    throw new Error(`图片过大（${(raw.length / 1024 / 1024).toFixed(1)} MB）`);
  }
  const packed = deflateSync(raw, { level: 6 });
  if (packed.length > CLIP_IMAGE_ZIP_MAX) {
    throw new Error(`图片压缩后仍然过大（${(packed.length / 1024 / 1024).toFixed(1)} MB）`);
  }
  return {
    kind: "image",
    w: Number(w) || 0,
    h: Number(h) || 0,
    zip: "deflate",
    dib: packed.toString("base64"),
    bytes: raw.length,
  };
}

/** 收到图片载荷 → 还原成 CF_DIB 原始字节。 */
export function decodeClipImage(data) {
  const b64 = String(data?.dib || "");
  if (!b64) throw new Error("图片载荷为空");
  const packed = Buffer.from(b64, "base64");
  if (!packed.length) throw new Error("图片载荷为空");
  if (packed.length > CLIP_IMAGE_ZIP_MAX) throw new Error("图片载荷超过上限");
  let raw;
  if (data?.zip === "deflate") {
    raw = inflateSync(packed);
  } else {
    raw = packed;
  }
  if (!raw.length) throw new Error("图片载荷解压失败");
  if (raw.length > CLIP_IMAGE_RAW_MAX) throw new Error("图片解压后超过上限");
  return { dib: raw, w: Number(data?.w) || 0, h: Number(data?.h) || 0 };
}

/** 人类的尺寸描述，用来写日志/提示。 */
export function describeImage(w, h, bytes) {
  const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const dim = w && h ? `${w}×${h}` : "图片";
  return `${dim}，${size}`;
}
