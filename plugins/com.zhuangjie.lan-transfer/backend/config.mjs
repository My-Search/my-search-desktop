/**
 * 局域网互传 —— 配置与设备身份。
 *
 * 所有可变状态都落在宿主的插件私有数据目录（MS_PLUGIN_DATA_DIR）：
 *   config.json    用户设置 + 设备身份（deviceId 首次启动随机生成，之后稳定）
 *   history.json   最近传输记录（只保留 UI 需要的摘要，不存文件内容）
 *
 * 为什么 deviceId 要稳定：对端把「信任」记在 id 上，而不是 IP（DHCP 会换地址），
 * 同一台设备换了网络也应继续被信任。
 *
 * 口令以明文存在 config.json：后台进程拿不到宿主的 DPAPI 接口（ms.system.* 只
 * 对前端开放），而开机自启的后台必须在界面未打开时也能解密收到的数据。这是
 * 一个明确取舍，README 里对用户写清楚；文件本身落在应用数据目录内。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isIPv4 } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.MS_PLUGIN_DATA_DIR || join(HERE, "..", ".data");
export const CONFIG_FILE = join(DATA_DIR, "config.json");
export const HISTORY_FILE = join(DATA_DIR, "history.json");

/** HTTP 传输端口默认值；0 表示由系统分配（测试/端口冲突兜底） */
export const DEFAULT_HTTP_PORT = 45921;
/** UDP 发现端口（组播与广播共用） */
export const DEFAULT_UDP_PORT = 45920;

const MAX_NAME = 32;
const MAX_TRUSTED = 200;
const MAX_MANUAL = 50;

function defaultReceiveDir() {
  try {
    return join(homedir(), "Downloads", "局域网互传");
  } catch {
    return join(DATA_DIR, "inbox");
  }
}

export function defaultConfig() {
  return {
    deviceId: randomBytes(8).toString("hex"),
    deviceName: sanitizeDeviceName(hostname()),
    serviceEnabled: true,
    httpPort: DEFAULT_HTTP_PORT,
    udpPort: DEFAULT_UDP_PORT,
    discovery: true,
    encryption: false,
    passphrase: "",
    receivePolicy: "trusted",
    receiveDir: defaultReceiveDir(),
    trusted: [],
    manualPeers: [],
  };
}

/** 设备名：去掉控制字符与首尾空白，限长；空值退回固定文案 */
export function sanitizeDeviceName(value) {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
  return s || "我的设备";
}

function normalizePort(value, fallback, { allowZero = false } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  if (allowZero && n === 0) return 0;
  if (n < 1 || n > 65535) return fallback;
  return n;
}

function normalizeTrusted(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id ?? "").trim();
    if (!/^[a-f0-9]{12,64}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: sanitizeDeviceName(item.name),
      at: Number.isFinite(Number(item.at)) ? Number(item.at) : Date.now(),
    });
    if (out.length >= MAX_TRUSTED) break;
  }
  return out;
}

function normalizeManualPeers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const address = String(item?.address ?? "").trim();
    const port = normalizePort(item?.port, DEFAULT_HTTP_PORT);
    if (!isIPv4(address)) continue;
    const key = address + ":" + port;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ address, port });
    if (out.length >= MAX_MANUAL) break;
  }
  return out;
}

/**
 * 把任意读到的 JSON 归一化成合法配置（永不抛错）。
 * 缺字段用默认值，非法值静默回退——配置坏了也要能启动，界面里再让用户改。
 */
export function normalizeConfig(raw) {
  const base = defaultConfig();
  const src = raw && typeof raw === "object" ? raw : {};
  const deviceId = String(src.deviceId ?? "");
  const cfg = {
    deviceId: /^[a-f0-9]{12,64}$/.test(deviceId) ? deviceId : base.deviceId,
    deviceName: sanitizeDeviceName(src.deviceName ?? base.deviceName),
    serviceEnabled: src.serviceEnabled !== false,
    httpPort: normalizePort(src.httpPort, DEFAULT_HTTP_PORT, { allowZero: true }),
    udpPort: normalizePort(src.udpPort, DEFAULT_UDP_PORT),
    discovery: src.discovery !== false,
    encryption: src.encryption === true,
    passphrase: String(src.passphrase ?? "").slice(0, 128),
    receivePolicy: ["ask", "trusted", "all"].includes(src.receivePolicy)
      ? src.receivePolicy
      : base.receivePolicy,
    receiveDir: defaultReceiveDir(),
    trusted: normalizeTrusted(src.trusted),
    manualPeers: normalizeManualPeers(src.manualPeers),
  };
  const dir = String(src.receiveDir ?? "").trim();
  if (dir && isAbsolute(dir)) cfg.receiveDir = resolve(dir);
  // 开了加密却没有口令：保持开关现状，由服务端拒绝加密请求并在界面提示补口令，
  // 绝不静默退化成明文传输。
  return cfg;
}

/** 确保接收目录存在；失败时退回插件数据目录下的 inbox，并返回是否用了兜底 */
export function ensureReceiveDir(cfg) {
  const candidates = [cfg.receiveDir, join(DATA_DIR, "inbox")];
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true });
      if (statSync(dir).isDirectory()) {
        cfg.receiveDir = resolve(dir);
        return { ok: true, fallback: dir !== candidates[0] };
      }
    } catch {
      /* 试下一个 */
    }
  }
  return { ok: false, fallback: false };
}

export function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch {
    /* 首次运行或文件损坏：用默认值 */
  }
  const cfg = normalizeConfig(raw);
  ensureReceiveDir(cfg);
  // 首次运行（或损坏重建）立刻落盘，deviceId 才能稳定
  if (!existsSync(CONFIG_FILE)) saveConfig(cfg);
  return cfg;
}

/** 原子写配置：先写 .tmp 再 rename，避免断电留下半截 JSON */
export function saveConfig(cfg) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = CONFIG_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, CONFIG_FILE);
  } catch (e) {
    process.stderr.write(`[lan-transfer] 保存配置失败: ${e?.message || e}\n`);
  }
}

/** 发给前端的设置副本（口令原样返回：它是本机用户自己的口令，界面用密码框展示） */
export function publicSettings(cfg) {
  return {
    deviceId: cfg.deviceId,
    deviceName: cfg.deviceName,
    serviceEnabled: cfg.serviceEnabled,
    httpPort: cfg.httpPort,
    udpPort: cfg.udpPort,
    discovery: cfg.discovery,
    encryption: cfg.encryption,
    hasPassphrase: Boolean(cfg.passphrase),
    passphrase: cfg.passphrase,
    receivePolicy: cfg.receivePolicy,
    receiveDir: cfg.receiveDir,
    trusted: cfg.trusted.slice(),
  };
}

export const CONFIG_LIMITS = {
  maxName: MAX_NAME,
  maxTrusted: MAX_TRUSTED,
  maxManualPeers: MAX_MANUAL,
};
