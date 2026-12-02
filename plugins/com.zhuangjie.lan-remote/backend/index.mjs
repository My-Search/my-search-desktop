/**
 * 局域网远控 —— 后台进程（JSON-RPC over stdin/stdout, NDJSON）。
 *
 * 架构：
 *   被控端 TCP :45931 + UDP 发现 :45930；查看器 TCP 连过去。
 *   抓屏/键鼠/DPAPI 全部交给同目录 bin/ms-remote-agent.exe，Node 只负责网络与鉴权。
 *   本机会话窗口通过 127.0.0.1 随机端口读取 MJPEG，不把大帧塞进宿主通知总线。
 */
import { mkdirSync } from "node:fs";
import { platform } from "node:os";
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
import { Discovery, externalIPv4Interfaces } from "./discovery.mjs";
import { Helper } from "./helper.mjs";
import { KeyboardHook } from "./keyboard-hook.mjs";
import { SessionHub } from "./hub.mjs";
import { normalizeCaptureFps, normalizeCaptureQuality, publicQuality, CAPTURE_PRESETS, CAPTURE_FPS_OPTIONS } from "./quality.mjs";
import { ControlServer } from "./server.mjs";

const PLUGIN_VERSION = "1.0.17";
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
let activeOut = null;
let statusError = null;
let readyStarted = false;
let shuttingDown = false;
let rotateTimer = null;

const helperLog = (level, message) => log(level, `helper: ${message}`);
const keyboardHook = new KeyboardHook((level, message) => log(level, `keyboard: ${message}`));
keyboardHook.on("exit", () => {
  if (activeOut) activeOut.keyboardNative = false;
  notify("keyboard-capture", { active: false });
  notifyStatus();
});

function sessionLive(session) {
  return Boolean(session && !session.closed);
}

function liveActiveOut() {
  return sessionLive(activeOut) ? activeOut : null;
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
 * 清理已经不存在的主动会话。activeOut 必须和“会话对象仍存活”绑定，
 * 不能因为历史记录、上次连接或 close 事件漏掉就一直显示“控制中”。
 */
function clearActiveOut(reason, onlySession = null) {
  const cur = activeOut;
  if (!cur) return false;
  if (onlySession && cur.session !== onlySession) return false;
  keyboardHook.stop();
  activeOut = null;
  void cur.hub?.stop();
  notify("session-end", {
    direction: "out",
    sessionId: cur.session.sessionId,
    peerName: cur.peerName,
    reason,
  });
  notifyStatus();
  return true;
}

function reapStaleActiveOut() {
  if (activeOut && !sessionLive(activeOut.session)) {
    clearActiveOut("远控会话已结束");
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
  return history.map((h) => {
    const live = peers.get(h.id);
    return {
      id: h.id,
      name: h.name,
      host: live?.host || h.host,
      port: live?.port || h.port,
      online: Boolean(live) || Boolean(activeOut && sessionLive(activeOut.session) && activeOut.peerId === h.id),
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

function activeSnapshot() {
  reapStaleActiveOut();
  if (sessionLive(activeOut)) {
    return {
      direction: "out",
      sessionId: activeOut.session.sessionId,
      peerName: activeOut.peerName,
      peerId: activeOut.peerId,
      host: activeOut.host,
      startedAt: activeOut.startedAt,
      display: activeOut.session.display || null,
    };
  }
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

function status() {
  return {
    ok: true,
    version: PLUGIN_VERSION,
    device: { id: cfg.deviceId, name: cfg.deviceName, addresses: addresses(), os: OS },
    captureQuality: publicQuality(cfg.captureQuality, cfg.captureFps),
    keyboardCapture: keyboardHook.active,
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
  if (activeSnapshot()) throw Object.assign(new Error("本机已有一个远控会话，请先断开"), { code: "E_LOCAL_BUSY" });
  const target = await targetFromParams(params);
  const p = params || {};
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

  const hub = new SessionHub({
    onInput: (data) => {
      if (!activeOut || activeOut.session !== session) return false;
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
    onNoViewers: () => session.close("会话窗口已关闭"),
    getState: () => ({
      ok: Boolean(activeOut && activeOut.session === session && sessionLive(session)),
      sessionId: session.sessionId,
      peerName: session.peer?.name || target.peerName,
      width: session.screen.width,
      height: session.screen.height,
      display: session.display,
      displays: session.displays,
    }),
  });
  const urls = await hub.start();
  // 先登记 activeOut，再启动读循环：否则 socket 在 attach 前后立刻关闭时，
  // onClose 会因为 activeOut 还没赋值而漏掉，留下一个永远“控制中”的幽灵会话。
  activeOut = {
    session,
    hub,
    urls,
    peerId: session.peer?.id || target.peerId || "",
    peerName: session.peer?.name || target.peerName,
    host: target.host,
    port: target.port,
    startedAt: Date.now(),
    authKey: authKey,
  };
  session.attach({
    onFrame: (frame) => hub.setFrame(frame),
    onClose: (reason) => {
      clearActiveOut(reason, session);
    },
  });
  if (!sessionLive(session)) {
    clearActiveOut("远控会话建立后立即结束", session);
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

    case "remote.sessionInfo": {
      const idParam = String(params?.sessionId ?? "");
      const out = liveActiveOut();
      if (!out || (idParam && out.session.sessionId !== idParam)) {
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
        screen: out.session.screen,
        display: out.session.display,
        displays: out.session.displays,
        quality: out.session.quality,
        cursorOverlay: out.session.cursorOverlay === true,
        ...out.urls,
      });
      return;
    }

    case "remote.setDisplay": {
      const out = liveActiveOut();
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
      const out = liveActiveOut();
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
      const out = liveActiveOut();
      if (!out) {
        result(id, { ok: false, code: "E_NO_SESSION", message: "当前没有进行中的远控会话" });
        return;
      }
      if (!out.keyboardNative || !keyboardHook.active) {
        const r = await keyboardHook.start((key) => {
          if (!activeOut || activeOut.session !== out.session || !sessionLive(out.session)) return;
          out.session.sendInput({ t: "key", vk: Number(key.vk) || 0, down: Boolean(key.down) });
        });
        if (!r.ok) {
          result(id, r);
          return;
        }
        out.keyboardNative = true;
      }
      notify("keyboard-capture", { active: true });
      notifyStatus();
      result(id, { ok: true, active: true });
      return;
    }

    case "remote.keyboardCaptureStop": {
      keyboardHook.stop();
      if (activeOut) activeOut.keyboardNative = false;
      notify("keyboard-capture", { active: false });
      notifyStatus();
      result(id, { ok: true, active: false });
      return;
    }

    case "remote.frame": {
      const out = liveActiveOut();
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
      const out = liveActiveOut();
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
      const out = liveActiveOut();
      if (out && (!idParam || out.session.sessionId === idParam)) {
        out.session.close("用户主动断开");
        result(id, { ok: true });
        return;
      }
      if (server?.active && !server.active.closed && (!idParam || server.active.sessionId === idParam)) {
        server.active.close("被控端主动断开");
        result(id, { ok: true });
        return;
      }
      // 会话对象已结束但状态残留时，点击“断开”也应该把它清掉。
      if (activeOut && (!idParam || activeOut.session.sessionId === idParam)) {
        clearActiveOut("远控会话已结束");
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
  try {
    if (activeOut) activeOut.session.close("后台退出");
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
