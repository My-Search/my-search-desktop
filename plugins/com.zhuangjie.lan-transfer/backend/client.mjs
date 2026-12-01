/**
 * 局域网互传 —— 发送端（HTTP 客户端）。
 *
 * 发送流程与接收端的两阶段协议对应：
 *   1. POST /v1/offer 提交清单（加密时带 HMAC 签名），等待对方「接收 / 拒绝」；
 *   2. 逐个文件 POST /v1/blob，流式发送（加密时 AES-GCM 分块），中途回报进度；
 *   3. POST /v1/complete 提交每个文件的 SHA-256，对方校验通过才落正式文件。
 *
 * 所有文件读取都用流：1 GB 的文件也不会把内存吃爆；加密变换同样按块处理。
 */
import { createReadStream } from "node:fs";
import { request as httpRequestFn } from "node:http";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { basename } from "node:path";

import {
  deriveTransferKeys,
  encryptedSize,
  makeEncryptStream,
  newBaseNonceB64,
  newNonceHex,
  newSaltB64,
  sha256Hex,
  signRequest,
} from "./crypto.mjs";
import { collectFiles, createCountTransform, createHashTransform } from "./files.mjs";
import {
  HEADERS,
  OFFER_TIMEOUT_MS,
  PROTOCOL_VERSION,
  blobPath,
  canonicalRequest,
  makeTransferId,
} from "./protocol.mjs";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function asError(message, cause) {
  const e = new Error(message);
  if (cause) e.cause = cause;
  return e;
}

function friendlyNetworkError(e) {
  const code = e?.code || e?.cause?.code;
  if (code === "ECONNREFUSED") return asError("对方不可达：插件可能没在运行，或端口已变化", e);
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return asError("网络不可达：确认两台设备在同一局域网", e);
  if (code === "ECONNRESET") return asError("连接被对方中断", e);
  if (code === "ETIMEDOUT") return asError("连接超时", e);
  return e instanceof Error ? e : asError(String(e));
}

function parseResponseBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        res.destroy();
        reject(asError("对方响应过大"));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        /* 非 JSON 响应（异常网关/错误页） */
      }
      resolve({ status: res.statusCode || 0, data, text });
    });
    res.on("error", reject);
  });
}

function attachResponse(req) {
  return new Promise((resolve, reject) => {
    req.on("response", (res) => {
      parseResponseBody(res).then((out) => resolve({ ...out, headers: res.headers })).catch(reject);
    });
    req.on("error", (e) => reject(friendlyNetworkError(e)));
  });
}

function makeAbortError() {
  const e = new Error("已取消");
  e.cancelled = true;
  return e;
}

function wireAbort(req, signal) {
  if (!signal) return () => {};
  const onAbort = () => {
    req.destroy(makeAbortError());
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** 小报文请求（offer / complete / abort）；body 为 Buffer */
async function postJson({ host, port, path, headers, body, timeoutMs = 30000, signal }) {
  if (signal?.aborted) throw makeAbortError();
  const payload = body || Buffer.alloc(0);
  const req = httpRequestFn({
    host,
    port,
    path,
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(payload.length),
      ...headers,
    },
    agent: false,
  });
  req.setTimeout(timeoutMs, () => req.destroy(new Error("网络超时")));
  const detach = wireAbort(req, signal);
  const responsePromise = attachResponse(req);
  req.end(payload);
  try {
    const res = await responsePromise;
    if (res.status < 200 || res.status >= 300) {
      throw asError(res.data?.error || `对方返回 HTTP ${res.status}`);
    }
    return res;
  } finally {
    detach();
  }
}

/** 流式上传：makeStream() 每次调用都创建一条全新的读取→变换管道 */
async function postStream({ host, port, path, headers, makeStream, timeoutMs = 60000, signal }) {
  if (signal?.aborted) throw makeAbortError();
  const req = httpRequestFn({
    host,
    port,
    path,
    method: "POST",
    headers,
    agent: false,
  });
  req.setTimeout(timeoutMs, () => req.destroy(new Error("传输超时（60s 没有新数据）")));
  const detach = wireAbort(req, signal);
  const responsePromise = attachResponse(req);
  const stream = makeStream();
  const pipePromise = pipeline(stream, req).catch((e) => {
    throw friendlyNetworkError(e);
  });
  try {
    const res = await responsePromise;
    if (res.status < 200 || res.status >= 300) {
      req.destroy();
      pipePromise.catch(() => {});
      throw asError(res.data?.error || `对方返回 HTTP ${res.status}`);
    }
    await pipePromise;
    return res;
  } finally {
    detach();
  }
}

export async function fetchHello({ host, port, timeoutMs = 5000 }) {
  if (!host || !port) throw asError("缺少设备地址");
  const req = httpRequestFn({ host, port, path: "/v1/hello", method: "GET", agent: false });
  req.setTimeout(timeoutMs, () => req.destroy(new Error("连接超时")));
  const responsePromise = attachResponse(req);
  req.end();
  const res = await responsePromise;
  if (res.status !== 200 || !res.data?.ok) {
    throw asError(res.data?.error || `对方返回 HTTP ${res.status}`);
  }
  if (String(res.data.protocol ?? "") !== PROTOCOL_VERSION) {
    throw asError(`对方插件协议版本不一致（${res.data.protocol || "未知"}）`);
  }
  return res.data;
}

function makeAuthHeaders(keys, buildCanonical) {
  const ts = Date.now();
  const nonce = newNonceHex();
  const canonical = buildCanonical(ts, nonce);
  return {
    [HEADERS.ts]: String(ts),
    [HEADERS.nonce]: nonce,
    [HEADERS.mac]: signRequest(keys.authKey, canonical),
  };
}

/**
 * 发送一次传输。
 * @returns {Promise<{transferId, files, savedTo}>}
 */
export async function sendTransfer({ config, peer, paths, transferId: providedId, signal, onProgress = () => {} }) {
  if (!peer || !peer.host || !peer.port) throw asError("设备地址无效");
  if (config.encryption && !config.passphrase) throw asError("已开启加密但没有设置传输口令");
  if (config.encryption && !peer.enc) {
    throw asError("对方未开启加密：请让对方在插件里开启加密并设置相同口令");
  }
  if (!config.encryption && peer.enc) {
    throw asError("对方已开启加密：请在本机开启加密并设置相同口令");
  }

  const collected = collectFiles(paths);
  const files = collected.entries.map((e) => ({ abs: e.abs, rel: e.rel, size: e.size }));
  const totalBytes = files.reduce((n, f) => n + f.size, 0);
  const transferId = providedId || makeTransferId();
  let token = "";
  const report = (evt) => {
    try {
      onProgress(evt);
    } catch {
      /* 进度回调不应影响传输 */
    }
  };

  let enc = null;
  let keys = null;
  if (config.encryption) {
    const salt = newSaltB64();
    const baseNonce = newBaseNonceB64();
    keys = await deriveTransferKeys(config.passphrase, salt);
    enc = { salt, baseNonce };
  }

  report({ phase: "offer", files: files.map((f) => ({ rel: f.rel, name: basename(f.rel), size: f.size })), bytesTotal: totalBytes });
  const offerBody = Buffer.from(
    JSON.stringify({
      v: PROTOCOL_VERSION,
      transferId,
      from: { id: config.deviceId, name: config.deviceName, os: process.platform },
      files: files.map((f) => ({ rel: f.rel, size: f.size })),
      enc,
    }),
    "utf8"
  );
  const offerHeaders = enc
    ? {
        [HEADERS.enc]: "1",
        ...makeAuthHeaders(keys, (ts, nonce) =>
          canonicalRequest("offer", "/v1/offer", ts, nonce, { bodyHash: sha256Hex(offerBody) })
        ),
      }
    : {};

  const offerRes = await postJson({
    host: peer.host,
    port: peer.port,
    path: "/v1/offer",
    headers: offerHeaders,
    body: offerBody,
    // 接收端可能要等用户点「接收」，必须比 OFFER_TIMEOUT_MS 更宽
    timeoutMs: OFFER_TIMEOUT_MS + 30000,
    signal,
  });
  if (!offerRes.data?.accept) {
    throw asError(offerRes.data?.reason || "对方拒绝了本次传输");
  }
  token = String(offerRes.data.token || "");
  if (!token) throw asError("对方没有返回传输令牌");
  const hashes = [];
  let doneBytes = 0;
  try {
    for (let idx = 0; idx < files.length; idx++) {
      if (signal?.aborted) throw makeAbortError();
      const file = files[idx];
      const hash = createHashTransform();
      let lastReportAt = 0;
      const count = createCountTransform((received) => {
        const now = Date.now();
        if (now - lastReportAt < 140 && received < file.size) return;
        lastReportAt = now;
        report({
          phase: "file",
          idx,
          rel: file.rel,
          name: basename(file.rel),
          size: file.size,
          received,
          bytesDone: doneBytes + received,
          bytesTotal: totalBytes,
        });
      });

      const path = blobPath(transferId, idx);
      const expected = enc ? encryptedSize(file.size) : file.size;
      const headers = {
        "content-type": "application/octet-stream",
        "content-length": String(expected),
        [HEADERS.token]: token,
      };
      if (enc) {
        headers[HEADERS.enc] = "1";
        Object.assign(
          headers,
          makeAuthHeaders(keys, (ts, nonce) =>
            canonicalRequest("blob", path, ts, nonce, {
              transferId,
              idx,
              size: file.size,
              name: file.rel,
            })
          )
        );
      }

      report({
        phase: "file",
        idx,
        rel: file.rel,
        name: basename(file.rel),
        size: file.size,
        received: 0,
        bytesDone: doneBytes,
        bytesTotal: totalBytes,
      });

      await postStream({
        host: peer.host,
        port: peer.port,
        path,
        headers,
        makeStream() {
          const source = createReadStream(file.abs);
          const out = new PassThrough();
          const stages = [source, count.stream, hash.stream];
          if (enc) {
            stages.push(
              makeEncryptStream({
                dataKey: keys.dataKey,
                transferId,
                idx,
                baseNonce: enc.baseNonce,
              })
            );
          }
          stages.push(out);
          pipeline(...stages).catch((e) => out.destroy(friendlyNetworkError(e)));
          return out;
        },
        signal,
      });

      if (!hash.hex) throw asError(`读取文件失败：${file.rel}`);
      hashes.push(hash.hex);
      doneBytes += file.size;
      report({
        phase: "file",
        idx,
        rel: file.rel,
        name: basename(file.rel),
        size: file.size,
        received: file.size,
        bytesDone: doneBytes,
        bytesTotal: totalBytes,
      });
    }

    const completeBody = Buffer.from(JSON.stringify({ hashes }), "utf8");
    const completePath = `/v1/complete?tid=${encodeURIComponent(transferId)}`;
    const completeHeaders = enc
      ? makeAuthHeaders(keys, (ts, nonce) =>
          canonicalRequest("complete", completePath, ts, nonce, {
            transferId,
            bodyHash: sha256Hex(completeBody),
          })
        )
      : {};
    completeHeaders[HEADERS.token] = token;
    if (enc) completeHeaders[HEADERS.enc] = "1";

    const completeRes = await postJson({
      host: peer.host,
      port: peer.port,
      path: completePath,
      headers: completeHeaders,
      body: completeBody,
      timeoutMs: 60000,
      signal,
    });
    if (!completeRes.data?.ok) throw asError(completeRes.data?.error || "对方没有确认接收完成");

    report({ phase: "done", bytesDone: totalBytes, bytesTotal: totalBytes });
    return { transferId, files, savedTo: completeRes.data.dir || null, bytes: totalBytes };
  } catch (e) {
    // 失败/取消：尽力通知对方清理半截文件（失败也不影响原始错误）
    try {
      await postJson({
        host: peer.host,
        port: peer.port,
        path: `/v1/abort?tid=${encodeURIComponent(transferId)}`,
        headers: { [HEADERS.token]: token || "" },
        body: Buffer.alloc(0),
        timeoutMs: 8000,
      });
    } catch {
      /* 对方可能已经断开 */
    }
    throw e;
  }
}
