/**
 * 配置 / 设备身份 / 历史 / 安全日志。
 *
 * 目录由宿主通过 MS_PLUGIN_DATA_DIR 注入，插件只能写自己的私有目录。
 * 固定密码只保存 scrypt 派生值，不保存明文；临时密码为了展示必须保存在内存与
 * 配置里（0600）。查看器侧的固定密码派生凭据由 Rust 辅助进程用 DPAPI 保护后再存。
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  derivePasswordKey,
  formatControlCode,
  formatTempPassword,
  generateControlCode,
  generateTempPassword,
  isFixedPassword,
  isTempPassword,
  isValidControlCode,
  normalizeControlCode,
} from "./codes.mjs";
import {
  DEFAULT_CAPTURE_FPS,
  DEFAULT_CAPTURE_QUALITY,
  normalizeCaptureFps,
  normalizeCaptureQuality,
} from "./quality.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.MS_PLUGIN_DATA_DIR || join(HERE, "..", ".data");
export const CONFIG_FILE = join(DATA_DIR, "config.json");
export const HISTORY_FILE = join(DATA_DIR, "history.json");
export const AUDIT_FILE = join(DATA_DIR, "audit.json");

export const DEFAULT_LISTEN_PORT = 45931;
export const DEFAULT_UDP_PORT = 45930;
export const DEFAULT_ROTATE_MINUTES = 30;
const MAX_HISTORY = 30;
const MAX_AUDIT = 100;

function defaultDeviceName() {
  try {
    return String(hostname() || "我的电脑").slice(0, 32);
  } catch {
    return "我的电脑";
  }
}

function defaultHistory() {
  return [];
}

function defaultAudit() {
  return [];
}

export function defaultConfig() {
  const identity = generateKeyPairSync("ed25519");
  const fixedSalt = randomBytes(16).toString("base64");
  const tempSalt = randomBytes(16).toString("base64");
  const tempPassword = generateTempPassword();
  return {
    deviceId: randomBytes(12).toString("hex"),
    deviceName: defaultDeviceName(),
    controlCode: generateControlCode(),
    identityPrivateKey: identity.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    identityPublicKey: identity.publicKey.export({ type: "spki", format: "pem" }).toString(),
    fixedSalt,
    fixedHash: "",
    fixedSetAt: 0,
    tempPassword,
    tempSalt,
    tempHash: derivePasswordKey(tempPassword, tempSalt).toString("base64"),
    tempEpoch: 1,
    tempRotatedAt: Date.now(),
    rotateMinutes: DEFAULT_ROTATE_MINUTES,
    serviceEnabled: true,
    allowControl: true,
    captureQuality: DEFAULT_CAPTURE_QUALITY,
    captureFps: DEFAULT_CAPTURE_FPS,
    // 画质默认值打过补丁的版本：2 = 默认“原画”。用于把老配置里遗留的旧默认“高清”迁过来。
    qualityDefaultVersion: 2,
    listenPort: DEFAULT_LISTEN_PORT,
    udpPort: DEFAULT_UDP_PORT,
  };
}

export function sanitizeDeviceName(value) {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
  return s || defaultDeviceName();
}

/**
 * 画质默认值迁移。
 *
 * 1.0.19 起默认画质从“高清”改为“原画”。老配置里没有 qualityDefaultVersion 时，
 * 只有明确选过“流畅”的保留，其余（旧默认“高清”/空值/非法值）统一迁到“原画”；
 * 迁完写入版本号，之后用户再选“高清”不会被反复覆盖。
 */
function cfgQuality(src) {
  if (Number(src.qualityDefaultVersion) >= 2) return src.captureQuality;
  const raw = String(src.captureQuality || "").trim().toLowerCase();
  return raw === "fluid" ? "fluid" : DEFAULT_CAPTURE_QUALITY;
}

export function normalizeConfig(raw) {
  const base = defaultConfig();
  const src = raw && typeof raw === "object" ? raw : {};
  const cfg = {
    deviceId: /^[a-f0-9]{16,64}$/.test(String(src.deviceId ?? "")) ? String(src.deviceId) : base.deviceId,
    deviceName: sanitizeDeviceName(src.deviceName ?? base.deviceName),
    controlCode: isValidControlCode(src.controlCode) ? normalizeControlCode(src.controlCode) : base.controlCode,
    identityPrivateKey: String(src.identityPrivateKey ?? base.identityPrivateKey),
    identityPublicKey: String(src.identityPublicKey ?? base.identityPublicKey),
    fixedSalt: String(src.fixedSalt ?? base.fixedSalt),
    fixedHash: String(src.fixedHash ?? ""),
    fixedSetAt: Number(src.fixedSetAt) || 0,
    tempPassword: isTempPassword(src.tempPassword) ? src.tempPassword : base.tempPassword,
    tempSalt: String(src.tempSalt ?? base.tempSalt),
    tempHash: String(src.tempHash ?? ""),
    tempEpoch: Math.max(1, Number(src.tempEpoch) || 1),
    tempRotatedAt: Number(src.tempRotatedAt) || Date.now(),
    rotateMinutes: [10, 30, 60].includes(Number(src.rotateMinutes)) ? Number(src.rotateMinutes) : DEFAULT_ROTATE_MINUTES,
    serviceEnabled: src.serviceEnabled !== false,
    allowControl: src.allowControl !== false,
    captureQuality: normalizeCaptureQuality(cfgQuality(src)),
    qualityDefaultVersion: 2,
    captureFps: normalizeCaptureFps(src.captureFps),
    listenPort: normalizePort(src.listenPort, DEFAULT_LISTEN_PORT),
    udpPort: normalizePort(src.udpPort, DEFAULT_UDP_PORT),
  };
  // 旧配置里的固定密码哈希缺失/损坏时，不允许“看似设置过”但无法验证。
  if (!/^[A-Za-z0-9+/=]{20,}$/.test(cfg.fixedHash)) cfg.fixedHash = "";
  if (!/^[A-Za-z0-9+/=]{20,}$/.test(cfg.tempHash)) {
    cfg.tempPassword = generateTempPassword();
    cfg.tempSalt = randomBytes(16).toString("base64");
    cfg.tempHash = derivePasswordKey(cfg.tempPassword, cfg.tempSalt).toString("base64");
  }
  try {
    // 密钥对必须能配对，否则重新生成（历史里的 pin 会让旧设备提示身份变化）。
    const priv = createPrivateKey(cfg.identityPrivateKey);
    const pub = createPublicKey(cfg.identityPublicKey);
    if (priv.asymmetricKeyType !== "ed25519" || pub.asymmetricKeyType !== "ed25519") throw new Error("bad key");
  } catch {
    const identity = generateKeyPairSync("ed25519");
    cfg.identityPrivateKey = identity.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    cfg.identityPublicKey = identity.publicKey.export({ type: "spki", format: "pem" }).toString();
  }
  return cfg;
}

function normalizePort(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

export function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    /* 首次运行 / 损坏 */
  }
  const cfg = normalizeConfig(raw);
  // 首次运行、文件损坏或旧字段归一化后都落盘一次，避免设备身份只在内存里变化。
  saveConfig(cfg);
  return cfg;
}

export function saveConfig(cfg) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = CONFIG_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, CONFIG_FILE);
  } catch (e) {
    process.stderr.write(`[lan-remote] 保存配置失败: ${e?.message || e}\n`);
  }
}

export function setFixedPassword(cfg, password) {
  if (!isFixedPassword(password)) throw new Error("固定密码需要 8–32 个字符");
  cfg.fixedSalt = randomBytes(16).toString("base64");
  cfg.fixedHash = derivePasswordKey(password, cfg.fixedSalt).toString("base64");
  cfg.fixedSetAt = Date.now();
  saveConfig(cfg);
}

export function rotateTempPassword(cfg) {
  const password = generateTempPassword();
  cfg.tempPassword = password;
  cfg.tempSalt = randomBytes(16).toString("base64");
  cfg.tempHash = derivePasswordKey(password, cfg.tempSalt).toString("base64");
  cfg.tempEpoch += 1;
  cfg.tempRotatedAt = Date.now();
  saveConfig(cfg);
  return password;
}

export function publicControl(cfg) {
  const expiresAt = cfg.tempRotatedAt + cfg.rotateMinutes * 60 * 1000;
  return {
    code: cfg.controlCode,
    codeFormatted: formatControlCode(cfg.controlCode),
    tempPassword: cfg.tempPassword,
    tempPasswordFormatted: formatTempPassword(cfg.tempPassword),
    tempEpoch: cfg.tempEpoch,
    tempExpiresAt: expiresAt,
    rotateMinutes: cfg.rotateMinutes,
    fixedPasswordSet: Boolean(cfg.fixedHash),
  };
}

/* ======================= 历史 ======================= */

export function loadHistory() {
  try {
    const raw = JSON.parse(readFileSync(HISTORY_FILE, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x) => x && typeof x === "object")
      .map((x) => ({
        id: String(x.id ?? ""),
        name: sanitizeDeviceName(x.name),
        host: String(x.host ?? ""),
        port: Number(x.port) || 0,
        identityPub: String(x.identityPub ?? ""),
        authMode: x.authMode === "fixed" ? "fixed" : "temp",
        authKeyBlob: String(x.authKeyBlob ?? ""),
        authSalt: String(x.authSalt ?? ""),
        passwordEpoch: Number(x.passwordEpoch) || 0,
        lastCode: String(x.lastCode ?? ""),
        lastConnectedAt: Number(x.lastConnectedAt) || 0,
        connectCount: Number(x.connectCount) || 0,
      }))
      .filter((x) => /^[a-f0-9]{16,64}$/.test(x.id) && x.host && x.port)
      .slice(0, MAX_HISTORY);
  } catch {
    return [];
  }
}

export function saveHistory(history) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = HISTORY_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(history.slice(0, MAX_HISTORY), null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, HISTORY_FILE);
  } catch (e) {
    process.stderr.write(`[lan-remote] 保存连接历史失败: ${e?.message || e}\n`);
  }
}

/* ======================= 安全日志 ======================= */

export function loadAudit() {
  try {
    const raw = JSON.parse(readFileSync(AUDIT_FILE, "utf8"));
    return Array.isArray(raw) ? raw.slice(0, MAX_AUDIT) : [];
  } catch {
    return [];
  }
}

export function saveAudit(list) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = AUDIT_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(list.slice(0, MAX_AUDIT), null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, AUDIT_FILE);
  } catch {
    /* ignore */
  }
}

export { MAX_HISTORY, MAX_AUDIT };
