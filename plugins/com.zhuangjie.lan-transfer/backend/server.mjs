/**
 * 局域网互传 —— HTTP 接收端（流式）。
 *
 * 端点（全部只在局域网内使用，不做公网暴露）：
 *   GET  /v1/hello                 健康检查 / 手动添加设备时探测
 *   POST /v1/offer                 发送端提交文件清单，接收端决定收/拒
 *   POST /v1/blob?tid=&idx=        单个文件的字节流（明文或 AES-GCM 分块密文）
 *   POST /v1/complete             提交每个文件的 SHA-256，校验通过才把 .part 改成正式文件
 *   POST /v1/abort                发送端取消 / 接收端清理半截文件
 *
 * 为什么用两阶段（offer → blob → complete）：
 *   - offer 先拿到「接收端同意」与一次性 token，避免把几十 GB 传完才被拒；
 *   - complete 才落正式文件，任何一块坏掉都只留下 .part，不会污染接收目录。
 *
 * 流式实现要求发送端必须带准确的 Content-Length（明文长度或加密后长度），
 * 接收端据此拒绝「清单说 1MB、实际发 10MB」的越界写入。
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { basename, dirname } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { deriveTransferKeys, encryptedSize, makeDecryptStream, newToken, sha256Hex, verifyRequestMac } from "./crypto.mjs";
import { cleanupParts, createHashTransform, prepareTargets } from "./files.mjs";
import {
  AUTH_WINDOW_MS,
  HEADERS,
  MAX_COMPLETE_BYTES,
  MAX_FILES,
  MAX_OFFER_BYTES,
  OFFER_TIMEOUT_MS,
  PROTOCOL_VERSION,
  TRANSFER_IDLE_MS,
  canonicalRequest,
  isTransferId,
  sanitizeDisplayName,
  sanitizeRelPath,
  uniquePathSync,
} from "./protocol.mjs";

const RATE_WINDOW_MS = 60000;
const RATE_MAX_OFFERS = 12;

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function json(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  try {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(payload));
  } catch {
    /* 连接已断开：没有可回的响应 */
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(httpError(413, "请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (done) return;
      done = true;
      reject(e);
    });
  });
}

function parseJsonBody(raw) {
  try {
    return JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    throw httpError(400, "请求体不是合法 JSON");
  }
}

function headerString(req, name) {
  const value = req.headers[name];
  return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
}

function safeReason(value, fallback = "对方未接受本次传输") {
  const s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 120);
  return s || fallback;
}

function sanitizeDeviceId(value) {
  const id = String(value ?? "").trim();
  return /^[a-f0-9]{12,64}$/.test(id) ? id : "";
}

function normalizeManifest(list) {
  if (!Array.isArray(list) || list.length === 0) throw httpError(400, "文件清单为空");
  if (list.length > MAX_FILES) throw httpError(400, `一次最多 ${MAX_FILES} 个文件`);
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const item of list) {
    const rel = sanitizeRelPath(item?.rel);
    if (seen.has(rel)) throw httpError(400, "文件清单里有重复路径");
    seen.add(rel);
    const size = Number(item?.size);
    if (!Number.isInteger(size) || size < 0 || size > 8 * 1024 * 1024 * 1024 * 1024) {
      throw httpError(400, `文件大小非法：${rel}`);
    }
    total += size;
    if (!Number.isSafeInteger(total)) throw httpError(400, "本次传输总大小超出上限");
    out.push({ rel, size });
  }
  return out;
}

export function createTransferServer({ getConfig, getDevice, onOffer, onEvent, log }) {
  const active = new Map();
  const pending = new Set();
  const seenNonces = new Map(); // nonce -> ts
  const offerHits = new Map(); // ip -> [ts...]
  const sockets = new Set();
  let server = null;
  let actualPort = 0;
  let portFallback = false;
  let sweeper = null;

  const notifyEvent = (event) => {
    try {
      onEvent(event);
    } catch (e) {
      log("warn", `事件回调失败: ${e?.message || e}`);
    }
  };

  function socketIp(req) {
    const raw = String(req.socket?.remoteAddress ?? "");
    return raw.replace(/^::ffff:/, "");
  }

  function rateLimitOffer(req) {
    const ip = socketIp(req);
    const now = Date.now();
    const hits = (offerHits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_MAX_OFFERS) throw httpError(429, "请求过于频繁，请稍后再试");
    hits.push(now);
    offerHits.set(ip, hits);
  }

  function readAuth(req) {
    const ts = Number(headerString(req, HEADERS.ts));
    const nonce = headerString(req, HEADERS.nonce);
    const mac = headerString(req, HEADERS.mac);
    if (!Number.isFinite(ts) || ts <= 0) throw httpError(401, "缺少签名时间戳");
    if (!/^[a-f0-9]{16,64}$/.test(nonce)) throw httpError(401, "签名 nonce 非法");
    if (!/^[a-f0-9]{64}$/.test(mac)) throw httpError(401, "签名 mac 非法");
    return { ts, nonce, mac };
  }

  /** 时间窗 + nonce 去重 + HMAC；只有校验通过才记录 nonce，避免被伪造请求污染 */
  function verifyAuth(req, keys, canonical) {
    const auth = readAuth(req);
    if (Math.abs(Date.now() - auth.ts) > AUTH_WINDOW_MS) {
      throw httpError(401, "请求时间偏差过大（检查两端时钟）");
    }
    if (seenNonces.has(auth.nonce)) throw httpError(401, "重复请求（nonce 已使用）");
    if (!verifyRequestMac(keys.authKey, canonical, auth.mac)) {
      throw httpError(401, "签名校验失败：口令不一致或请求被篡改");
    }
    seenNonces.set(auth.nonce, auth.ts);
    return auth;
  }

  function requireToken(req, transfer) {
    const token = headerString(req, HEADERS.token);
    if (!token || token !== transfer.token) throw httpError(403, "传输令牌无效");
  }

  function transferSummary(transfer) {
    // offer 阶段还没 prepareTargets，transfer.files 为空；此时用清单给前端预览
    const files = transfer.files && transfer.files.length > 0 ? transfer.files : transfer.manifest || [];
    return {
      id: transfer.id,
      peer: { ...transfer.peer },
      files: files.map((f) => ({ rel: f.rel, name: basename(f.rel), size: f.size })),
      totalBytes: transfer.totalBytes,
      enc: Boolean(transfer.enc),
      startedAt: transfer.createdAt,
    };
  }

  async function handleHello(req, res) {
    const cfg = getConfig();
    const device = getDevice();
    json(res, 200, {
      ok: true,
      protocol: PROTOCOL_VERSION,
      id: device.id,
      name: device.name,
      os: device.os,
      version: device.version,
      enc: Boolean(cfg.encryption && cfg.passphrase),
      port: actualPort,
    });
  }

  async function handleOffer(req, res) {
    rateLimitOffer(req);
    const cfg = getConfig();
    const raw = await readBody(req, MAX_OFFER_BYTES);
    const body = parseJsonBody(raw);
    if (!body || typeof body !== "object") throw httpError(400, "offer 报文格式非法");
    if (!isTransferId(body.transferId)) throw httpError(400, "transferId 非法");
    if (String(body.v ?? "") !== PROTOCOL_VERSION) {
      throw httpError(409, `协议版本不一致（对方 ${body.v || "未知"}，本机 ${PROTOCOL_VERSION}）`);
    }

    const peer = {
      id: sanitizeDeviceId(body.from?.id),
      name: sanitizeDisplayName(body.from?.name),
      os: String(body.from?.os ?? "").slice(0, 16),
    };
    if (!peer.id) throw httpError(400, "缺少发送方标识");

    const files = normalizeManifest(body.files);
    const totalBytes = files.reduce((n, f) => n + f.size, 0);
    const tid = String(body.transferId);
    if (active.has(tid) || pending.has(tid)) throw httpError(409, "重复的传输编号");

    let enc = null;
    const wantsEnc = body.enc && typeof body.enc === "object";
    if (wantsEnc) {
      if (!cfg.encryption || !cfg.passphrase) {
        throw httpError(409, "对方要求加密，但本机未开启加密或未设置口令");
      }
      if (headerString(req, HEADERS.enc) !== "1") throw httpError(400, "缺少加密标记");
      const salt = String(body.enc.salt ?? "");
      const baseNonce = String(body.enc.baseNonce ?? "");
      let keys;
      try {
        keys = await deriveTransferKeys(cfg.passphrase, salt);
      } catch (e) {
        throw httpError(400, e?.message || "加密参数非法");
      }
      const canonical = canonicalRequest(
        "offer",
        "/v1/offer",
        Number(headerString(req, HEADERS.ts)),
        headerString(req, HEADERS.nonce),
        { bodyHash: sha256Hex(raw) }
      );
      verifyAuth(req, keys, canonical);
      enc = { salt, baseNonce, keys };
    } else {
      if (cfg.encryption) throw httpError(409, "本机已开启加密，请让对方设置相同口令并开启加密");
      if (headerString(req, HEADERS.enc) === "1") throw httpError(400, "未加密请求带了加密标记");
    }

    const transfer = {
      id: tid,
      peer,
      files: [],
      manifest: files,
      totalBytes,
      token: newToken(),
      enc,
      createdAt: Date.now(),
      lastAt: Date.now(),
      doneBytes: 0,
      dir: null,
      folderCreated: false,
    };
    pending.add(tid);

    const autoAccept =
      cfg.receivePolicy === "all" ||
      (cfg.receivePolicy === "trusted" && cfg.trusted.some((t) => t.id === peer.id));

    let decision;
    try {
      decision = autoAccept
        ? { accept: true, reason: "auto" }
        : await askFrontend(transfer);
    } catch (e) {
      decision = { accept: false, reason: e?.message || String(e) };
    }

    pending.delete(tid);

    if (!decision || decision.accept !== true) {
      json(res, 200, { ok: true, accept: false, reason: safeReason(decision?.reason) });
      return;
    }

    let layout;
    try {
      layout = prepareTargets({ receiveDir: cfg.receiveDir, peerName: peer.name, files });
    } catch (e) {
      log("error", `准备接收目录失败: ${e?.message || e}`);
      json(res, 500, { ok: false, error: `接收目录不可写：${e?.message || e}` });
      return;
    }
    transfer.dir = layout.dir;
    transfer.folderCreated = layout.dir !== cfg.receiveDir;
    transfer.files = layout.entries.map((entry, i) => ({
      rel: files[i].rel,
      size: files[i].size,
      target: entry.target,
      part: entry.part,
      received: 0,
      hash: null,
      status: "pending",
    }));

    active.set(tid, transfer);
    notifyEvent({ type: "in-start", transfer: transferSummary(transfer) });
    log("info", `接受来自 ${peer.name} 的传输：${files.length} 个文件 / ${totalBytes} 字节`);
    json(res, 200, { ok: true, accept: true, token: transfer.token });
  }

  async function askFrontend(transfer) {
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve(onOffer(transferSummary(transfer))),
        new Promise((resolve) => {
          timer = setTimeout(
            () => resolve({ accept: false, reason: "接收端未及时确认（界面未打开或未响应）" }),
            OFFER_TIMEOUT_MS
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function handleBlob(req, res) {
    const url = new URL(req.url, "http://lt.local");
    const tid = url.searchParams.get("tid") || "";
    const idx = Number(url.searchParams.get("idx"));
    const transfer = active.get(tid);
    if (!transfer) throw httpError(404, "传输不存在或已结束");
    requireToken(req, transfer);
    if (!Number.isInteger(idx) || idx < 0 || idx >= transfer.files.length) {
      throw httpError(400, "文件序号非法");
    }
    const file = transfer.files[idx];
    if (file.status !== "pending") throw httpError(409, "该文件已接收过");
    if (transfer.canceled) throw httpError(409, "传输已取消");
    transfer.currentReq = req;
    req.on("close", () => {
      if (transfer.currentReq === req) transfer.currentReq = null;
    });

    const expected = transfer.enc ? encryptedSize(file.size) : file.size;
    const lengthHeader = headerString(req, "content-length");
    const length = Number(lengthHeader);
    if (!lengthHeader || !Number.isFinite(length) || length !== expected) {
      throw httpError(400, `Content-Length 与清单不一致（应为 ${expected}）`);
    }

    if (transfer.enc) {
      if (headerString(req, HEADERS.enc) !== "1") throw httpError(400, "缺少加密标记");
      const canonical = canonicalRequest(
        "blob",
        req.url,
        Number(headerString(req, HEADERS.ts)),
        headerString(req, HEADERS.nonce),
        { transferId: transfer.id, idx, size: file.size, name: file.rel }
      );
      verifyAuth(req, transfer.enc.keys, canonical);
    } else if (headerString(req, HEADERS.enc) === "1") {
      throw httpError(400, "未加密传输带了加密标记");
    }

    mkdirSync(dirname(file.part), { recursive: true });
    const writeStream = createWriteStream(file.part, { flags: "w" });
    const hash = createHashTransform();
    let lastProgressAt = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        file.received += chunk.length;
        transfer.lastAt = Date.now();
        const now = Date.now();
        if (now - lastProgressAt > 120) {
          lastProgressAt = now;
          notifyEvent({
            type: "in-progress",
            transfer: transferSummary(transfer),
            idx,
            file: { rel: file.rel, name: basename(file.rel), size: file.size },
            received: file.received,
            bytesDone: transfer.doneBytes + file.received,
          });
        }
        cb(null, chunk);
      },
    });

    req.setTimeout(60000, () => req.destroy(new Error("传输超时（60s 没有新数据）")));

    try {
      const stages = [req];
      if (transfer.enc) {
        stages.push(
          makeDecryptStream({
            dataKey: transfer.enc.keys.dataKey,
            transferId: transfer.id,
            idx,
            baseNonce: transfer.enc.baseNonce,
          })
        );
      }
      stages.push(counter, hash.stream, writeStream);
      await pipeline(...stages);
    } catch (e) {
      file.status = "failed";
      const message = e?.message || String(e);
      if (transfer.canceled) {
        // 接收端主动取消：cancelInbound 已经清理并通知过，这里不再重复报错；
        // 再清一次是因为取消瞬间写流可能还占着 .lt-part（Windows 上首删会失败）
        cleanupParts(transfer);
        return;
      }
      cleanupParts(transfer);
      active.delete(transfer.id);
      notifyEvent({ type: "in-fail", transfer: transferSummary(transfer), error: message });
      log("warn", `接收文件失败 ${file.rel}: ${message}`);
      json(res, 400, { ok: false, error: `接收失败：${message}` });
      return;
    }

    if (transfer.canceled) return;

    if (hash.bytes !== file.size) {
      const message = `文件大小与清单不一致（收到 ${hash.bytes} 字节，清单 ${file.size}）`;
      try {
        if (existsSync(file.part)) unlinkSync(file.part);
      } catch {
        /* ignore */
      }
      cleanupParts(transfer);
      active.delete(transfer.id);
      notifyEvent({ type: "in-fail", transfer: transferSummary(transfer), error: message });
      throw httpError(400, message);
    }

    file.hash = hash.hex;
    file.status = "done";
    file.received = file.size;
    transfer.doneBytes += file.size;
    transfer.lastAt = Date.now();
    notifyEvent({
      type: "in-progress",
      transfer: transferSummary(transfer),
      idx,
      file: { rel: file.rel, name: basename(file.rel), size: file.size },
      received: file.size,
      bytesDone: transfer.doneBytes,
    });
    json(res, 200, { ok: true });
  }

  async function handleComplete(req, res) {
    const url = new URL(req.url, "http://lt.local");
    const tid = url.searchParams.get("tid") || "";
    const transfer = active.get(tid);
    if (!transfer) throw httpError(404, "传输不存在或已结束");
    requireToken(req, transfer);

    const raw = await readBody(req, MAX_COMPLETE_BYTES);
    const body = parseJsonBody(raw);
    if (transfer.enc) {
      const canonical = canonicalRequest(
        "complete",
        req.url,
        Number(headerString(req, HEADERS.ts)),
        headerString(req, HEADERS.nonce),
        { transferId: transfer.id, bodyHash: sha256Hex(raw) }
      );
      verifyAuth(req, transfer.enc.keys, canonical);
    }
    const hashes = Array.isArray(body.hashes) ? body.hashes : [];
    if (hashes.length !== transfer.files.length) throw httpError(400, "文件哈希数量不一致");

    for (let i = 0; i < transfer.files.length; i++) {
      const file = transfer.files[i];
      if (file.status !== "done" || !file.hash) throw httpError(409, `文件未完整接收：${file.rel}`);
      const provided = String(hashes[i] ?? "").toLowerCase();
      if (provided !== file.hash) {
        cleanupParts(transfer);
        active.delete(tid);
        notifyEvent({ type: "in-fail", transfer: transferSummary(transfer), error: `文件校验失败：${file.rel}` });
        throw httpError(409, `文件校验失败：${file.rel}`);
      }
    }

    const saved = [];
    for (const file of transfer.files) {
      let target = file.target;
      try {
        if (existsSync(target)) target = uniquePathSync(dirname(target), basename(target));
        renameSync(file.part, target);
      } catch (e) {
        cleanupParts(transfer);
        active.delete(tid);
        notifyEvent({ type: "in-fail", transfer: transferSummary(transfer), error: `落盘失败：${e?.message || e}` });
        throw httpError(500, `落盘失败：${e?.message || e}`);
      }
      saved.push({ rel: file.rel, name: basename(file.rel), path: target, size: file.size });
    }

    active.delete(tid);
    notifyEvent({
      type: "in-done",
      transfer: transferSummary(transfer),
      savedTo: transfer.dir,
      files: saved,
      bytes: transfer.totalBytes,
    });
    log("info", `接收完成：${transfer.files.length} 个文件 → ${transfer.dir}`);
    json(res, 200, { ok: true, dir: transfer.dir, files: saved });
  }

  async function handleAbort(req, res) {
    const url = new URL(req.url, "http://lt.local");
    const tid = url.searchParams.get("tid") || "";
    const transfer = active.get(tid);
    if (!transfer) {
      json(res, 200, { ok: true, note: "已结束" });
      return;
    }
    requireToken(req, transfer);
    cleanupParts(transfer);
    active.delete(tid);
    notifyEvent({ type: "in-canceled", transfer: transferSummary(transfer), reason: "发送端取消" });
    json(res, 200, { ok: true });
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://lt.local");
    const path = url.pathname;
    if (path === "/v1/hello" && req.method === "GET") return handleHello(req, res);
    if (path === "/v1/offer" && req.method === "POST") return handleOffer(req, res);
    if (path === "/v1/blob" && req.method === "POST") return handleBlob(req, res);
    if (path === "/v1/complete" && req.method === "POST") return handleComplete(req, res);
    if (path === "/v1/abort" && req.method === "POST") return handleAbort(req, res);
    throw httpError(404, "未知接口");
  }

  function startSweeper() {
    sweeper = setInterval(() => {
      const now = Date.now();
      for (const [tid, transfer] of active) {
        if (now - transfer.lastAt > TRANSFER_IDLE_MS) {
          log("warn", `传输 ${tid} 超时，清理半截文件`);
          cleanupParts(transfer);
          active.delete(tid);
          notifyEvent({ type: "in-fail", transfer: transferSummary(transfer), error: "传输超时" });
        }
      }
      for (const [nonce, ts] of seenNonces) {
        if (now - ts > AUTH_WINDOW_MS * 2) seenNonces.delete(nonce);
      }
      for (const [ip, hits] of offerHits) {
        const recent = hits.filter((t) => now - t < RATE_WINDOW_MS);
        if (recent.length === 0) offerHits.delete(ip);
        else offerHits.set(ip, recent);
      }
    }, 5000);
  }

  function listen(port) {
    return new Promise((resolve, reject) => {
      const onError = (e) => {
        server.removeListener("listening", onListening);
        reject(e);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve(server.address().port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "0.0.0.0");
    });
  }

  async function start() {
    if (server && server.listening) return { ok: true, port: actualPort, portFallback };
    const cfg = getConfig();
    portFallback = false;
    server = createHttpServer((req, res) => {
      handle(req, res).catch((e) => {
        const status = e?.status || 500;
        if (status >= 500) log("error", `请求处理失败 ${req.method} ${req.url}: ${e?.stack || e}`);
        json(res, status, { ok: false, error: status === 500 ? "服务器内部错误" : e?.message || String(e) });
      });
    });
    server.requestTimeout = 0;
    server.headersTimeout = 20000;
    server.keepAliveTimeout = 5000;
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.on("clientError", (_err, socket) => {
      try {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      } catch {
        /* ignore */
      }
    });

    try {
      actualPort = await listen(cfg.httpPort);
    } catch (e) {
      if (e?.code === "EADDRINUSE" && cfg.httpPort !== 0) {
        log("warn", `端口 ${cfg.httpPort} 被占用，改用系统分配端口`);
        portFallback = true;
        try {
          actualPort = await listen(0);
        } catch (e2) {
          server = null;
          throw e2;
        }
      } else {
        server = null;
        throw e;
      }
    }
    startSweeper();
    log("info", `HTTP 传输服务已启动 0.0.0.0:${actualPort}`);
    return { ok: true, port: actualPort, portFallback };
  }

  async function stop() {
    clearInterval(sweeper);
    sweeper = null;
    for (const transfer of active.values()) cleanupParts(transfer);
    active.clear();
    pending.clear();
    const s = server;
    server = null;
    if (s) {
      const closed = s.listening
        ? new Promise((resolve) => s.close(() => resolve()))
        : Promise.resolve();
      // 先断开连接，否则 server.close() 会一直等正在传输的 socket 自己结束
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await closed;
    }
    actualPort = 0;
  }

  return {
    start,
    stop,
    get port() {
      return actualPort;
    },
    get portFallback() {
      return portFallback;
    },
    activeCount: () => active.size,
    activeSnapshot: () => [...active.values()].map(transferSummary),
    cancelInbound: (tid) => {
      const transfer = active.get(String(tid));
      if (!transfer) return false;
      transfer.canceled = true;
      // 断开正在写的 HTTP 请求，发送端才能立刻停下，而不是继续传完再报错
      if (transfer.currentReq) {
        try {
          transfer.currentReq.destroy(new Error("接收端已取消传输"));
        } catch {
          /* socket 可能已关闭 */
        }
      }
      cleanupParts(transfer);
      active.delete(transfer.id);
      notifyEvent({ type: "in-canceled", transfer: transferSummary(transfer), reason: "接收端取消" });
      return true;
    },
  };
}
