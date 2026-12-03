/**
 * 局域网远控 —— 后台进程（JSON-RPC over stdin/stdout, NDJSON）。
 *
 * 架构：
 *   被控端 TCP :45931 + UDP 发现 :45930；查看器 TCP 连过去。
 *   抓屏/键鼠/DPAPI 全部交给同目录 bin/ms-remote-agent.exe，Node 只负责网络与鉴权。
 *   本机会话窗口通过 127.0.0.1 随机端口读取 MJPEG，不把大帧塞进宿主通知总线。
 */
import { mkdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { platform } from "node:os";
import { basename } from "node:path";
import { createInterface } from "node:readline";

import {
  derivePasswordKey,
  formatControlCode,
  generateControlCode,
  isValidControlCode,
  normalizeControlCode,
} from "./codes.mjs";
import {
  DATA_DIR,
  loadAudit,
  loadConfig,
  loadHistory,
  publicControl,
  rotateTempPassword,
  saveAudit,
  saveConfig,
  saveHistory,
  setFixedPassword,
} from "./config.mjs";
import { connectRemote, RemoteSession } from "./client.mjs";
import { CLIP_TEXT_LIMIT, decodeClipImage, describeImage, encodeClipImage, hashBytes, hashText } from "./clip.mjs";
import { Discovery, externalIPv4Interfaces } from "./discovery.mjs";
import { dropDirAtScreen } from "./droptarget.mjs";
import { Helper } from "./helper.mjs";
import { KeyboardHook } from "./keyboard-hook.mjs";
import { SessionHub } from "./hub.mjs";
import { normalizeCaptureFps, normalizeCaptureQuality, publicQuality, CAPTURE_PRESETS, CAPTURE_FPS_OPTIONS } from "./quality.mjs";
import { ControlServer } from "./server.mjs";
import { PullReceiver } from "./pull.mjs";
import { receiveDir, startFileBatch } from "./transfer.mjs";

import { PLUGIN_VERSION } from "./version.mjs";
const OS = platform();

/* ======================= 通道 ======================= */

let ready = false;
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}
function error(id, message) {
  send({ jsonrpc: "2.0", id, error: { message: String(message) } });
}
function notify(method, params) {
  if (!ready) return;
  send({ jsonrpc: "2.0", method, params });
}
function log(level, message) {
  try {
    process.stderr.write(`[lan-remote] ${message}\n`);
  } catch {
    /* ignore */
  }
  notify("log", { level, message: String(message) });
}

/* ======================= 状态 ======================= */

const cfg = loadConfig();
let history = loadHistory();
let audit = loadAudit();
let helper = null;
let screen = { width: 0, height: 0 };
let helperReady = false;
let discovery = null;
let server = null;
let statusError = null;
let readyStarted = false;
let shuttingDown = false;
let rotateTimer = null;

/**
 * 主动远控会话集合：sessionId -> out。
 *
 * 1.0.18 起支持「一个窗口多个标签」，因此不能再有单个 activeOut；
 * UI 用 sessionId 指定操作哪一路，未指定的旧调用回退到最近建立的一路。
 */
const outs = new Map();
/** 会话窗口最近一次心跳上报的 sessionId -> 时间（窗口崩溃时用来收尸）。 */
let viewerAlive = { seen: false, at: 0, last: new Map() };
let reapTimer = null;
let leaseTimer = null;

/** 同时在线的主动会话上限：每个会话约 2 个 loopback 端口 + 一条 TCP 连接。 */
const MAX_OUT_SESSIONS = 8;
/** 会话窗口多久没上报心跳就把没被上报的会话视为孤儿。 */
const VIEWER_ALIVE_GRACE_MS = 12000;

/** 键盘钩子续租宽限：窗口在后台被节流/崩溃后，最多这么久就自动把键盘还给本机。 */
const KEYBOARD_RENEW_GRACE_MS = 6000;

/* ---------------- 剪贴板同步 ---------------- */
const CLIP_POLL_MS = 800;
let clipTimer = null;
let clipSeq = 0;
let clipHash = "";
let clipBusy = false;
let clipFallbackAt = 0;

/** 远端目录浏览：reqId -> 等待中的请求。 */
const dirWaiters = new Map();
const E_PEER_OLD = "E_PEER_OLD";
const PEER_OLD_MESSAGE = `对端版本较旧，不支持这个功能；请把两端都升级到 ${PLUGIN_VERSION} 或更新版本`;

/**
 * 把本机剪贴板推给所有打开了同步的会话。
 * 文本和图片都同步；只在内容真的变了才发，和自己刚写入的内容一致就不发（防止两端来回弹）。
 */
async function pushLocalClipboard() {
  if (!helperReady || clipBusy) return false;
  const targets = liveOuts().filter((o) => o.clipSync);
  if (!targets.length) return false;
  clipBusy = true;
  try {
    const kind = await helper.clipKind();
    if (kind.seq) clipSeq = kind.seq;
    // 有文本就先发文本：从 Word/网页复制带格式内容时，文本比“整页截图”更有用。
    if (kind.text) {
      const got = await helper.clipGet(CLIP_TEXT_LIMIT);
      const text = got.text || "";
      if (!text) return false;
      const hash = hashText(text);
      if (hash === clipHash) return false;
      clipHash = hash;
      for (const out of targets) out.session.sendClipboard(text);
      log("info", `已把本机剪贴板发给 ${targets.map((t) => t.peerName).join("、")}（${text.length} 字符）`);
      notify("clipboard", { direction: "out", chars: text.length, sessionId: targets[0].session.sessionId });
      return true;
    }
    if (kind.image) {
      const img = await helper.clipGetImage();
      const hash = `i:${hashBytes(img.dib)}`;
      if (hash === clipHash) return false;
      const payload = encodeClipImage(img.dib, img.w, img.h);
      clipHash = hash;
      for (const out of targets) out.session.sendClipboardImage(payload);
      const desc = describeImage(img.w, img.h, img.dib.length);
      log("info", `已把本机剪贴板图片发给 ${targets.map((t) => t.peerName).join("、")}（${desc}）`);
      notify("clipboard", { direction: "out", image: true, w: img.w, h: img.h, sessionId: targets[0].session.sessionId });
      return true;
    }
    clipHash = "";
    return false;
  } catch (e) {
    log("debug", `读取本机剪贴板失败: ${e?.message || e}`);
    return false;
  } finally {
    clipBusy = false;
  }
}

/** 轮询本机剪贴板：先用序列号判断有没有变，变了才去读内容。 */
async function pollLocalClipboard() {
  if (!helperReady || clipBusy) return;
  if (!liveOuts().some((o) => o.clipSync)) return;
  try {
    let seq = 0;
    try {
      seq = await helper.clipSeq();
    } catch {
      /* 取不到序列号就退化成按内容比对 */
    }
    if (seq) {
      if (seq === clipSeq) return;
      clipSeq = seq;
    } else {
      // 序列号恒为 0 的环境：降频读取内容，别让同步变成“开着但永远不动”。
      const now = Date.now();
      if (now - clipFallbackAt < 2000) return;
      clipFallbackAt = now;
    }
    await pushLocalClipboard();
  } catch {
    /* 下一轮再试 */
  }
}

function ensureClipTimer() {
  if (clipTimer) return;
  clipTimer = setInterval(() => {
    void pollLocalClipboard();
  }, CLIP_POLL_MS);
  clipTimer.unref?.();
}

/** 打开同步时给当前剪贴板记个指纹，避免刚打开就把旧内容再推一遍。 */
async function primeLocalClipHash() {
  try {
    const kind = await helper.clipKind();
    if (kind.seq) clipSeq = kind.seq;
    if (kind.text) {
      const got = await helper.clipGet(CLIP_TEXT_LIMIT);
      clipHash = got.text ? hashText(got.text) : "";
      return;
    }
    if (kind.image) {
      const img = await helper.clipGetImage();
      clipHash = `i:${hashBytes(img.dib)}`;
      return;
    }
    clipHash = "";
  } catch {
    clipHash = "";
  }
}

/** 对端推来的剪贴板（文本或图片）：写进本机剪贴板，并把指纹记下来避免回弹。 */
async function applyRemoteClipboard(out, data) {
  if (!helperReady || !data) return;
  if (data.kind === "image" || data.dib) {
    try {
      const img = decodeClipImage(data);
      const hash = `i:${hashBytes(img.dib)}`;
      if (hash === clipHash) return;
      await helper.clipSetImage(img.dib);
      clipHash = hash;
      clipSeq = await helper.clipSeq();
      const desc = describeImage(img.w, img.h, img.dib.length);
      notify("clipboard", {
        direction: "in",
        image: true,
        w: img.w,
        h: img.h,
        sessionId: out.session.sessionId,
        peerName: out.peerName,
      });
      log("info", `已接收 ${out.peerName} 的剪贴板图片（${desc}）`);
    } catch (e) {
      log("warn", `写入剪贴板图片失败: ${e?.message || e}`);
    }
    return;
  }
  const value = String(data.text ?? "");
  if (!value) return;
  const hash = hashText(value);
  if (hash === clipHash) return;
  try {
    await helper.clipSet(value);
    clipHash = hash;
    clipSeq = await helper.clipSeq();
    notify("clipboard", {
      direction: "in",
      chars: value.length,
      sessionId: out.session.sessionId,
      peerName: out.peerName,
    });
    log("info", `已接收 ${out.peerName} 的剪贴板（${value.length} 字符）`);
  } catch (e) {
    log("debug", `写入剪贴板失败: ${e?.message || e}`);
  }
}

const helperLog = (level, message) => log(level, `helper: ${message}`);
const keyboardHook = new KeyboardHook((level, message) => log(level, `keyboard: ${message}`));
keyboardHook.on("exit", () => {
  for (const out of outs.values()) out.keyboardNative = false;
  notify("keyboard-capture", { active: false });
  notifyStatus();
});

function sessionLive(session) {
  return Boolean(session && !session.closed);
}

function liveOuts() {
  return [...outs.values()].filter((o) => sessionLive(o.session));
}

function outById(sessionId) {
  const wanted = String(sessionId || "");
  if (!wanted) return null;
  const out = outs.get(wanted);
  return out && sessionLive(out.session) ? out : null;
}

/** sessionId 为空时回退到最近建立的一路，兼容旧版会话窗口。 */
function resolveOut(sessionId) {
  const wanted = String(sessionId || "");
  if (wanted) return outById(wanted);
  const list = liveOuts().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  return list[0] || null;
}

/** 问被控端：这个归一化坐标下面那个条目的完整路径（拖拽取回用）。 */
function requestItemAt(out, nx, ny) {
  const reqId = randomBytes(6).toString("hex");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dirWaiters.delete(reqId);
      reject(Object.assign(new Error("对方没有响应落点解析"), { code: "E_PEER_TIMEOUT" }));
    }, 9000);
    timer.unref?.();
    dirWaiters.set(reqId, { resolve, reject, timer });
    if (!out.session.sendItemAt(reqId, nx, ny)) {
      clearTimeout(timer);
      dirWaiters.delete(reqId);
      reject(Object.assign(new Error("控制通道已断开"), { code: "E_SESSION_CLOSED" }));
    }
  });
}

function requestQualityChange(out, preset, fps) {
  const session = out?.session;
  if (!sessionLive(session)) return Promise.resolve({ ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
  if (!CAPTURE_PRESETS[preset]) return Promise.resolve({ ok: false, code: "E_QUALITY", message: "不支持的画质档位" });
  const nextFps = normalizeCaptureFps(fps, session.quality?.fps);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.off("quality", onQuality);
      resolve(value);
    };
    const onQuality = (data) => {
      if (data && data.ok) {
        finish({ ok: true, quality: data.quality || publicQuality(preset, nextFps) });
      } else {
        finish({ ok: false, code: data?.code || "E_QUALITY", message: data?.message || "画质切换失败" });
      }
    };
    const timer = setTimeout(() => finish({ ok: false, code: "E_TIMEOUT", message: "画质切换超时" }), 6000);
    session.once("quality", onQuality);
    if (!session.sendQuality(preset, nextFps)) finish({ ok: false, code: "E_NETWORK", message: "画质指令发送失败" });
  });
}

function requestDisplayChange(out, displayId) {
  const session = out?.session;
  if (!sessionLive(session)) {
    return Promise.resolve({ ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
  }
  const wanted = String(displayId || "");
  if (!wanted) return Promise.resolve({ ok: false, code: "E_DISPLAY", message: "请选择远端显示器" });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.off("display", onDisplay);
      resolve(value);
    };
    const onDisplay = (data) => {
      if (data && data.ok && data.display) {
        finish({
          ok: true,
          display: data.display,
          displays: data.displays || session.displays,
          screen: data.screen || session.screen,
        });
      } else {
        finish({
          ok: false,
          code: data?.code || "E_DISPLAY",
          message: data?.message || "切换显示器失败",
          displays: data?.displays || session.displays,
        });
      }
    };
    const timer = setTimeout(() => finish({ ok: false, code: "E_TIMEOUT", message: "切换显示器超时" }), 6000);
    session.once("display", onDisplay);
    if (!session.sendDisplay(wanted)) finish({ ok: false, code: "E_NETWORK", message: "显示器切换指令发送失败" });
  });
}

/**
 * 关闭一路主动会话：从集合摘除、停掉画面网关、通知 UI 关掉对应标签。
 * 键盘钩子是全局的，只有绑定在「当前接管的那一路」上时才释放。
 */
function closeOut(out, reason) {
  if (!out || !out.session) return false;
  const id = out.session.sessionId;
  if (outs.get(id) !== out) return false;
  outs.delete(id);
  clearTimeout(out.clipAckTimer);
  out.clipAckTimer = null;
  out.dragOut = null;
  out.pull?.dispose();
  if (out.keyboardNative) {
    out.keyboardNative = false;
    keyboardHook.stop();
    notify("keyboard-capture", { active: false });
  }
  // 没有任何远控会话了就把钩子进程一起收掉；只释放接管会留一个空转进程。
  if (!outs.size) keyboardHook.dispose();
  void out.hub?.stop();
  notify("session-end", {
    direction: "out",
    sessionId: id,
    peerName: out.peerName,
    peerId: out.peerId,
    reason,
  });
  notifyStatus();
  return true;
}

function reapStaleOuts() {
  for (const out of [...outs.values()]) {
    if (!sessionLive(out.session)) closeOut(out, "远控会话已结束");
  }
}

/**
 * 键盘钩子租约：会话窗口接管键盘期间必须每 2s 续租。
 * 窗口切到后台（定时器被节流）、崩溃、被强杀时续租会停，超过宽限就主动释放，
 * 避免钩子留在后台把整台机器的按键都吞到远控会话里。
 */
function reapKeyboardLease() {
  const now = Date.now();
  for (const out of outs.values()) {
    if (!out.keyboardNative) continue;
    if (now - (out.keyboardRenewAt || 0) <= KEYBOARD_RENEW_GRACE_MS) continue;
    keyboardHook.stop();
    for (const other of outs.values()) {
      other.keyboardNative = false;
      other.keyboardRenewAt = 0;
    }
    notify("keyboard-capture", { active: false });
    notifyStatus();
    log("warn", "键盘接管超时未续租，已自动释放");
    break;
  }
}

/**
 * 会话窗口心跳：窗口每次上报当前仍在显示的 sessionId 列表。
 * 窗口崩溃/被强杀时不会再上报，超过宽限期仍未出现的会话自动断开，
 * 避免后台留下幽灵会话。刚建立的会话不参与回收。
 */
function reapOrphans() {
  if (!viewerAlive.seen) return;
  const now = Date.now();
  for (const out of [...outs.values()]) {
    const id = out.session.sessionId;
    const seenAt = viewerAlive.last.get(id) || 0;
    // 只要在宽限期内被任一窗口上报过就保留；刚建立的会话也先留着。
    if (now - seenAt < VIEWER_ALIVE_GRACE_MS) continue;
    if (now - (out.startedAt || 0) < VIEWER_ALIVE_GRACE_MS) continue;
    out.session.close("会话窗口已关闭");
    closeOut(out, "会话窗口已关闭");
  }
}

function addAudit(entry) {
  audit.unshift({ at: Date.now(), ...entry });
  audit = audit.slice(0, 100);
  saveAudit(audit);
}

function addresses() {
  try {
    return [...new Set(externalIPv4Interfaces().map((x) => x.address))];
  } catch {
    return [];
  }
}

function publicHistory() {
  const peers = new Map((discovery ? discovery.snapshot() : []).map((p) => [p.id, p]));
  const livePeerIds = new Set(liveOuts().map((o) => o.peerId).filter(Boolean));
  return history.map((h) => {
    const live = peers.get(h.id);
    return {
      id: h.id,
      name: h.name,
      host: live?.host || h.host,
      port: live?.port || h.port,
      online: Boolean(live) || livePeerIds.has(h.id),
      identityPub: Boolean(h.identityPub),
      authMode: h.authMode,
      passwordEpoch: h.passwordEpoch,
      lastCode: h.lastCode ? formatControlCode(h.lastCode) : "",
      lastConnectedAt: h.lastConnectedAt,
      connectCount: h.connectCount,
    };
  }).sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0);
  });
}

function outSnapshot(out) {
  return {
    direction: "out",
    sessionId: out.session.sessionId,
    peerName: out.peerName,
    peerId: out.peerId,
    host: out.host,
    port: out.port,
    startedAt: out.startedAt,
    display: out.session.display || null,
  };
}

function activeSnapshot() {
  reapStaleOuts();
  const list = liveOuts().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (list.length) return outSnapshot(list[0]);
  if (server?.active && !server.active.closed) {
    return {
      direction: "in",
      sessionId: server.active.sessionId,
      peerName: server.active.peer.name,
      peerId: server.active.peer.id,
      host: server.active.peer.host,
      display: server.active.display || null,
    };
  }
  return null;
}

/** 所有主动会话（按建立时间排序），供 UI 渲染标签/多会话提示。 */
function outSnapshotList() {
  reapStaleOuts();
  return liveOuts()
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
    .map(outSnapshot);
}

function status() {
  return {
    ok: true,
    version: PLUGIN_VERSION,
    device: { id: cfg.deviceId, name: cfg.deviceName, addresses: addresses(), os: OS },
    captureQuality: publicQuality(cfg.captureQuality, cfg.captureFps),
    keyboardCapture: keyboardHook.capturingNow,
    // 钩子进程是否已预热（装好钩子待命）。预热后接管/释放只是一次管道写入。
    keyboardPrepared: keyboardHook.active,
    control: publicControl(cfg),
    service: {
      enabled: cfg.serviceEnabled,
      allowControl: cfg.allowControl,
      running: Boolean(server?.port),
      listenPort: server?.port || cfg.listenPort,
      listenPortConfigured: cfg.listenPort,
      portFallback: Boolean(server?.port && server.port !== cfg.listenPort),
      udpPort: cfg.udpPort,
      discoveryOk: Boolean(discovery),
      error: statusError || null,
      helperReady,
      screen,
    },
    history: publicHistory(),
    peers: discovery ? discovery.snapshot() : [],
    active: activeSnapshot(),
    actives: outSnapshotList(),
    activeCount: liveOuts().length,
    audit: audit.slice(0, 30),
  };
}

function notifyStatus() {
  notify("status", status());
}

function updateHistoryFromConnect(target) {
  const idx = history.findIndex((x) => x.id === target.peerId);
  const entry = {
    id: target.peerId,
    name: target.peerName,
    host: target.host,
    port: target.port,
    identityPub: target.identityPub,
    authMode: target.authMode,
    authKeyBlob: target.authKeyBlob || "",
    authSalt: target.authSalt || "",
    passwordEpoch: target.passwordEpoch,
    lastCode: target.code,
    lastConnectedAt: Date.now(),
    connectCount: 1,
  };
  if (idx >= 0) {
    entry.connectCount = (history[idx].connectCount || 0) + 1;
    // 某些情况下本次没能重新保护凭据（例如 helper 暂不可用），不要丢掉旧凭据。
    if (!entry.authKeyBlob && history[idx].authKeyBlob) {
      entry.authKeyBlob = history[idx].authKeyBlob;
      entry.authSalt = history[idx].authSalt || entry.authSalt;
    }
    history.splice(idx, 1);
  }
  history.unshift(entry);
  history = history.slice(0, 30);
  saveHistory(history);
}

/* ======================= 服务生命周期 ======================= */

function beginRotateTimer() {
  clearInterval(rotateTimer);
  rotateTimer = setInterval(() => {
    if (Date.now() - cfg.tempRotatedAt >= cfg.rotateMinutes * 60 * 1000) {
      const p = rotateTempPassword(cfg);
      log("info", `临时密码已自动更换（第 ${cfg.tempEpoch} 轮）`);
      notify("password-changed", publicControl(cfg));
      notifyStatus();
      void p;
    }
  }, 30000);
}

async function stopServices() {
  if (discovery) {
    discovery.stop();
    discovery = null;
  }
  if (server) {
    await server.stop();
    server = null;
  }
}

async function startServices() {
  await stopServices();
  statusError = null;
  if (!cfg.serviceEnabled) {
    log("info", "远控服务未开启（可在插件设置里打开）");
    notifyStatus();
    return;
  }
  server = new ControlServer({
    getConfig: () => cfg,
    getScreen: () => screen,
    getHelperReady: () => helperReady,
    helper,
    notify: (method, params) => {
      notify(method, params);
      if (method === "session-start" || method === "session-end") notifyStatus();
    },
    audit: (entry) => {
      addAudit(entry);
      notify("audit", { entry });
    },
    log: (level, message) => log(level, message),
  });
  const r = await server.start();
  if (!r.ok) {
    statusError = r.error;
    server = null;
    log("error", statusError);
    notifyStatus();
    return;
  }
  if (r.fallback) log("warn", `控制端口被占用，已改用 ${r.port}`);
  discovery = new Discovery({
    udpPort: cfg.udpPort,
    getSelf: () => ({
      id: cfg.deviceId,
      name: cfg.deviceName,
      port: server?.port || 0,
      version: PLUGIN_VERSION,
      os: OS,
    }),
    onChange: (peers) => notify("peers-changed", { peers }),
    log: (level, message) => log(level, message),
  });
  const d = await discovery.start();
  if (!d.ok) {
    log("warn", d.error || "UDP 发现启动失败（可用历史 IP 直连）");
  }
  log("info", `服务已启动：TCP ${server.port} / UDP ${cfg.udpPort}`);
  notifyStatus();
}

/* ======================= 查看器连接 ======================= */

async function targetFromParams(params) {
  const p = params || {};
  if (p.peerId) {
    const h = history.find((x) => x.id === String(p.peerId));
    if (!h) throw new Error("历史设备不存在");
    return {
      host: String(p.host || h.host),
      port: Number(p.port || h.port),
      code: String(p.code || h.lastCode),
      peerId: h.id,
      peerName: h.name,
      identityPub: h.identityPub,
      authMode: p.authMode || h.authMode,
      passwordEpoch: p.passwordEpoch != null ? Number(p.passwordEpoch) : h.passwordEpoch,
      authKeyBlob: h.authKeyBlob,
      authSalt: h.authSalt,
      fromHistory: true,
    };
  }
  const host = String(p.host || "").trim();
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) throw new Error("请输入对方 IPv4 地址（如 192.168.1.5）");
  const port = Number(p.port) || 45931;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("端口不合法");
  const code = normalizeControlCode(p.code);
  if (!isValidControlCode(code)) throw new Error("控制码是 9 位数字，请检查输入");
  return {
    host,
    port,
    code,
    peerId: "",
    peerName: host,
    identityPub: "",
    authMode: p.authMode === "fixed" ? "fixed" : "temp",
    passwordEpoch: Number(p.passwordEpoch) || 0,
    authKeyBlob: "",
    authSalt: "",
    fromHistory: false,
  };
}

async function doConnect(params) {
  reapStaleOuts();
  const p = params || {};
  // 同一台设备只保留一个标签：重复连接只会得到两条相同画面，反而分不清键鼠发往哪里。
  // 这个判断必须在握手之前做——对方已经在本机的控制下，再握手只会回 E_DEVICE_BUSY，
  // 用户看到的就成了“对方被别的设备控制”，反而误导。
  const wantPeer = String(p.peerId || "");
  const wantHost = String(p.host || "");
  const wantPort = Number(p.port) || 0;
  const dupEarly = liveOuts().find((o) => (
    (wantPeer && o.peerId === wantPeer) ||
    (!wantPeer && wantHost && o.host === wantHost && (!wantPort || o.port === wantPort))
  ));
  if (dupEarly) {
    return {
      ok: false,
      code: "E_ALREADY_CONNECTED",
      message: `已经连接到 ${dupEarly.peerName || wantHost}，请直接在会话窗口切换标签`,
      sessionId: dupEarly.session.sessionId,
    };
  }
  if (liveOuts().length >= MAX_OUT_SESSIONS) {
    return {
      ok: false,
      code: "E_TOO_MANY",
      message: `同时最多连接 ${MAX_OUT_SESSIONS} 台设备，请先断开一个标签`,
    };
  }
  const target = await targetFromParams(params);
  if (target.peerId) {
    const dup = liveOuts().find((o) => o.peerId === target.peerId);
    if (dup) {
      return {
        ok: false,
        code: "E_ALREADY_CONNECTED",
        message: `已经连接到 ${dup.peerName || target.peerName}，请直接在会话窗口切换标签`,
        sessionId: dup.session.sessionId,
      };
    }
  }
  const password = String(p.password ?? "");
  let authKey = null;
  // 用户这次显式输入了新密码时优先用新密码；否则才用历史里 DPAPI 保护的凭据。
  if (!password && target.authKeyBlob && helperReady) {
    try {
      const blob = await helper.unprotect(target.authKeyBlob);
      if (blob.length === 32) authKey = blob;
    } catch {
      /* 凭据失效，回退到让用户输入密码 */
    }
  }
  if (!authKey && !password) {
    throw Object.assign(new Error(target.authMode === "fixed" ? "需要输入固定密码" : "需要输入临时密码"), {
      code: "E_PASSWORD_REQUIRED",
    });
  }

  let conn;
  try {
    conn = await connectRemote({
      host: target.host,
      port: target.port,
      code: target.code,
      viewerId: cfg.deviceId,
      viewerName: cfg.deviceName,
      identityPub: target.identityPub,
      authMode: target.authMode,
      password,
      authKey,
      passwordEpoch: target.passwordEpoch,
      quality: normalizeCaptureQuality(p.quality),
      fps: normalizeCaptureFps(p.fps, cfg.captureFps),
      cursorOverlay: true,
    });
  } catch (e) {
    const code = e?.code || "E_NETWORK";
    addAudit({ type: "out", result: "fail", host: target.host, peerName: target.peerName, error: code });
    notify("audit", { entry: audit[0] });
    return { ok: false, code, message: e?.message || String(e) };
  }

  const session = new RemoteSession({
    socket: conn.socket,
    reader: conn.reader,
    key: conn.key,
    sendState: conn.sendState,
    ready: conn.ready,
    challenge: conn.challenge,
    viewerId: cfg.deviceId,
    viewerName: cfg.deviceName,
    authMode: target.authMode,
    authKey: null,
    host: target.host,
    port: target.port,
  });
  session.on("warn", (m) => log("warn", m));
  session.on("clip", (data) => {
    void applyRemoteClipboard(out, data || {});
  });
  session.on("clip-watch-ack", (data) => {
    const on = data?.on === true;
    out.clipAck = true;
    clearTimeout(out.clipAckTimer);
    out.clipAckTimer = null;
    log("info", `对端确认剪贴板同步${on ? "已开启" : "已关闭"}`);
  });
  session.on("fs-list", (data) => {
    const reqId = String(data?.reqId || "");
    const waiter = dirWaiters.get(reqId);
    if (!waiter) return;
    dirWaiters.delete(reqId);
    clearTimeout(waiter.timer);
    if (data.ok === true) waiter.resolve(data);
    else waiter.reject(Object.assign(new Error(data.message || "对方无法读取这个目录"), { code: "E_FS" }));
  });
  session.on("drop-target", (data) => {
    const reqId = String(data?.reqId || "");
    const waiter = dirWaiters.get(reqId);
    if (!waiter) return;
    dirWaiters.delete(reqId);
    clearTimeout(waiter.timer);
    waiter.resolve(data);
  });
  session.on("item-at", (data) => {
    const reqId = String(data?.reqId || "");
    const waiter = dirWaiters.get(reqId);
    if (!waiter) return;
    dirWaiters.delete(reqId);
    clearTimeout(waiter.timer);
    waiter.resolve(data);
  });
  // 反向取回的分块（远端 → 本机），由 PullReceiver 落盘。
  session.on("pull", (data) => {
    if (out.pull) out.pull.handle(session, data);
  });

  // 先占位，保证 hub 的回调里能按 session 找到自己这一路。
  const out = {
    session,
    hub: null,
    urls: null,
    peerId: session.peer?.id || target.peerId || "",
    peerName: session.peer?.name || target.peerName,
    host: target.host,
    port: target.port,
    startedAt: Date.now(),
    authKey,
    // 这一路是否持有本机的全局键盘钩子；续租时间用于识别“窗口已失焦/崩溃”。
    keyboardNative: false,
    keyboardRenewAt: 0,
    // 这一路是否打开了剪贴板同步（双向：本机↔对端）。
    clipSync: false,
    // 反向取回（远端 → 本机）：每路会话一个接收器，落盘到本机接收目录。
    pull: null,
  };
  out.pull = new PullReceiver({ notify, log, dir: receiveDir() });

  const hub = new SessionHub({
    onInput: (data) => {
      if (!sessionLive(session)) return false;
      if (!data || typeof data !== "object") return false;
      if (data.t === "mouse") {
        return session.sendInput({
          t: "mouse",
          action: ["move", "down", "up", "wheel"].includes(data.action) ? data.action : "move",
          button: ["left", "right", "middle"].includes(data.button) ? data.button : "left",
          nx: Number(data.nx) || 0,
          ny: Number(data.ny) || 0,
          delta: Number(data.delta) || 0,
        });
      }
      if (data.t === "key") {
        return session.sendInput({ t: "key", vk: Number(data.vk) || 0, down: data.down !== false });
      }
      return false;
    },
    onDisconnect: () => session.close("用户从会话窗口断开"),
    // 多标签后，后台标签本来就没有 MJPEG 连接，不能用“无查看器”判死；
    // 窗口崩溃由 remote.alive 心跳兜底。
    onNoViewers: null,
    getState: () => ({
      ok: sessionLive(session),
      sessionId: session.sessionId,
      peerName: session.peer?.name || target.peerName,
      width: session.screen.width,
      height: session.screen.height,
      display: session.display,
      displays: session.displays,
    }),
  });
  out.hub = hub;
  const urls = await hub.start();
  out.urls = urls;
  outs.set(session.sessionId, out);
  // 会话一建立就预热键盘钩子（--idle，只装钩子不吞键），把 spawn+装钩子的
  // 几百毫秒提前铺掉；窗口聚焦时下发 on 即可瞬时接管。
  void keyboardHook.prepare().then((r) => {
    if (!r.ok) log("debug", `键盘钩子预热失败: ${r.message || r.code || ""}`);
  });
  session.attach({
    onFrame: (frame) => hub.setFrame(frame),
    onClose: (reason) => {
      closeOut(out, reason);
    },
  });
  if (!sessionLive(session)) {
    closeOut(out, "远控会话建立后立即结束");
    return { ok: false, code: "E_SESSION_CLOSED", message: "远控会话已结束，请重新连接" };
  }

  // 保存历史（所有模式的派生凭据都用 DPAPI 保护；临时密码轮换后旧凭据自动失效）
  let authKeyBlob = "";
  const authSalt = target.authMode === "fixed" ? conn.challenge.fixedSalt : conn.challenge.tempSalt;
  if (helperReady) {
    try {
      const keyBytes = authKey || (password ? derivePasswordKey(password, authSalt) : null);
      if (keyBytes && keyBytes.length === 32) authKeyBlob = await helper.protect(keyBytes);
    } catch (e) {
      log("warn", `保存密码凭据失败: ${e?.message || e}`);
    }
  }
  updateHistoryFromConnect({
    peerId: session.peer?.id || target.peerId,
    peerName: session.peer?.name || target.peerName,
    host: target.host,
    port: target.port,
    identityPub: conn.challenge.identityPub,
    authMode: target.authMode,
    authKeyBlob,
    authSalt,
    passwordEpoch: conn.challenge.epoch,
    code: target.code,
  });
  addAudit({ type: "out", result: "ok", host: target.host, peerName: session.peer?.name || target.peerName });
  notifyStatus();
  notify("session-start", {
    direction: "out",
    sessionId: session.sessionId,
    peerName: session.peer?.name || target.peerName,
    peerId: session.peer?.id,
    host: target.host,
  });
  return {
    ok: true,
    sessionId: session.sessionId,
    session: {
      sessionId: session.sessionId,
      peerName: session.peer?.name || target.peerName,
      peerId: session.peer?.id || "",
      host: target.host,
      port: target.port,
      screen: session.screen,
      display: session.display,
      displays: session.displays,
      quality: session.quality,
      cursorOverlay: session.cursorOverlay === true,
      ...urls,
    },
  };
}

/* ======================= 设置 ======================= */

function applySettings(params) {
  const p = params && typeof params === "object" ? params : {};
  const next = { ...cfg };
  if ("deviceName" in p) {
    const name = String(p.deviceName ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 32);
    if (!name) throw new Error("设备名称不能为空");
    next.deviceName = name;
  }
  if ("serviceEnabled" in p) next.serviceEnabled = p.serviceEnabled !== false;
  if ("allowControl" in p) next.allowControl = p.allowControl !== false;
  if ("captureQuality" in p) {
    const q = normalizeCaptureQuality(p.captureQuality);
    if (!publicQuality(q)) throw new Error("画质档位不合法");
    next.captureQuality = q;
    // 用户显式选过画质后，默认值迁移不再覆盖。
    next.qualityDefaultVersion = 2;
  }
  if ("captureFps" in p) {
    const fps = Number(p.captureFps);
    if (!Number.isInteger(fps) || !CAPTURE_FPS_OPTIONS.includes(fps)) {
      throw new Error(`帧率只支持 ${CAPTURE_FPS_OPTIONS.join("/")}`);
    }
    next.captureFps = fps;
  }
  if ("rotateMinutes" in p) {
    const n = Number(p.rotateMinutes);
    if (![10, 30, 60].includes(n)) throw new Error("临时密码轮换周期只支持 10/30/60 分钟");
    next.rotateMinutes = n;
  }
  if ("listenPort" in p) {
    const n = Number(p.listenPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("控制端口必须是 1-65535");
    next.listenPort = n;
  }
  if ("udpPort" in p) {
    const n = Number(p.udpPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("发现端口必须是 1-65535");
    next.udpPort = n;
  }
  const changedPorts = next.listenPort !== cfg.listenPort || next.udpPort !== cfg.udpPort;
  const changedEnabled = next.serviceEnabled !== cfg.serviceEnabled;
  Object.assign(cfg, next);
  saveConfig(cfg);
  return { restart: changedPorts || changedEnabled };
}

/* ======================= RPC ======================= */

async function handle(id, method, params) {
  switch (method) {
    case "init": {
      if (!readyStarted) {
        readyStarted = true;
        mkdirSync(DATA_DIR, { recursive: true });
        if (Date.now() - cfg.tempRotatedAt >= cfg.rotateMinutes * 60 * 1000) {
          rotateTempPassword(cfg);
        }
        beginRotateTimer();
        // 会话窗口心跳回收：窗口崩溃后不让会话在后台挂死。
        if (!reapTimer) {
          reapTimer = setInterval(() => {
            reapStaleOuts();
            reapOrphans();
          }, 4000);
          reapTimer.unref?.();
        }
        // 键盘钩子租约检查：窗口失焦/崩溃后必须尽快把键盘还给本机。
        if (!leaseTimer) {
          leaseTimer = setInterval(reapKeyboardLease, 2000);
          leaseTimer.unref?.();
        }
        ensureClipTimer();
        helper = new Helper(helperLog);
        helper.on("event", (msg) => {
          if (msg && msg.event === "stop_control") {
            const active = server && server.active;
            if (active && !active.closed) active.close("被控端手动结束远控");
          }
        });
        helper.on("exit", () => {
          helperReady = false;
          screen = { width: 0, height: 0 };
          notifyStatus();
        });
        try {
          const started = await helper.start();
          helperReady = true;
          const s = started?.hello?.screen;
          if (s && Number(s.w) > 0 && Number(s.h) > 0) {
            screen = { width: Number(s.w), height: Number(s.h) };
          }
          log("info", `辅助进程就绪：屏幕 ${screen.width}x${screen.height}`);
        } catch (e) {
          helperReady = false;
          log("error", `辅助进程不可用：${e?.message || e}（被控功能将不可用）`);
        }
        await startServices();
      }
      result(id, {
        ok: true,
        version: PLUGIN_VERSION,
        control: publicControl(cfg),
        service: { listenPort: server?.port || 0 },
      });
      ready = true;
      notifyStatus();
      return;
    }

    case "status":
      result(id, status());
      return;

    case "settings.get":
      result(id, { ok: true, settings: {
        deviceName: cfg.deviceName,
        serviceEnabled: cfg.serviceEnabled,
        allowControl: cfg.allowControl,
        rotateMinutes: cfg.rotateMinutes,
        captureQuality: cfg.captureQuality,
        captureFps: cfg.captureFps,
        listenPort: cfg.listenPort,
        udpPort: cfg.udpPort,
      }, status: status() });
      return;

    case "settings.set": {
      const r = applySettings(params);
      if (r.restart) await startServices();
      else {
        discovery?.announce(false);
        notifyStatus();
      }
      result(id, { ok: true, status: status() });
      return;
    }

    case "password.setFixed": {
      const password = String(params?.password ?? "");
      setFixedPassword(cfg, password);
      log("info", "固定密码已更新");
      notify("password-changed", publicControl(cfg));
      notifyStatus();
      result(id, { ok: true, control: publicControl(cfg) });
      return;
    }

    case "password.clearFixed": {
      cfg.fixedHash = "";
      cfg.fixedSetAt = 0;
      saveConfig(cfg);
      notify("password-changed", publicControl(cfg));
      notifyStatus();
      result(id, { ok: true, control: publicControl(cfg) });
      return;
    }

    case "password.rotateTemp": {
      rotateTempPassword(cfg);
      log("info", "临时密码已手动更换");
      notify("password-changed", publicControl(cfg));
      notifyStatus();
      result(id, { ok: true, control: publicControl(cfg) });
      return;
    }

    case "code.regenerate": {
      cfg.controlCode = generateControlCode();
      saveConfig(cfg);
      log("info", "控制码已更换");
      notify("password-changed", publicControl(cfg));
      notifyStatus();
      result(id, { ok: true, control: publicControl(cfg) });
      return;
    }

    case "peers.list":
      result(id, { ok: true, peers: discovery ? discovery.snapshot() : [] });
      return;

    case "peers.refresh":
      discovery?.announce(true);
      result(id, { ok: true, peers: discovery ? discovery.snapshot() : [] });
      return;

    case "remote.connect": {
      try {
        const r = await doConnect(params);
        result(id, r);
      } catch (e) {
        result(id, { ok: false, code: e?.code || "E_CONNECT", message: e?.message || String(e) });
      }
      return;
    }

    case "remote.sessions": {
      reapStaleOuts();
      const list = liveOuts()
        .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0))
        .map((out) => ({
          sessionId: out.session.sessionId,
          peerName: out.peerName,
          peerId: out.peerId,
          host: out.host,
          port: out.port,
          startedAt: out.startedAt,
          screen: out.session.screen,
          display: out.session.display,
          displays: out.session.displays,
          quality: out.session.quality,
          cursorOverlay: out.session.cursorOverlay === true,
          ...out.urls,
        }));
      result(id, { ok: true, sessions: list });
      return;
    }

    case "remote.alive": {
      const ids = Array.isArray(params?.sessionIds) ? params.sessionIds.map(String) : [];
      const now = Date.now();
      viewerAlive.seen = true;
      viewerAlive.at = now;
      for (const sid of ids) viewerAlive.last.set(sid, now);
      // 清掉早就断开的历史 id，避免这张表越积越大。
      for (const [sid, ts] of viewerAlive.last) {
        if (now - ts > VIEWER_ALIVE_GRACE_MS * 4) viewerAlive.last.delete(sid);
      }
      reapOrphans();
      result(id, { ok: true, count: liveOuts().length });
      return;
    }

    case "remote.disconnectAll": {
      const list = liveOuts();
      for (const out of list) {
        out.session.close("会话窗口已关闭");
        closeOut(out, "会话窗口已关闭");
      }
      result(id, { ok: true, closed: list.length });
      return;
    }

    case "remote.sessionInfo": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      result(id, {
        ok: true,
        sessionId: out.session.sessionId,
        peerName: out.peerName,
        peerId: out.peerId,
        host: out.host,
        port: out.port,
        startedAt: out.startedAt,
        screen: out.session.screen,
        display: out.session.display,
        displays: out.session.displays,
        quality: out.session.quality,
        cursorOverlay: out.session.cursorOverlay === true,
        clipboardSync: out.clipSync === true,
        clipboardAck: out.clipAck === true,
        receiveDir: receiveDir(),
        caps: out.session.caps,
        peerVersion: out.session.version || "",
        ...out.urls,
      });
      return;
    }

    case "remote.clipboardSync": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const on = params?.on !== false;
      if (on && !out.session.supports("clip")) {
        log("warn", "剪贴板同步失败：对端版本较旧");
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      if (on) {
        // 本机原生组件也可能是旧的（升级时 exe 被占用没换掉），先探一下再承诺。
        try {
          await helper.clipSeq();
        } catch (e) {
          log("warn", `本机原生组件不支持剪贴板: ${e?.message || e}`);
          result(id, {
            ok: false,
            code: "E_LOCAL_HELPER",
            message: "本机的原生组件没有剪贴板支持，请完全退出豆包后重开（或重装插件）再试",
          });
          return;
        }
      }
      out.clipSync = on;
      out.session.sendClipboardWatch(on);
      clearTimeout(out.clipAckTimer);
      out.clipAckTimer = null;
      out.clipAck = false;
      if (on && out.session.supports("clip-ack")) {
        // 对端会明确回执；长时间没回执说明这条链路没通，再补发一次并把结论写进日志。
        let retried = false;
        const arm = () => {
          out.clipAckTimer = setTimeout(() => {
            out.clipAckTimer = null;
            if (out.clipSync !== true || out.clipAck === true) return;
            if (!retried) {
              retried = true;
              out.session.sendClipboardWatch(true);
              arm();
              return;
            }
            log("warn", `对端 ${out.peerName} 未确认剪贴板同步，远端→本机方向可能收不到内容`);
          }, 2500);
          out.clipAckTimer.unref?.();
        };
        arm();
      } else if (on) {
        log("info", `剪贴板同步开启（对端 ${out.session.version || "未知版本"} 不回执，按已开启处理）`);
      }
      if (on && helperReady) {
        // 对齐“当前已知内容”，避免一开同步就把本地剪贴板里很久以前的内容推过去。
        await primeLocalClipHash();
        if (params?.force === true) await pushLocalClipboard();
        ensureClipTimer();
      }
      notify("clipboard-sync", { sessionId: out.session.sessionId, on });
      log("info", `剪贴板同步${on ? "开启" : "关闭"}`);
      result(id, { ok: true, on });
      return;
    }

    case "remote.sendFiles": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const paths = Array.isArray(params?.paths) ? params.paths : [];
      if (!out.session.supports("files")) {
        log("warn", "发送文件失败：对端版本较旧");
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      const dir = String(params?.dir || "").trim();
      try {
        const r = await startFileBatch({
          session: out.session,
          paths,
          dir,
          log,
          onProgress: (p) => notify("file-progress", { sessionId: out.session.sessionId, ...p }),
        });
        log("info", `开始发送 ${r.count} 个文件到 ${out.peerName}${dir ? `（${dir}）` : ""}`);
        // dir 为空表示按对端默认接收目录落盘；这里不能拿本机 receiveDir 冒充对端路径。
        result(id, { ok: true, ...r, dir, receiveDir: receiveDir() });
      } catch (e) {
        result(id, { ok: false, code: e?.code || "E_FILE", message: e?.message || "发送文件失败" });
      }
      return;
    }

    case "remote.listDir": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.session.supports("fs")) {
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      const path = String(params?.path || "");
      const reqId = randomBytes(6).toString("hex");
      const wait = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          dirWaiters.delete(reqId);
          reject(Object.assign(new Error("对方没有响应目录请求"), { code: "E_PEER_TIMEOUT" }));
        }, 6000);
        timer.unref?.();
        dirWaiters.set(reqId, { resolve, reject, timer });
      });
      if (!out.session.sendFsList(reqId, path)) {
        dirWaiters.delete(reqId);
        result(id, { ok: false, code: "E_SESSION_CLOSED", message: "控制通道已断开" });
        return;
      }
      try {
        const info = await wait;
        result(id, {
          ok: true,
          path: info.path || "",
          parent: info.parent ?? null,
          dirs: Array.isArray(info.dirs) ? info.dirs : [],
          roots: Array.isArray(info.roots) ? info.roots : [],
          common: Array.isArray(info.common) ? info.common : [],
        });
      } catch (e) {
        result(id, { ok: false, code: e?.code || "E_FS", message: e?.message || "无法读取目录" });
      }
      return;
    }

    case "remote.dropTarget": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.session.supports("drop")) {
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      const reqId = randomBytes(6).toString("hex");
      const wait = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          dirWaiters.delete(reqId);
          reject(Object.assign(new Error("对方没有响应落点解析"), { code: "E_PEER_TIMEOUT" }));
        }, 9000);
        timer.unref?.();
        dirWaiters.set(reqId, { resolve, reject, timer });
      });
      if (!out.session.sendDropTarget(reqId, params?.nx, params?.ny)) {
        const w = dirWaiters.get(reqId);
        if (w) clearTimeout(w.timer);
        dirWaiters.delete(reqId);
        result(id, { ok: false, code: "E_SESSION_CLOSED", message: "控制通道已断开" });
        return;
      }
      try {
        const info = await wait;
        result(id, { ok: info.ok === true, dir: String(info.dir || ""), point: info.point || null });
      } catch (e) {
        result(id, { ok: false, code: e?.code || "E_DROP", message: e?.message || "无法解析落点" });
      }
      return;
    }

    // 取回文件第一步：光标下面那个远端条目的完整路径。
    case "remote.pickAt": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.session.supports("drop")) {
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      const reqId = randomBytes(6).toString("hex");
      const wait = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          dirWaiters.delete(reqId);
          reject(Object.assign(new Error("对方没有响应落点解析"), { code: "E_PEER_TIMEOUT" }));
        }, 9000);
        timer.unref?.();
        dirWaiters.set(reqId, { resolve, reject, timer });
      });
      if (!out.session.sendItemAt(reqId, params?.nx, params?.ny)) {
        const w = dirWaiters.get(reqId);
        if (w) clearTimeout(w.timer);
        dirWaiters.delete(reqId);
        result(id, { ok: false, code: "E_SESSION_CLOSED", message: "控制通道已断开" });
        return;
      }
      try {
        const info = await wait;
        result(id, {
          ok: info.ok === true,
          path: String(info.path || ""),
          isDir: info.isDir === true,
          dir: String(info.dir || ""),
          point: info.point || null,
        });
      } catch (e) {
        result(id, { ok: false, code: e?.code || "E_PICK", message: e?.message || "无法解析光标下的文件" });
      }
      return;
    }

    // 取回文件第二步：请对端把这个文件回传过来（分块落在本机接收目录）。
    case "remote.pull": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.session.supports("drop")) {
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      const target = String(params?.path || "").trim();
      if (!target) {
        result(id, { ok: false, code: "E_BAD_PATH", message: "缺少要取回的文件路径" });
        return;
      }
      const reqId = randomBytes(6).toString("hex");
      // 指定落点（比如拖到某个文件夹上松手）：只对这一次取回生效。
      if (params?.dir) out.pull.expect(reqId, String(params.dir));
      if (!out.session.sendPull(reqId, target)) {
        result(id, { ok: false, code: "E_SESSION_CLOSED", message: "控制通道已断开" });
        return;
      }
      log("info", `开始从 ${out.peerName} 取回文件：${target}`);
      result(id, { ok: true, reqId });
      return;
    }

    // 拖拽取回第一步：鼠标已经拖出会话窗口。先在按下点松开（取消远端拖拽），
    // 同时解析按下点下面那个文件；松手位置等 drop 时再算。
    case "remote.dragOutBegin": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.session.supports("drop")) {
        result(id, { ok: false, code: E_PEER_OLD, message: PEER_OLD_MESSAGE });
        return;
      }
      const nx = Number(params?.nx);
      const ny = Number(params?.ny);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        result(id, { ok: false, code: "E_BAD_POINT", message: "缺少按下点坐标" });
        return;
      }
      if (out.dragOut) {
        result(id, { ok: true });
        return;
      }
      // 松手落在按下点：远端资源管理器的拖拽原地取消，不会把文件丢到别处。
      out.session.sendInput({ t: "mouse", action: "up", button: "left", nx, ny });
      out.dragOut = {
        press: { nx, ny },
        item: requestItemAt(out, nx, ny).catch((e) => ({ ok: false, message: e?.message || "无法解析光标下的文件" })),
      };
      result(id, { ok: true });
      return;
    }

    // 拖拽取回第二步：在本机松手。按屏幕落点找本机文件夹（或桌面），把文件取回到那里。
    case "remote.dragOutDrop": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const drag = out.dragOut;
      out.dragOut = null;
      if (!drag) {
        result(id, { ok: false, code: "E_NO_DRAG", message: "没有进行中的拖拽" });
        return;
      }
      const info = await drag.item;
      if (!info || info.ok !== true || !info.path) {
        const message = (info && info.message) || "按下点下面不是远端资源管理器里的文件";
        notify("drag-out", { ok: false, message });
        result(id, { ok: false, code: "E_PICK", message });
        return;
      }
      if (info.isDir) {
        const message = "只能取回文件：文件夹请先在远端压缩成一个包";
        notify("drag-out", { ok: false, message });
        result(id, { ok: false, code: "E_IS_DIR", message });
        return;
      }
      const x = Number(params?.x) || 0;
      const y = Number(params?.y) || 0;
      let dir = "";
      if (x > 0 || y > 0) {
        const spot = await dropDirAtScreen(x, y);
        if (spot.ok && spot.dir) dir = spot.dir;
        log("debug", `拖拽落点 ${x},${y} → ${spot.dir || spot.message}`);
      }
      const reqId = randomBytes(6).toString("hex");
      if (dir) out.pull.expect(reqId, dir);
      if (!out.session.sendPull(reqId, info.path)) {
        notify("drag-out", { ok: false, message: "控制通道已断开" });
        result(id, { ok: false, code: "E_SESSION_CLOSED", message: "控制通道已断开" });
        return;
      }
      const name = basename(info.path) || info.path;
      log("info", `拖拽取回：${name} → ${dir || "默认接收目录"}`);
      notify("drag-out", { ok: true, name, dir: dir || receiveDir(), fallback: !dir });
      result(id, { ok: true, name, dir: dir || receiveDir(), fallback: !dir });
      return;
    }

    case "remote.dragOutCancel": {
      const out = resolveOut(params?.sessionId);
      if (out && out.dragOut) out.dragOut = null;
      result(id, { ok: true });
      return;
    }

    case "remote.setDisplay": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const r = await requestDisplayChange(out, params?.display ?? params?.id);
      if (r.ok) notifyStatus();
      result(id, r);
      return;
    }

    case "remote.setQuality": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const preset = normalizeCaptureQuality(params?.quality || out.session.quality?.quality);
      const fps = normalizeCaptureFps(params?.fps, out.session.quality?.fps);
      const r = await requestQualityChange(out, preset, fps);
      if (r.ok) notifyStatus();
      result(id, r);
      return;
    }

    case "remote.keyboardCaptureStart": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.keyboardNative || !keyboardHook.capturingNow) {
        const r = await keyboardHook.start((key) => {
          if (!sessionLive(out.session) || !out.keyboardNative) return;
          out.session.sendInput({ t: "key", vk: Number(key.vk) || 0, down: Boolean(key.down) });
        });
        if (!r.ok) {
          result(id, r);
          return;
        }
        // 全局只能接管一套键盘：切换标签时旧的一路自动失效。
        for (const other of outs.values()) other.keyboardNative = false;
        out.keyboardNative = true;
      }
      // 续租时间：窗口每 2s 续一次；超过宽限没续就自动释放，避免钩子留在后台吞键。
      out.keyboardRenewAt = Date.now();
      notify("keyboard-capture", { active: true });
      notifyStatus();
      result(id, { ok: true, active: true });
      return;
    }

    case "remote.keyboardKeepalive": {
      const out = resolveOut(params?.sessionId);
      if (out && out.keyboardNative) {
        out.keyboardRenewAt = Date.now();
        result(id, { ok: true, active: true });
        return;
      }
      result(id, { ok: true, active: false });
      return;
    }

    case "remote.keyboardCaptureStop": {
      const idParam = String(params?.sessionId ?? "");
      // dispose=true 表示会话窗口正在关闭：连钩子进程一起收掉，不看当前持有者。
      // 否则只释放接管，进程留着，切回窗口时能瞬时再接管。
      if (params?.dispose === true) {
        keyboardHook.dispose();
        for (const other of outs.values()) {
          other.keyboardNative = false;
          other.keyboardRenewAt = 0;
        }
        notify("keyboard-capture", { active: false });
        notifyStatus();
        result(id, { ok: true, active: false });
        return;
      }
      // 已经切到别的标签时，旧标签迟到的 stop 不能把新标签刚接管的钩子误杀。
      const holder = [...outs.values()].find((o) => o.keyboardNative);
      if (idParam && holder && holder.session.sessionId !== idParam) {
        result(id, { ok: true, active: true });
        return;
      }
      keyboardHook.stop();
      for (const other of outs.values()) {
        other.keyboardNative = false;
        other.keyboardRenewAt = 0;
      }
      notify("keyboard-capture", { active: false });
      notifyStatus();
      result(id, { ok: true, active: false });
      return;
    }

    case "remote.frame": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const frame = out.hub.snapshotFrame();
      if (!frame) {
        result(id, { ok: false, code: "E_NO_FRAME", message: "还没有收到对方的画面帧" });
        return;
      }
      if (Number(params?.seq) === frame.seq) {
        result(id, { ok: true, seq: frame.seq, cached: true });
        return;
      }
      // 仅作为本机回环 HTTP 被 WebView 拦截时的兼容通道；正常路径走 MJPEG。
      result(id, {
        ok: true,
        seq: frame.seq,
        x: frame.x || 0,
        y: frame.y || 0,
        width: frame.width,
        height: frame.height,
        jpeg: frame.jpeg.toString("base64"),
      });
      return;
    }

    case "remote.input": {
      const out = resolveOut(params?.sessionId);
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      const data = params?.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        result(id, { ok: false, code: "E_BAD_INPUT", message: "输入参数格式不正确" });
        return;
      }
      out.session.sendInput(data);
      result(id, { ok: true });
      return;
    }

    case "remote.disconnect": {
      const idParam = String(params?.sessionId ?? "");
      const out = idParam ? outById(idParam) : resolveOut("");
      if (out) {
        out.session.close("用户主动断开");
        closeOut(out, "用户主动断开");
        result(id, { ok: true });
        return;
      }
      if (server?.active && !server.active.closed && (!idParam || server.active.sessionId === idParam)) {
        server.active.close("被控端主动断开");
        result(id, { ok: true });
        return;
      }
      // 会话对象已结束但状态残留时，也应该清掉它。
      const stale = idParam ? outs.get(idParam) : null;
      if (stale) {
        closeOut(stale, "远控会话已结束");
        result(id, { ok: true });
        return;
      }
      result(id, { ok: false, code: "E_NO_SESSION", message: "没有匹配的会话" });
      return;
    }

    case "history.remove": {
      const hid = String(params?.id ?? "");
      const before = history.length;
      history = history.filter((x) => x.id !== hid);
      if (history.length !== before) saveHistory(history);
      notifyStatus();
      result(id, { ok: true, history: publicHistory() });
      return;
    }

    case "history.clear": {
      history = [];
      saveHistory(history);
      notifyStatus();
      result(id, { ok: true });
      return;
    }

    case "audit.clear": {
      audit = [];
      saveAudit(audit);
      notifyStatus();
      result(id, { ok: true });
      return;
    }

    case "openPath":
    case "ping":
      result(id, { ok: true });
      return;

    default:
      result(id, { ok: false, code: "E_METHOD", message: `未知方法: ${method}` });
  }
}

/* ======================= 主循环 ======================= */

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = String(line).trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    log("warn", "收到无法解析的 JSON 行");
    return;
  }
  if (msg.method === "deactivate" && msg.id == null) {
    void shutdown("收到 deactivate");
    return;
  }
  if (msg.id != null) {
    handle(msg.id, msg.method, msg.params).catch((e) => {
      error(msg.id, e?.message || String(e));
      log("error", `处理 ${msg.method} 失败: ${e?.stack || e}`);
    });
  }
});
rl.on("close", () => void shutdown("stdin 关闭"));

process.on("uncaughtException", (e) => log("error", `未捕获异常: ${e?.stack || e}`));
process.on("unhandledRejection", (e) => log("error", `未处理 Promise 拒绝: ${e?.stack || e}`));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(rotateTimer);
  clearInterval(reapTimer);
  clearInterval(leaseTimer);
  clearInterval(clipTimer);
  reapTimer = null;
  leaseTimer = null;
  clipTimer = null;
  try {
    for (const out of [...outs.values()]) {
      try {
        out.session.close("后台退出");
      } catch {
        /* ignore */
      }
    }
    outs.clear();
    keyboardHook.dispose();
    await stopServices();
    if (helper) await helper.stop();
  } catch (e) {
    log("warn", `退出清理失败: ${e?.message || e}`);
  }
  saveHistory(history);
  log("info", `退出：${reason}`);
  setTimeout(() => process.exit(0), 200);
}

mkdirSync(DATA_DIR, { recursive: true });
process.stderr.write(`[lan-remote] 局域网远控后台已启动（${PLUGIN_VERSION}），等待 init…\n`);
