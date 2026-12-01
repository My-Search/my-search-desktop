/**
 * 局域网互传 —— 后台进程（JSON-RPC over stdin/stdout, NDJSON）。
 *
 * ============================ 它做什么 ============================
 *
 *   1. 开机自启后常驻：UDP 发现 + HTTP 传输服务，界面没打开也能收文件；
 *   2. 前端只负责展示与确认，真正的文件流、加密、校验都在这里；
 *   3. 配置 / 历史落在 MS_PLUGIN_DATA_DIR（宿主给每个插件分配的私有目录）。
 *
 * ============================ 宿主协议 ============================
 *
 * 传输：stdin/stdout 一行一个 JSON（UTF-8）。**不要 console.log**，日志走
 *       stderr 或 `log` 通知，否则宿主解析失败。
 * 握手：宿主写 {"jsonrpc":"2.0","id":1,"method":"init",...}，必须在
 *       startupTimeoutMs 内回 {"id":1,"result":{"ok":true,...}}。
 * 通知：{"jsonrpc":"2.0","method":"<m>","params":{...}} → 宿主广播给前端，
 *       前端用 ms.backend.onNotification 接（peers-changed / offer / progress …）。
 * 退出：收到 {"method":"deactivate"}（无 id）后优雅停止服务并退出。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { sendTransfer, fetchHello } from "./client.mjs";
import { DATA_DIR, HISTORY_FILE, ensureReceiveDir, loadConfig, publicSettings, sanitizeDeviceName, saveConfig } from "./config.mjs";
import { Discovery, externalIPv4Interfaces } from "./discovery.mjs";
import {
  OFFER_TIMEOUT_MS,
  PROTOCOL_VERSION,
  isInsideDir,
  makeTransferId,
  sanitizeDisplayName,
} from "./protocol.mjs";
import { createTransferServer } from "./server.mjs";

const PLUGIN_VERSION = "1.0.1";
const OS = platform();
const MAX_HISTORY = 30;

/* ======================= 通道 ======================= */

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function sendError(id, message) {
  send({ jsonrpc: "2.0", id, error: { message: String(message) } });
}
function sendLog(level, message) {
  // init 握手完成前 stdout 只能有 init 的响应；日志先只走 stderr
  if (ready) send({ jsonrpc: "2.0", method: "log", params: { level, message: String(message) } });
  try {
    process.stderr.write(`[lan-transfer] ${message}\n`);
  } catch {
    /* ignore */
  }
}
function notify(method, params) {
  if (!ready) return;
  send({ jsonrpc: "2.0", method, params });
}

/* ======================= 运行状态 ======================= */

const cfg = loadConfig();
let server = null;
let discovery = null;
let started = false;
let ready = false;
let shuttingDown = false;
let manualTimer = null;
const manualPeers = new Map(); // key: host:port -> peer
const activeSends = new Map(); // transferId -> { controller, peer, ... }
const inbound = new Map(); // transferId -> state from server events
const pendingOffers = new Map(); // transferId -> { offer, resolve, timer }
const runtime = { httpError: null, discoveryOk: false, discoveryError: null };

let history = loadHistory();

const device = () => ({ id: cfg.deviceId, name: cfg.deviceName, os: OS, version: PLUGIN_VERSION });

/* ======================= 历史记录 ======================= */

function loadHistory() {
  try {
    const raw = JSON.parse(readFileSync(HISTORY_FILE, "utf8"));
    if (Array.isArray(raw)) return raw.filter((x) => x && typeof x === "object").slice(0, MAX_HISTORY);
  } catch {
    /* 首次运行 / 文件损坏 */
  }
  return [];
}

function saveHistory() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const tmp = HISTORY_FILE + ".tmp";
    writeFileSync(tmp, JSON.stringify(history.slice(0, MAX_HISTORY), null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, HISTORY_FILE);
  } catch (e) {
    sendLog("warn", `保存传输历史失败: ${e?.message || e}`);
  }
}

function addHistory(entry) {
  history.unshift({ ...entry, endedAt: entry.endedAt || Date.now() });
  history = history.slice(0, MAX_HISTORY);
  saveHistory();
}

/* ======================= 设备 / 信任 ======================= */

function isTrusted(id) {
  return Boolean(id) && cfg.trusted.some((t) => t.id === id);
}

function trustPeer(id, name) {
  const clean = String(id ?? "");
  if (!/^[a-f0-9]{12,64}$/.test(clean)) return false;
  if (cfg.trusted.some((t) => t.id === clean)) return false;
  cfg.trusted.unshift({ id: clean, name: sanitizeDisplayName(name), at: Date.now() });
  cfg.trusted = cfg.trusted.slice(0, 200);
  saveConfig(cfg);
  return true;
}

function untrustPeer(id) {
  const clean = String(id ?? "");
  const before = cfg.trusted.length;
  cfg.trusted = cfg.trusted.filter((t) => t.id !== clean);
  if (cfg.trusted.length !== before) saveConfig(cfg);
  return cfg.trusted.length !== before;
}

function peerList() {
  const out = new Map();
  for (const p of discovery ? discovery.snapshot() : []) {
    out.set(p.id, {
      ...p,
      key: p.id,
      manual: false,
      trusted: isTrusted(p.id),
      online: true,
    });
  }
  for (const m of manualPeers.values()) {
    if (m.id && out.has(m.id)) {
      const existing = out.get(m.id);
      existing.manual = true;
      existing.lastSeen = Math.max(existing.lastSeen || 0, m.lastSeen || 0);
      existing.online = existing.online || m.online;
    } else {
      out.set(m.key, {
        ...m,
        trusted: isTrusted(m.id),
        manual: true,
        online: Boolean(m.online),
      });
    }
  }
  return [...out.values()]
    .map((p) => ({ ...p, lastSeen: p.lastSeen || 0 }))
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return String(a.name).localeCompare(String(b.name), "zh-CN");
    });
}

function peerById(id) {
  const clean = String(id ?? "");
  return peerList().find((p) => p.id === clean || p.key === clean) || null;
}

function notifyPeers() {
  notify("peers-changed", { peers: peerList() });
}

/* ======================= 手动添加的设备 ======================= */

function manualFromConfig() {
  manualPeers.clear();
  for (const item of cfg.manualPeers) {
    const key = `${item.address}:${item.port}`;
    manualPeers.set(key, {
      key,
      id: "",
      name: `${item.address}:${item.port}`,
      host: item.address,
      port: item.port,
      os: "",
      enc: null,
      version: "",
      online: false,
      lastSeen: 0,
    });
  }
}

function persistManualPeers() {
  cfg.manualPeers = [...manualPeers.values()].map((p) => ({ address: p.host, port: p.port }));
  saveConfig(cfg);
}

async function probeManual(entry, quiet = false) {
  try {
    const hello = await fetchHello({ host: entry.host, port: entry.port, timeoutMs: 4000 });
    const changed = entry.id !== hello.id || entry.online !== true || entry.enc !== hello.enc;
    entry.id = hello.id;
    entry.name = sanitizeDisplayName(hello.name);
    entry.os = String(hello.os ?? "").slice(0, 16);
    entry.enc = Boolean(hello.enc);
    entry.version = String(hello.version ?? "").slice(0, 24);
    entry.online = true;
    entry.lastSeen = Date.now();
    if (changed) notifyPeers();
    return entry;
  } catch (e) {
    if (entry.online) notifyPeers();
    entry.online = false;
    if (!quiet) sendLog("warn", `手动设备 ${entry.key} 探测失败: ${e?.message || e}`);
    return null;
  }
}

function startManualPing() {
  clearInterval(manualTimer);
  manualTimer = setInterval(async () => {
    for (const entry of manualPeers.values()) {
      // 自动发现已经看到的设备不需要重复探测
      if (entry.id && discovery && discovery.snapshot().some((p) => p.id === entry.id)) continue;
      await probeManual(entry, true);
    }
  }, 20000);
}

/* ======================= 服务生命周期 ======================= */

function discoverySelf() {
  return {
    id: cfg.deviceId,
    name: cfg.deviceName,
    port: server ? server.port : 0,
    enc: Boolean(cfg.encryption && cfg.passphrase),
    os: OS,
    version: PLUGIN_VERSION,
  };
}

async function stopServices() {
  if (discovery) {
    discovery.stop();
    discovery = null;
  }
  if (server) {
    try {
      await server.stop();
    } catch (e) {
      sendLog("warn", `停止传输服务失败: ${e?.message || e}`);
    }
    server = null;
  }
  runtime.discoveryOk = false;
}

async function startServices() {
  await stopServices();
  runtime.httpError = null;
  runtime.discoveryError = null;
  runtime.discoveryOk = false;
  if (!cfg.serviceEnabled) {
    sendLog("info", "接收服务未开启（可在插件设置里打开）");
    return;
  }

  server = createTransferServer({
    getConfig: () => cfg,
    getDevice: device,
    onOffer: (offer) => onIncomingOffer(offer),
    onEvent: (event) => onServerEvent(event),
    log: (level, message) => sendLog(level, message),
  });
  try {
    const r = await server.start();
    if (r.portFallback) {
      notify("toast", {
        kind: "info",
        message: `端口 ${cfg.httpPort} 被占用，已改用 ${r.port}`,
      });
    }
  } catch (e) {
    runtime.httpError = `传输服务启动失败：${e?.message || e}`;
    sendLog("error", runtime.httpError);
    server = null;
    return;
  }

  if (cfg.discovery) {
    discovery = new Discovery({
      udpPort: cfg.udpPort,
      getSelf: discoverySelf,
      onChange: () => notifyPeers(),
      log: (level, message) => sendLog(level, message),
    });
    const r = await discovery.start();
    runtime.discoveryOk = Boolean(r.ok);
    runtime.discoveryError = r.ok ? null : r.error || "UDP 发现启动失败";
    if (!r.ok) {
      discovery = null;
      sendLog("warn", runtime.discoveryError);
    }
  }
  sendLog("info", `服务已启动：HTTP ${server ? server.port : "-"} / UDP ${cfg.discovery ? cfg.udpPort : "关闭"}`);
}

/* ======================= 接收端事件 ======================= */

function onServerEvent(event) {
  if (!event || !event.transfer) return;
  const t = event.transfer;
  const st = inbound.get(t.id) || {
    transferId: t.id,
    direction: "in",
    peerId: t.peer.id,
    peerName: t.peer.name,
    files: t.files,
    bytesTotal: t.totalBytes,
    bytesDone: 0,
    phase: "receiving",
    startedAt: t.startedAt,
  };
  const push = () => inbound.set(t.id, st);

  if (event.type === "in-start") {
    st.phase = "receiving";
    push();
    notify("transfer", {
      transferId: st.transferId,
      direction: "in",
      phase: "started",
      peerName: st.peerName,
      files: st.files,
      bytesTotal: st.bytesTotal,
      startedAt: st.startedAt,
    });
    notify("toast", { kind: "info", message: `${st.peerName} 正在发送 ${st.files.length} 个文件` });
    return;
  }
  if (event.type === "in-progress") {
    st.phase = "receiving";
    st.bytesDone = event.bytesDone;
    st.current = event.file
      ? { idx: event.idx, rel: event.file.rel, name: event.file.name, size: event.file.size, received: event.received }
      : null;
    push();
    notify("progress", {
      transferId: st.transferId,
      direction: "in",
      peerName: st.peerName,
      phase: "file",
      idx: event.idx,
      rel: event.file?.rel,
      name: event.file?.name,
      size: event.file?.size,
      received: event.received,
      bytesDone: event.bytesDone,
      bytesTotal: st.bytesTotal,
    });
    return;
  }
  if (event.type === "in-done") {
    st.phase = "done";
    st.bytesDone = st.bytesTotal;
    push();
    addHistory({
      id: st.transferId,
      direction: "in",
      peerId: st.peerId,
      peerName: st.peerName,
      fileCount: st.files.length,
      files: st.files,
      bytes: st.bytesTotal,
      status: "done",
      startedAt: st.startedAt,
      savedTo: event.savedTo,
    });
    notify("transfer", {
      transferId: st.transferId,
      direction: "in",
      phase: "done",
      peerName: st.peerName,
      files: st.files,
      bytesTotal: st.bytesTotal,
      savedTo: event.savedTo,
    });
    notify("toast", { kind: "success", message: `已接收 ${st.files.length} 个文件` });
    setTimeout(() => inbound.delete(st.transferId), 30000);
    return;
  }
  if (event.type === "in-fail") {
    st.phase = "failed";
    st.error = event.error;
    push();
    addHistory({
      id: st.transferId,
      direction: "in",
      peerId: st.peerId,
      peerName: st.peerName,
      fileCount: st.files.length,
      files: st.files,
      bytes: st.bytesDone,
      status: "failed",
      startedAt: st.startedAt,
      error: event.error,
    });
    notify("transfer", {
      transferId: st.transferId,
      direction: "in",
      phase: "failed",
      peerName: st.peerName,
      files: st.files,
      bytesTotal: st.bytesTotal,
      error: event.error,
    });
    notify("toast", { kind: "error", message: `接收失败：${event.error}` });
    setTimeout(() => inbound.delete(st.transferId), 30000);
    return;
  }
  if (event.type === "in-canceled") {
    st.phase = "canceled";
    push();
    addHistory({
      id: st.transferId,
      direction: "in",
      peerId: st.peerId,
      peerName: st.peerName,
      fileCount: st.files.length,
      files: st.files,
      bytes: st.bytesDone,
      status: "canceled",
      startedAt: st.startedAt,
      error: event.reason,
    });
    notify("transfer", {
      transferId: st.transferId,
      direction: "in",
      phase: "canceled",
      peerName: st.peerName,
      files: st.files,
      bytesTotal: st.bytesTotal,
    });
    setTimeout(() => inbound.delete(st.transferId), 30000);
  }
}

/* ======================= 接收确认 ======================= */

function onIncomingOffer(offer) {
  return new Promise((resolvePromise) => {
    const entry = {
      offer,
      resolve: resolvePromise,
      timer: null,
      createdAt: Date.now(),
    };
    pendingOffers.set(offer.id, entry);
    notify("offer", { ...offer, expiresAt: Date.now() + OFFER_TIMEOUT_MS });
    entry.timer = setTimeout(() => {
      if (!pendingOffers.has(offer.id)) return;
      pendingOffers.delete(offer.id);
      resolvePromise({ accept: false, reason: "接收端未及时确认（界面未打开或未响应）" });
      notify("offer-ended", { id: offer.id, reason: "等待确认超时" });
    }, Math.max(5000, OFFER_TIMEOUT_MS - 5000));
  });
}

function closeOffer(id, decision) {
  const entry = pendingOffers.get(id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pendingOffers.delete(id);
  entry.resolve(decision);
  notify("offer-ended", { id, reason: decision.accept ? "已接收" : decision.reason || "已拒绝" });
  return true;
}

/* ======================= 发送 ======================= */

async function doSend({ peer, paths }) {
  const transferId = makeTransferId();
  const controller = new AbortController();
  const state = {
    transferId,
    direction: "out",
    peerId: peer.id,
    peerName: peer.name,
    host: peer.host,
    port: peer.port,
    phase: "offering",
    files: [],
    bytesTotal: 0,
    bytesDone: 0,
    startedAt: Date.now(),
    current: null,
    controller,
  };
  activeSends.set(transferId, state);
  notify("transfer", {
    transferId,
    direction: "out",
    phase: "started",
    peerName: state.peerName,
    files: [],
    bytesTotal: 0,
  });

  try {
    const result = await sendTransfer({
      config: cfg,
      peer,
      paths,
      transferId,
      signal: controller.signal,
      onProgress: (evt) => {
        if (evt.files) state.files = evt.files;
        state.phase = evt.phase === "file" ? "sending" : state.phase;
        if (evt.bytesTotal) state.bytesTotal = evt.bytesTotal;
        if (evt.bytesDone != null) state.bytesDone = evt.bytesDone;
        if (evt.phase === "file") {
          state.current = { idx: evt.idx, rel: evt.rel, name: evt.name, size: evt.size, received: evt.received };
        }
        notify("progress", {
          transferId,
          direction: "out",
          peerName: state.peerName,
          ...evt,
        });
      },
    });
    state.phase = "done";
    state.bytesDone = result.bytes || state.bytesTotal;
    notify("transfer", {
      transferId,
      direction: "out",
      phase: "done",
      peerName: state.peerName,
      files: state.files,
      bytesTotal: state.bytesTotal,
      savedTo: result.savedTo,
    });
    notify("toast", {
      kind: "success",
      message: state.files.length > 0
        ? `已发送 ${state.files.length} 个文件到 ${state.peerName}`
        : `已发送到 ${state.peerName}`,
    });
    addHistory({
      id: transferId,
      direction: "out",
      peerId: peer.id,
      peerName: state.peerName,
      fileCount: state.files.length,
      files: state.files,
      bytes: result.bytes || state.bytesTotal,
      status: "done",
      startedAt: state.startedAt,
      savedTo: result.savedTo,
    });
  } catch (e) {
    const canceled = Boolean(e?.cancelled || e?.name === "AbortError" || controller.signal.aborted);
    state.phase = canceled ? "canceled" : "failed";
    state.error = e?.message || String(e);
    notify("transfer", {
      transferId,
      direction: "out",
      phase: state.phase,
      peerName: state.peerName,
      files: state.files,
      bytesTotal: state.bytesTotal,
      error: state.error,
    });
    if (!canceled) notify("toast", { kind: "error", message: `发送失败：${state.error}` });
    addHistory({
      id: transferId,
      direction: "out",
      peerId: peer.id,
      peerName: state.peerName,
      fileCount: state.files.length,
      files: state.files,
      bytes: state.bytesDone,
      status: canceled ? "canceled" : "failed",
      startedAt: state.startedAt,
      error: canceled ? "已取消" : state.error,
    });
    sendLog(canceled ? "info" : "error", `发送 ${transferId} ${canceled ? "已取消" : "失败"}: ${state.error}`);
  } finally {
    activeSends.delete(transferId);
  }
}

/* ======================= 状态快照 ======================= */

function activeSnapshot() {
  const out = [];
  for (const st of activeSends.values()) out.push({ ...st, controller: undefined });
  for (const st of inbound.values()) out.push({ ...st });
  return out;
}

function localAddresses() {
  try {
    return [...new Set(externalIPv4Interfaces().map((x) => x.address))];
  } catch {
    return [];
  }
}

function statusPayload() {
  return {
    ok: true,
    version: PLUGIN_VERSION,
    protocol: PROTOCOL_VERSION,
    device: { ...device(), addresses: localAddresses() },
    service: {
      enabled: cfg.serviceEnabled,
      running: Boolean(server && server.port),
      httpPort: server ? server.port : 0,
      httpPortConfigured: cfg.httpPort,
      portFallback: Boolean(server && server.portFallback),
      udpPort: cfg.udpPort,
      discoveryEnabled: Boolean(cfg.discovery),
      discoveryOk: runtime.discoveryOk,
      error: runtime.httpError || runtime.discoveryError || null,
    },
    security: {
      encryption: cfg.encryption,
      hasPassphrase: Boolean(cfg.passphrase),
      receivePolicy: cfg.receivePolicy,
    },
    receiveDir: cfg.receiveDir,
    trusted: cfg.trusted.slice(),
    peers: peerList(),
    pending: [...pendingOffers.values()].map((x) => x.offer),
    transfers: activeSnapshot(),
    history: history.slice(),
  };
}

/* ======================= 设置 ======================= */

function applySettings(params) {
  const p = params && typeof params === "object" ? params : {};
  const next = { ...cfg };

  if ("deviceName" in p) next.deviceName = sanitizeDeviceName(p.deviceName);
  if ("serviceEnabled" in p) next.serviceEnabled = p.serviceEnabled !== false;
  if ("discovery" in p) next.discovery = p.discovery !== false;

  if ("httpPort" in p) {
    const n = Number(p.httpPort);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("HTTP 端口必须是 0-65535 的整数（0 = 自动）");
    next.httpPort = n;
  }
  if ("udpPort" in p) {
    const n = Number(p.udpPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("发现端口必须是 1-65535 的整数");
    next.udpPort = n;
  }
  if ("receivePolicy" in p) {
    if (!["ask", "trusted", "all"].includes(p.receivePolicy)) throw new Error("接收方式非法");
    next.receivePolicy = p.receivePolicy;
  }
  if ("receiveDir" in p) {
    const dir = String(p.receiveDir ?? "").trim();
    if (!dir || !isAbsolute(dir)) throw new Error("接收目录必须是绝对路径");
    try {
      mkdirSync(dir, { recursive: true });
      if (!statSync(dir).isDirectory()) throw new Error("不是文件夹");
    } catch (e) {
      throw new Error(`接收目录不可用：${e?.message || e}`);
    }
    next.receiveDir = resolve(dir);
  }
  if ("encryption" in p) next.encryption = p.encryption === true;
  if ("passphrase" in p) next.passphrase = String(p.passphrase ?? "").slice(0, 128);

  if (next.encryption && !next.passphrase) throw new Error("开启加密前必须设置传输口令");
  if (next.passphrase && next.passphrase.length < 6) throw new Error("传输口令至少 6 位");
  if (next.encryption && next.passphrase.length < 6) throw new Error("传输口令至少 6 位");

  Object.assign(cfg, next);
  ensureReceiveDir(cfg);
  saveConfig(cfg);

  const needsRestart = ["serviceEnabled", "httpPort", "udpPort", "discovery"].some((k) => k in p);
  return { needsRestart };
}

/* ======================= 打开本地路径 ======================= */

function openLocalPath(pathArg, reveal) {
  const p = String(pathArg ?? "").trim();
  if (!p) throw new Error("缺少路径");
  const abs = resolve(p);
  const dir = resolve(cfg.receiveDir);
  if (abs !== dir && !isInsideDir(dir, abs)) throw new Error("只能打开接收目录内的文件");
  if (!existsSync(abs)) throw new Error("路径不存在（可能已被移动或删除）");

  let program;
  let args;
  if (OS === "win32") {
    program = "explorer.exe";
    args = reveal ? [`/select,${abs}`] : [abs];
  } else if (OS === "darwin") {
    program = "open";
    args = reveal ? ["-R", abs] : [abs];
  } else {
    program = "xdg-open";
    args = reveal ? [dirname(abs)] : [abs];
  }
  const child = spawn(program, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", (e) => sendLog("warn", `打开路径失败: ${e?.message || e}`));
  child.unref();
  return { ok: true, path: abs };
}

/* ======================= RPC ======================= */

async function handleRequest(id, method, params) {
  switch (method) {
    case "init": {
      if (!started) {
        started = true;
        manualFromConfig();
        await startServices();
        startManualPing();
        // 启动时先把手动设备探一遍，界面打开就能看到它们
        for (const entry of manualPeers.values()) probeManual(entry, true);
      }
      sendResult(id, {
        ok: true,
        httpPort: server ? server.port : null,
        udpPort: cfg.udpPort,
        id: cfg.deviceId,
        protocolVersion: PROTOCOL_VERSION,
        pluginVersion: PLUGIN_VERSION,
      });
      ready = true;
      return;
    }

    case "status":
      sendResult(id, statusPayload());
      return;

    case "settings.get":
      sendResult(id, { ok: true, settings: publicSettings(cfg), status: statusPayload() });
      return;

    case "settings.set": {
      const r = applySettings(params);
      if (r.needsRestart && started) await startServices();
      else if (discovery) discovery.announce(false);
      const result = { ok: true, settings: publicSettings(cfg), status: statusPayload() };
      notify("status", statusPayload());
      notifyPeers();
      sendResult(id, result);
      return;
    }

    case "peers.list":
      sendResult(id, { ok: true, peers: peerList() });
      return;

    case "peers.refresh": {
      if (discovery) discovery.announce(true);
      for (const entry of manualPeers.values()) probeManual(entry, true);
      notifyPeers();
      sendResult(id, { ok: true, peers: peerList() });
      return;
    }

    case "peers.add": {
      let address = String(params?.address ?? "").trim();
      let port = Number(params?.port);
      const m = /^([^:]+):(\d+)$/.exec(address);
      if (m) {
        address = m[1];
        if (!Number.isInteger(port) || port <= 0) port = Number(m[2]);
      }
      if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(address)) throw new Error("请输入 IPv4 地址（如 192.168.1.5）");
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        // 只填 IP 时默认用插件的默认端口；对方改过端口就必须带端口
        port = 45921;
      }
      const key = `${address}:${port}`;
      let entry = manualPeers.get(key);
      if (!entry) {
        entry = {
          key,
          id: "",
          name: `${address}:${port}`,
          host: address,
          port,
          os: "",
          enc: null,
          version: "",
          online: false,
          lastSeen: 0,
        };
        manualPeers.set(key, entry);
      }
      const probed = await probeManual(entry, false);
      if (!probed) {
        // 保留这条手动地址，方便用户改完端口再试；但不写进配置，直到探测成功
        throw new Error("连接失败：对方插件未运行、端口不对，或被防火墙拦截");
      }
      persistManualPeers();
      notifyPeers();
      sendResult(id, { ok: true, peer: peerList().find((p) => p.id === entry.id) || entry, peers: peerList() });
      return;
    }

    case "peers.remove": {
      const target = String(params?.id ?? "");
      let removed = false;
      for (const [key, entry] of manualPeers) {
        if (entry.id === target || entry.key === target) {
          manualPeers.delete(key);
          removed = true;
        }
      }
      if (removed) {
        persistManualPeers();
        notifyPeers();
      }
      sendResult(id, { ok: true, removed, peers: peerList() });
      return;
    }

    case "trust.add": {
      const peerId = String(params?.id ?? "");
      const name = params?.name;
      if (!trustPeer(peerId, name)) throw new Error("该设备已在信任列表里");
      notifyPeers();
      notify("status", statusPayload());
      sendResult(id, { ok: true, trusted: cfg.trusted.slice() });
      return;
    }

    case "trust.remove": {
      const peerId = String(params?.id ?? "");
      untrustPeer(peerId);
      notifyPeers();
      notify("status", statusPayload());
      sendResult(id, { ok: true, trusted: cfg.trusted.slice() });
      return;
    }

    case "send": {
      const peer = peerById(params?.peerId);
      if (!peer) throw new Error("设备不存在或已离线，请刷新后重试");
      const paths = Array.isArray(params?.paths) ? params.paths.filter((p) => typeof p === "string" && p.trim()) : [];
      if (paths.length === 0) throw new Error("没有选择任何文件");
      if (activeSends.size >= 3) throw new Error("同时最多 3 个发送任务，请等当前任务结束");
      doSend({ peer, paths });
      sendResult(id, { ok: true, peers: peerList() });
      return;
    }

    case "cancel": {
      const tid = String(params?.transferId ?? "");
      const st = activeSends.get(tid);
      if (st) {
        st.controller.abort();
        sendResult(id, { ok: true });
      } else if (server && server.cancelInbound(tid)) {
        sendResult(id, { ok: true });
      } else {
        throw new Error("传输不存在或已结束");
      }
      return;
    }

    case "respond": {
      const tid = String(params?.transferId ?? "");
      const entry = pendingOffers.get(tid);
      if (!entry) throw new Error("该接收请求已结束");
      const accept = params?.accept === true;
      const reason = accept ? "" : String(params?.reason ?? "对方拒绝接收").slice(0, 120);
      if (accept && params?.trust === true) {
        const from = entry.offer.peer || entry.offer.from || {};
        trustPeer(from.id, from.name);
        notifyPeers();
      }
      closeOffer(tid, { accept, reason });
      sendResult(id, { ok: true, accepted: accept, peers: peerList() });
      return;
    }

    case "openPath": {
      const r = openLocalPath(params?.path, params?.reveal === true);
      sendResult(id, r);
      return;
    }

    case "history.list":
      sendResult(id, { ok: true, history: history.slice() });
      return;

    case "history.clear":
      history = [];
      saveHistory();
      notify("status", statusPayload());
      sendResult(id, { ok: true });
      return;

    case "ping":
      sendResult(id, { ok: true });
      return;

    default:
      sendError(id, `未知方法: ${method}`);
  }
}

/* ======================= 主循环 ======================= */

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = String(line).trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendLog("warn", "收到无法解析的行: " + trimmed.slice(0, 120));
    return;
  }
  const { method, id, params } = msg;

  if (method === "deactivate" && id == null) {
    shutdown("收到 deactivate");
    return;
  }
  if (id != null) {
    handleRequest(id, method, params).catch((e) => {
      sendError(id, e?.message || String(e));
      sendLog("error", `处理 ${method} 失败: ${e?.stack || e}`);
    });
  }
});

rl.on("close", () => shutdown("stdin 关闭"));

process.on("uncaughtException", (e) => {
  sendLog("error", `未捕获异常: ${e?.stack || e}`);
});
process.on("unhandledRejection", (e) => {
  sendLog("error", `未处理 Promise 拒绝: ${e?.stack || e}`);
});

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    for (const st of activeSends.values()) st.controller.abort();
    await stopServices();
  } catch (e) {
    sendLog("warn", `退出清理失败: ${e?.message || e}`);
  }
  saveHistory();
  sendLog("info", `退出：${reason}`);
  setTimeout(() => process.exit(0), 200);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

mkdirSync(DATA_DIR, { recursive: true });
process.stderr.write(`[lan-transfer] 局域网互传后台已启动（${PLUGIN_VERSION}），等待 init 握手…\n`);
