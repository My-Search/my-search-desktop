/**
 * 查看器端：连接被控端、完成认证、接收加密画面、发送键鼠事件。
 */
import { connect } from "node:net";
import { EventEmitter } from "node:events";

import {
  deriveSessionKeys,
  makeEcdhPair,
  makeNonce,
  makeProof,
  verifyChallenge,
} from "./auth.mjs";
import { derivePasswordKey, normalizeTempPassword } from "./codes.mjs";
import {
  MessageReader,
  TYPE_FRAME,
  TYPE_JSON,
  createSendState,
  encodeMessage,
  parseFrameMessage,
  parseJsonMessage,
} from "./wire.mjs";

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function cleanDisplays(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object")
    .map((item, index) => ({
      id: String(item.id || `display-${index + 1}`),
      name: String(item.name || `显示器 ${index + 1}`).slice(0, 80),
      x: Number(item.x) || 0,
      y: Number(item.y) || 0,
      w: Math.max(1, Number(item.w) || 1),
      h: Math.max(1, Number(item.h) || 1),
      primary: item.primary === true,
      scale: Number(item.scale) || 1,
    }));
}

function waitConnect(socket, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const done = () => {
      cleanup();
      resolve();
    };
    const fail = (e) => {
      cleanup();
      reject(e);
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      socket.removeListener("connect", done);
      socket.removeListener("error", fail);
    };
    socket.once("connect", done);
    socket.once("error", fail);
    timer = setTimeout(() => {
      cleanup();
      reject(codedError("E_TIMEOUT", "连接对方超时（检查 IP、端口与防火墙）"));
    }, timeoutMs);
  });
}

/**
 * 完成握手，返回 { socket, reader, key, sendState, challenge, ready }。
 * password 只在本次连接使用，不落盘；authKey 是历史里 DPAPI 解出的派生值。
 */
export async function connectRemote({
  host,
  port,
  code,
  viewerId,
  viewerName,
  identityPub = "",
  authMode = "temp",
  password = "",
  authKey = null,
  passwordEpoch = 0,
  quality = "original",
  fps = 60,
  cursorOverlay = true,
  display = "primary",
  timeoutMs = 8000,
}) {
  const socket = connect({ host, port });
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);
  try {
    await waitConnect(socket, timeoutMs);
  } catch (e) {
    socket.destroy();
    throw e?.code ? e : codedError("E_OFFLINE", e?.message || "无法连接对方");
  }
  const reader = new MessageReader(socket);
  const clientNonce = makeNonce();
  const ecdh = makeEcdhPair();
  const hello = {
    t: "hello",
    v: 1,
    code,
    viewerId,
    viewerName: String(viewerName || "查看器").slice(0, 32),
    clientNonce,
    clientEcdhPub: ecdh.publicB64,
    quality,
    fps,
    cursorOverlay,
    display: String(display || "primary"),
  };
  socket.write(encodeMessage(TYPE_JSON, JSON.stringify(hello), null));

  const challengeMsg = await reader.next(timeoutMs);
  const challenge = parseJsonMessage(challengeMsg, null);
  if (challenge.t === "error") {
    socket.destroy();
    throw codedError(challenge.code || "E_REMOTE", challenge.message || "对方拒绝连接");
  }
  if (challenge.t !== "challenge") {
    socket.destroy();
    throw codedError("E_PROTOCOL", "对方返回了非预期握手消息");
  }
  if (identityPub && challenge.identityPub !== identityPub) {
    socket.destroy();
    throw codedError(
      "E_IDENTITY_CHANGED",
      "对方设备身份与首次连接时不一致。可能是换了设备/重装了插件；如确认安全，请在历史里删除后重新连接。"
    );
  }
  let sigOk = false;
  try {
    sigOk = verifyChallenge(challenge.identityPub, {
      serverNonce: challenge.serverNonce,
      epoch: challenge.epoch,
      identityPub: challenge.identityPub,
      serverEcdhPub: challenge.serverEcdhPub,
    }, challenge.identitySig);
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    socket.destroy();
    throw codedError("E_IDENTITY_INVALID", "对方身份签名无效，已中止连接");
  }

  const mode = authMode === "fixed" ? "fixed" : "temp";
  const salt = mode === "fixed" ? challenge.fixedSalt : challenge.tempSalt;
  if (mode === "fixed" && !challenge.hasFixed) {
    socket.destroy();
    throw codedError("E_NO_FIXED_PASSWORD", "对方没有设置固定密码，请改用临时密码");
  }
  if (!salt) {
    socket.destroy();
    throw codedError("E_PASSWORD_REQUIRED", "缺少密码盐，无法认证");
  }
  if (mode === "temp" && passwordEpoch && Number(passwordEpoch) !== Number(challenge.epoch)) {
    socket.destroy();
    throw codedError("E_PASSWORD_STALE", "对方临时密码已经更换，请重新输入新的临时密码");
  }

  let key;
  try {
    if (authKey && authKey.length === 32) key = authKey;
    else if (password) {
      const effective = mode === "temp" ? normalizeTempPassword(password) : String(password);
      key = derivePasswordKey(effective, salt);
    } else {
      socket.destroy();
      throw codedError("E_PASSWORD_REQUIRED", "需要输入密码");
    }
  } catch (e) {
    socket.destroy();
    throw e?.code ? e : codedError("E_PASSWORD_REQUIRED", "无法派生密码凭据");
  }

  const proof = makeProof(key, {
    serverNonce: challenge.serverNonce,
    clientNonce,
    viewerId,
    epoch: challenge.epoch,
  });
  socket.write(
    encodeMessage(TYPE_JSON, JSON.stringify({
      t: "auth",
      mode,
      epoch: challenge.epoch,
      proof,
      ecdhPub: ecdh.publicB64,
    }), null)
  );

  const authMsg = await reader.next(timeoutMs);
  // 服务端的 ready 已用会话密钥加密；必须先完成 ECDH 派生再解析。
  const sessionKeys = deriveSessionKeys(
    ecdh.privateKey,
    challenge.serverEcdhPub,
    challenge.serverNonce,
    clientNonce,
    "client"
  );
  const authResp = parseJsonMessage(authMsg, { key: sessionKeys.recv });
  if (authResp.t === "error") {
    socket.destroy();
    throw codedError(authResp.code || "E_REMOTE", authResp.message || "认证失败");
  }
  if (authResp.t !== "ready") {
    socket.destroy();
    throw codedError("E_PROTOCOL", "对方返回了非预期认证结果");
  }
  const sendState = createSendState(sessionKeys.send);
  return {
    socket,
    reader,
    key: sessionKeys.recv,
    sendState,
    challenge,
    ready: authResp,
    clientNonce,
  };
}

export class RemoteSession extends EventEmitter {
  constructor({ socket, reader, key, sendState, ready, challenge, viewerId, viewerName, authMode, authKey, host, port }) {
    super();
    this.socket = socket;
    this.reader = reader;
    this.sendState = sendState;
    this.key = key;
    this.ready = ready;
    this.challenge = challenge;
    this.viewerId = viewerId;
    this.viewerName = viewerName;
    this.authMode = authMode;
    this.authKey = authKey;
    this.host = host;
    this.port = port;
    this.closed = false;
    this.sessionId = ready.sessionId;
    this.peer = ready.peer || { id: "", name: "远程设备" };
    this.screen = ready.screen || { width: 0, height: 0 };
    this.displays = cleanDisplays(ready.displays);
    this.display = ready.display || this.displays[0] || {
      id: "primary",
      name: "主显示器",
      x: 0,
      y: 0,
      w: this.screen.width,
      h: this.screen.height,
      primary: true,
      scale: 1,
    };
    if (!this.displays.length) this.displays = [this.display];
    this.quality = ready.quality || { quality: "original", label: "原画", maxW: 0, jpegQuality: 92, fps: 60 };
    this.cursorOverlay = ready.cursorOverlay === true;
    // 对端能力清单；1.0.20 及更早没有该字段。
    this.caps = Array.isArray(ready.caps) ? ready.caps.map(String) : [];
    this.version = String(ready.ver || "");
    this.frameHandler = null;
    this.closeHandler = null;
    this.socket.on("close", () => this.finish("连接已断开"));
    this.socket.on("error", (e) => this.finish(e?.message || "网络错误"));
  }

  attach({ onFrame, onClose }) {
    this.frameHandler = onFrame;
    this.closeHandler = onClose;
    void this.readLoop();
  }

  async readLoop() {
    try {
      while (!this.closed) {
        const msg = await this.reader.next(0);
        if (msg.type === TYPE_FRAME) {
          try {
            const frame = parseFrameMessage(msg, { key: this.key });
            if (this.frameHandler) this.frameHandler(frame);
          } catch (e) {
            this.emit("warn", e?.message || e);
          }
        } else if (msg.type === TYPE_JSON) {
          const data = parseJsonMessage(msg, { key: this.key });
          if (data.t === "bye") this.close("对方已断开");
          if (data.t === "quality") {
            if (data.ok && data.quality) this.quality = data.quality;
            this.emit("quality", data);
          }
          if (data.t === "display") {
            if (data.ok && data.display) {
              this.display = data.display;
              this.screen = data.screen || { width: data.display.w, height: data.display.h };
            }
            const nextDisplays = cleanDisplays(data.displays);
            if (nextDisplays.length) this.displays = nextDisplays;
            this.emit("display", data);
          }
          // 剪贴板：对端主动推过来的文本。
          if (data.t === "clip") this.emit("clip", data);
          // 对端确认「开始/停止回传剪贴板」，用来判断同步是否真的生效。
          if (data.t === "clip-watch-ack") this.emit("clip-watch-ack", data);
          // 文件传输：ready/ack/done/error 交给上层状态机。
          if (data.t === "file-ready" || data.t === "file-ack" || data.t === "file-done" || data.t === "file-error") {
            this.emit("transfer", data);
          }
          // 远端目录浏览（选择上传位置）。
          if (data.t === "fs-list") this.emit("fs-list", data);
          // 远端落点解析（拖拽保存目录 / 取回文件）。
          if (data.t === "drop-target") this.emit("drop-target", data);
          if (data.t === "item-at") this.emit("item-at", data);
          // 反向取回：远端把文件切成块推过来。
          if (data.t === "pull-begin" || data.t === "pull-chunk" || data.t === "pull-end" || data.t === "pull-error") {
            this.emit("pull", data);
          }
        }
      }
    } catch (e) {
      if (!this.closed) this.finish(e?.message || "连接结束");
    }
  }

  sendInput(data) {
    if (this.closed) return false;
    try {
      this.socket.write(encodeMessage(TYPE_JSON, JSON.stringify(data), this.sendState));
      return true;
    } catch {
      return false;
    }
  }

  sendQuality(preset, fps) {
    return this.sendInput({ t: "quality", preset: String(preset || ""), fps: Number(fps) || 0 });
  }

  sendDisplay(id) {
    return this.sendInput({ t: "display", id: String(id || "") });
  }

  /** 推一段剪贴板纯文本到对端。 */
  sendClipboard(text) {
    return this.sendInput({ t: "clip", kind: "text", text: String(text ?? "") });
  }

  /** 推一张剪贴板图片（CF_DIB + deflate）到对端。 */
  sendClipboardImage(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    return this.sendInput({ t: "clip", ...p, kind: "image" });
  }

  /** 让对端开始/停止把它的剪贴板变化回传。 */
  sendClipboardWatch(on) {
    return this.sendInput({ t: "clip-watch", on: Boolean(on) });
  }

  /** 请求对端列目录（选择上传位置用）。 */
  sendFsList(reqId, path) {
    return this.sendInput({ t: "fs-list", reqId: String(reqId || ""), path: String(path || "") });
  }

  /** 请求对端解析拖拽落点（归一化坐标 -> 目标文件夹）。 */
  sendDropTarget(reqId, nx, ny) {
    return this.sendInput({ t: "drop-target", reqId: String(reqId || ""), nx: Number(nx) || 0, ny: Number(ny) || 0 });
  }

  /** 请求对端解析“光标下面那个条目”的完整路径（取回文件用）。 */
  sendItemAt(reqId, nx, ny) {
    return this.sendInput({ t: "item-at", reqId: String(reqId || ""), nx: Number(nx) || 0, ny: Number(ny) || 0 });
  }

  /** 请对端把某个文件回传给我（远端 → 本机）。 */
  sendPull(reqId, path) {
    return this.sendInput({ t: "pull", reqId: String(reqId || ""), path: String(path || "") });
  }

  supports(cap) {
    return this.caps.includes(String(cap));
  }

  close(reason = "已主动断开") {
    if (this.closed) return;
    try {
      this.socket.write(encodeMessage(TYPE_JSON, JSON.stringify({ t: "bye" }), this.sendState));
    } catch {
      /* ignore */
    }
    this.finish(reason);
    setTimeout(() => {
      try {
        this.socket.destroy();
      } catch {
        /* ignore */
      }
    }, 120);
  }

  finish(reason) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    if (this.closeHandler) this.closeHandler(reason);
  }
}
