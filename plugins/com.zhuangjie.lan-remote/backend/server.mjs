/**
 * 被控端 TCP 服务：控制码 + 固定/临时密码 + 加密会话 + 抓屏转发 + 键鼠注入。
 */
import { createServer } from "node:net";

import {
  deriveSessionKeys,
  makeEcdhPair,
  makeNonce,
  publicKeyFromB64,
  signChallenge,
  verifyProof,
} from "./auth.mjs";
import { isValidControlCode, normalizeControlCode } from "./codes.mjs";
import { captureParams, normalizeCaptureFps, normalizeCaptureQuality, publicQuality } from "./quality.mjs";
import {
  MessageReader,
  TYPE_FRAME,
  TYPE_JSON,
  createSendState,
  encodeMessage,
  parseJsonMessage,
} from "./wire.mjs";

const FAIL_WINDOW_MS = 60 * 1000;
const FAIL_LIMIT = 6;

export class ControlServer {
  constructor({ getConfig, getScreen, getHelperReady, helper, notify, audit, log }) {
    this.getConfig = getConfig;
    this.getScreen = getScreen;
    this.getHelperReady = getHelperReady || (() => true);
    this.helper = helper;
    this.notify = notify || (() => {});
    this.audit = audit || (() => {});
    this.log = log || (() => {});
    this.server = null;
    this.port = 0;
    this.active = null;
    this.failures = new Map();
    this.onFrame = (frame) => {
      if (this.active) this.active.sendFrame(frame);
    };
    this.helper.on("frame", this.onFrame);
  }

  async start() {
    if (this.server) return { ok: true, port: this.port };
    const wanted = this.getConfig().listenPort;
    const server = createServer((socket) => this.handleSocket(socket));
    this.server = server;
    server.on("error", (e) => this.log("warn", `控制服务错误: ${e?.message || e}`));
    for (let i = 0; i < 4; i++) {
      const port = wanted + i;
      try {
        await new Promise((resolve, reject) => {
          const onError = (e) => {
            server.removeListener("listening", onListening);
            reject(e);
          };
          const onListening = () => {
            server.removeListener("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, "0.0.0.0");
        });
        this.port = port;
        return { ok: true, port, fallback: port !== wanted };
      } catch (e) {
        if (e?.code !== "EADDRINUSE") break;
      }
    }
    this.server = null;
    return { ok: false, error: `控制端口 ${wanted} 启动失败（可能被占用）` };
  }

  async stop() {
    if (this.active) this.active.close("服务已停止");
    this.active = null;
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  clientIp(socket) {
    return String(socket.remoteAddress || "").replace(/^::ffff:/, "");
  }

  isLimited(ip) {
    const rec = this.failures.get(ip);
    if (!rec || Date.now() > rec.resetAt) return false;
    return rec.count >= FAIL_LIMIT;
  }

  markFailure(ip) {
    const now = Date.now();
    const rec = this.failures.get(ip);
    if (!rec || now > rec.resetAt) {
      this.failures.set(ip, { count: 1, resetAt: now + FAIL_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  async handleSocket(socket) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    const reader = new MessageReader(socket);
    const ip = this.clientIp(socket);
    const cfg = this.getConfig();
    let closed = false;

    const sendPlain = (obj) => {
      if (!closed) socket.write(encodeMessage(TYPE_JSON, JSON.stringify(obj), null));
    };
    const failAndClose = (code, message) => {
      sendPlain({ t: "error", code, message });
      this.audit({
        type: "in",
        result: "fail",
        error: code,
        host: ip,
      });
      setTimeout(() => socket.destroy(), 120);
    };

    try {
      if (this.isLimited(ip)) {
        failAndClose("E_RATE_LIMITED", "密码尝试过于频繁，请一分钟后再试");
        return;
      }
      if (!cfg.serviceEnabled) {
        failAndClose("E_SERVICE_OFF", "被控端未开启远控服务");
        return;
      }
      if (!cfg.allowControl) {
        failAndClose("E_CONTROL_DISABLED", "对方已关闭「允许控制本设备」");
        return;
      }
      if (!this.getHelperReady()) {
        failAndClose("E_HELPER", "对方辅助进程未就绪，无法抓屏或注入键鼠");
        return;
      }
      if (this.active) {
        failAndClose("E_DEVICE_BUSY", "对方正在被其他设备控制");
        return;
      }

      const serverNonce = makeNonce();
      const ecdh = makeEcdhPair();
      const challenge = {
        t: "challenge",
        v: 1,
        epoch: cfg.tempEpoch,
        serverNonce,
        serverEcdhPub: ecdh.publicB64,
        identityPub: cfg.identityPublicKey,
        identitySig: signChallenge(cfg.identityPrivateKey, {
          serverNonce,
          epoch: cfg.tempEpoch,
          identityPub: cfg.identityPublicKey,
          serverEcdhPub: ecdh.publicB64,
        }),
        fixedSalt: cfg.fixedHash ? cfg.fixedSalt : "",
        tempSalt: cfg.tempSalt,
        hasFixed: Boolean(cfg.fixedHash),
        tempExpiresAt: cfg.tempRotatedAt + cfg.rotateMinutes * 60 * 1000,
        tempRotateMinutes: cfg.rotateMinutes,
      };
      sendPlain(challenge);

      const helloMsg = await reader.next(6000);
      const hello = parseJsonMessage(helloMsg, null);
      if (hello.t !== "hello") return failAndClose("E_PROTOCOL", "握手消息不正确");
      const code = normalizeControlCode(hello.code);
      if (!isValidControlCode(code) || code !== cfg.controlCode) {
        this.markFailure(ip);
        return failAndClose("E_CODE_CHANGED", "控制码不正确，或对方已更换控制码");
      }
      const viewerId = String(hello.viewerId ?? "");
      if (!/^[a-f0-9]{16,64}$/.test(viewerId)) return failAndClose("E_PROTOCOL", "查看器设备 ID 非法");
      const clientNonce = String(hello.clientNonce ?? "");
      if (clientNonce.length < 16) return failAndClose("E_PROTOCOL", "客户端随机数过短");
      let clientEcdhPub;
      try {
        clientEcdhPub = publicKeyFromB64(hello.clientEcdhPub);
      } catch {
        return failAndClose("E_PROTOCOL", "客户端密钥格式非法");
      }
      if (!clientEcdhPub) return failAndClose("E_PROTOCOL", "客户端密钥格式非法");

      const authMsg = await reader.next(6000);
      const auth = parseJsonMessage(authMsg, null);
      if (auth.t !== "auth") return failAndClose("E_PROTOCOL", "认证消息不正确");
      const mode = auth.mode === "fixed" ? "fixed" : "temp";
      if (mode === "temp" && Number(auth.epoch) !== cfg.tempEpoch) {
        return failAndClose(
          "E_PASSWORD_STALE",
          "对方临时密码已经更换，请重新获取并输入新的临时密码"
        );
      }
      const hashB64 = mode === "fixed" ? cfg.fixedHash : cfg.tempHash;
      if (!hashB64) {
        return failAndClose("E_NO_FIXED_PASSWORD", "对方尚未设置固定密码，请使用临时密码");
      }
      const authKey = Buffer.from(hashB64, "base64");
      let ok = false;
      try {
        // fixed 凭据不是临时密码：proof 必须按挑战发出时的 epoch 校验。
        // 如果这里用 cfg.tempEpoch，临时密码恰好轮换时 fixed 会被误判为密码错误。
        const proofEpoch = mode === "fixed" ? Number(challenge.epoch) : Number(cfg.tempEpoch);
        ok = verifyProof(authKey, { serverNonce, clientNonce, viewerId, epoch: proofEpoch }, auth.proof);
      } catch {
        ok = false;
      }
      if (!ok) {
        this.markFailure(ip);
        return failAndClose("E_BAD_PASSWORD", "密码不正确");
      }

      let sessionKeys;
      try {
        sessionKeys = deriveSessionKeys(ecdh.privateKey, hello.clientEcdhPub, serverNonce, clientNonce, "server");
      } catch {
        return failAndClose("E_PROTOCOL", "会话密钥协商失败");
      }
      const sendState = createSendState(sessionKeys.send);
      const sessionId = makeNonce(12).replace(/[^a-zA-Z0-9]/g, "").slice(0, 20);
      const screen = this.getScreen();
      const requestedQuality = normalizeCaptureQuality(hello.quality || cfg.captureQuality || "hd");
      const requestedFps = normalizeCaptureFps(hello.fps, cfg.captureFps);
      // 新版查看器会自己画独立光标层；被控端就不再把系统光标烤进视频帧，
      // 避免双光标，也让指针反馈不再受 JPEG 帧率限制。老查看器保持原行为。
      const wantsCursorOverlay = hello.cursorOverlay === true;
      const qualityInfo = publicQuality(requestedQuality, requestedFps);
      const peer = {
        id: viewerId,
        name: String(hello.viewerName ?? "查看器").slice(0, 32),
        host: ip,
      };
      const ready = {
        t: "ready",
        v: 1,
        sessionId,
        screen: screen || { width: 0, height: 0 },
        // 给查看器看的「被控设备」身份；不是查看器自己的身份。
        peer: { id: cfg.deviceId, name: cfg.deviceName },
        epoch: cfg.tempEpoch,
        quality: qualityInfo,
        fps: requestedFps,
        cursorOverlay: wantsCursorOverlay,
      };
      socket.write(encodeMessage(TYPE_JSON, JSON.stringify(ready), sendState));

      const session = new IncomingSession({
        server: this,
        socket,
        reader,
        sendState,
        recvKey: sessionKeys.recv,
        peer,
        sessionId,
        quality: requestedQuality,
        fps: requestedFps,
        cursorOverlay: wantsCursorOverlay,
        log: this.log,
      });
      this.active = session;
      this.notify("session-start", {
        direction: "in",
        sessionId,
        peerName: peer.name,
        peerId: peer.id,
        host: ip,
      });
      this.audit({ type: "in", result: "ok", host: ip, peerName: peer.name });
      this.log("info", `${peer.name} (${ip}) 已连接并认证`);
      try {
        await this.helper.captureStart({
          ...captureParams(requestedQuality, requestedFps),
          cursor: !wantsCursorOverlay,
        });
      } catch (e) {
        const message = `抓屏启动失败：${e?.message || e}`;
        this.log("error", message);
        try {
          socket.write(encodeMessage(TYPE_JSON, JSON.stringify({ t: "error", code: "E_HELPER", message }), sendState));
        } catch {
          /* ignore */
        }
        session.cleanup(message);
        setTimeout(() => socket.destroy(), 150);
        return;
      }
      session.attach();
      // 新查看器没有底图，立即让被控端补一张整帧，不再等固定 keyframe 周期。
      void this.helper.call("capture.keyframe", {}, 3000).catch((e) => {
        this.log("debug", `请求 keyframe 失败: ${e?.message || e}`);
      });
    } catch (e) {
      this.log("warn", `控制连接失败: ${e?.message || e}`);
      if (!closed) {
        try {
          sendPlain({ t: "error", code: "E_NETWORK", message: e?.message || "连接异常" });
        } catch {
          /* ignore */
        }
      }
      socket.destroy();
    }
  }
}

class IncomingSession {
  constructor({ server, socket, reader, sendState, recvKey, peer, sessionId, quality, fps, cursorOverlay, log }) {
    this.server = server;
    this.socket = socket;
    this.reader = reader;
    this.sendState = sendState;
    this.recvKey = recvKey;
    this.peer = peer;
    this.sessionId = sessionId;
    this.quality = quality || "hd";
    this.fps = normalizeCaptureFps(fps);
    this.cursorOverlay = cursorOverlay === true;
    this.qualityBusy = false;
    this.log = log;
    this.closed = false;
    this.needKeyframe = false;
  }

  attach() {
    this.socket.on("close", () => this.cleanup("对方断开"));
    this.socket.on("error", () => this.cleanup("网络错误"));
    // 网络缓冲排空后如果丢过帧，补一张整帧恢复被丢掉的局部补丁。
    this.socket.on("drain", () => {
      if (!this.needKeyframe || this.closed) return;
      this.needKeyframe = false;
      void this.server.helper.call("capture.keyframe", {}, 3000).catch(() => {});
    });
    void this.readLoop();
  }

  async readLoop() {
    try {
      while (!this.closed) {
        const msg = await this.reader.next(0);
        if (msg.type !== TYPE_JSON) continue;
        const data = parseJsonMessage(msg, { key: this.recvKey });
        if (data.t === "mouse") {
          void this.server.helper
            .call("input.mouse", {
              action: data.action === "down" || data.action === "up" || data.action === "wheel" ? data.action : "move",
              button: data.button || "left",
              nx: Number(data.nx),
              ny: Number(data.ny),
              delta: Number(data.delta) || 0,
            }, 3000)
            .catch((e) => this.log("debug", `鼠标注入失败: ${e?.message || e}`));
        } else if (data.t === "key") {
          void this.server.helper
            .call("input.key", { vk: Number(data.vk), down: data.down !== false }, 3000)
            .catch((e) => this.log("debug", `键盘注入失败: ${e?.message || e}`));
        } else if (data.t === "quality") {
          void this.applyQuality(data.preset, data.fps);
        } else if (data.t === "bye") {
          this.close("对方主动断开");
        }
      }
    } catch (e) {
      if (!this.closed) this.cleanup(e?.message || "连接结束");
    }
  }

  sendJson(data) {
    if (this.closed) return false;
    try {
      this.socket.write(encodeMessage(TYPE_JSON, JSON.stringify(data), this.sendState));
      return true;
    } catch {
      return false;
    }
  }

  async applyQuality(preset, fps) {
    if (this.closed) return;
    const quality = normalizeCaptureQuality(preset, this.quality);
    const nextFps = normalizeCaptureFps(fps, this.fps);
    if (quality === this.quality && nextFps === this.fps) {
      this.sendJson({ t: "quality", ok: true, quality: publicQuality(quality, nextFps) });
      return;
    }
    if (this.qualityBusy) {
      this.sendJson({ t: "quality", ok: false, code: "E_BUSY", message: "画质正在切换" });
      return;
    }
    this.qualityBusy = true;
    try {
      await this.server.helper.captureStart({
        ...captureParams(quality, nextFps),
        cursor: !this.cursorOverlay,
      });
      this.quality = quality;
      this.fps = nextFps;
      this.server.log("info", `画质/帧率切换：${publicQuality(quality, nextFps).label} · ${nextFps}fps`);
      this.sendJson({ t: "quality", ok: true, quality: publicQuality(quality, nextFps) });
      void this.server.helper.call("capture.keyframe", {}, 3000).catch(() => {});
    } catch (e) {
      this.sendJson({ t: "quality", ok: false, code: "E_HELPER", message: e?.message || "画质切换失败" });
    } finally {
      this.qualityBusy = false;
    }
  }

  sendFrame(frame) {
    if (this.closed) return;
    // 查看器网络/解码慢时不要把旧帧堆在 socket 里；最多保留约 1 帧，等缓冲排空后下一帧自动接上。
    if (this.socket.writableLength > 256 * 1024) {
      this.needKeyframe = true;
      return;
    }
    const payload = Buffer.alloc(41 + frame.jpeg.length);
    payload.writeUInt32LE(frame.seq, 0);
    payload.writeBigUInt64LE(BigInt(frame.ts), 4);
    payload.writeUInt32LE(frame.width, 12);
    payload.writeUInt32LE(frame.height, 16);
    payload.writeInt32LE(frame.cursorX, 20);
    payload.writeInt32LE(frame.cursorY, 24);
    payload[28] = frame.cursorVisible ? 1 : 0;
    payload.writeUInt32LE(frame.x || 0, 29);
    payload.writeUInt32LE(frame.y || 0, 33);
    payload.writeUInt32LE(frame.jpeg.length, 37);
    frame.jpeg.copy(payload, 41);
    try {
      this.socket.write(encodeMessage(TYPE_FRAME, payload, this.sendState));
    } catch {
      this.cleanup("画面转发失败");
    }
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this.cleanup(reason);
  }

  cleanup(reason) {
    if (this.cleaned) return;
    this.cleaned = true;
    this.closed = true;
    if (this.server.active === this) this.server.active = null;
    void this.server.helper.captureStop();
    this.server.notify("session-end", {
      direction: "in",
      sessionId: this.sessionId,
      peerName: this.peer.name,
      reason,
    });
    this.server.log("info", `被控会话结束: ${reason}`);
  }
}
