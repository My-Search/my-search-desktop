/**
 * 控制码 / 临时密码 / scrypt —— 纯函数，服务端与客户端共用。
 */
import { createHash, randomBytes, scryptSync } from "node:crypto";

/** 去掉 I/L/O/U，避免读报时混淆；保留 32 个字符便于取模 */
export const TEMP_CHARSET = "23456789ABCDEFGHJKLMNPQRSTWXYZ";

export function randomHex(bytes) {
  return randomBytes(bytes).toString("hex");
}

/** 8 位随机 + Luhn 校验，首位非 0；返回 9 位纯数字 */
export function generateControlCode() {
  let first8 = "";
  for (let i = 0; i < 8; i++) {
    const digit = i === 0 ? 1 + Math.floor(Math.random() * 9) : Math.floor(Math.random() * 10);
    first8 += String(digit);
  }
  const check = luhnCheckDigit(first8);
  return first8 + String(check);
}

export function luhnCheckDigit(digits8) {
  let sum = 0;
  const s = String(digits8).padStart(8, "0").slice(-8);
  for (let i = 0; i < 8; i++) {
    let n = Number(s[7 - i]);
    if (i % 2 === 0) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidControlCode(value) {
  const code = normalizeControlCode(value);
  if (!/^\d{9}$/.test(code) || code[0] === "0") return false;
  const body = code.slice(0, 8);
  return Number(code[8]) === luhnCheckDigit(body);
}

export function normalizeControlCode(value) {
  return String(value ?? "").replace(/[\s-]/g, "");
}

export function formatControlCode(value) {
  const code = normalizeControlCode(value);
  if (code.length !== 9) return code;
  return `${code.slice(0, 3)} ${code.slice(3, 6)} ${code.slice(6)}`;
}

/** 临时密码：8 位字符集，展示时 4-4 分组 */
export function generateTempPassword() {
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += TEMP_CHARSET[Math.floor(Math.random() * TEMP_CHARSET.length)];
  }
  return out;
}

export function normalizeTempPassword(value) {
  return String(value ?? "").replace(/[\s-]/g, "").toUpperCase();
}

export function formatTempPassword(value) {
  const p = normalizeTempPassword(value);
  return p.length === 8 ? `${p.slice(0, 4)}-${p.slice(4)}` : p;
}

export function isTempPassword(value) {
  const p = normalizeTempPassword(value);
  return p.length === 8 && [...p].every((ch) => TEMP_CHARSET.includes(ch));
}

export function isFixedPassword(value) {
  const p = String(value ?? "");
  return p.length >= 8 && p.length <= 32;
}

/** 32 字节派生密钥；salt 为 base64 字符串或 Buffer */
export function derivePasswordKey(password, salt) {
  const saltBuf = typeof salt === "string" ? Buffer.from(salt, "base64") : salt;
  return scryptSync(String(password), saltBuf, 32, { N: 16384, r: 8, p: 1 });
}

export function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}
