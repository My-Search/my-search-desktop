/**
 * 被控端 TCP 服务：控制码 + 固定/临时密码 + 加密会话 + 抓屏转发 + 键鼠注入。
 */
import { createServer } from "node:net";
import { createHash } from "node:crypto";

import {
  deriveSessionKeys,
  makeEcdhPair,
  makeNonce,
  publicKeyFromB64,
  signChallenge,
  verifyProof,
} from "./auth.mjs";
import { isValidControlCode, normalizeControlCode } from "./codes.mjs";
import {
  captureParams,
  DEFAULT_CAPTURE_QUALITY,
  normalizeCaptureFps,
  normalizeCaptureQuality,
  publicQuality,
} from "./quality.mjs";
import {
  MessageReader,
  TYPE_FRAME,
  TYPE_JSON,
  createSendState,
  encodeMessage,
  parseJsonMessage,
} from "./wire.mjs";
import { dropDirAt, itemAt } from "./droptarget.mjs";
import { FileReceiver, listDirs } from "./transfer.mjs";
import { streamFileToViewer } from "./pull.mjs";
import { CLIP_TEXT_LIMIT, decodeClipImage, describeImage, encodeClipImage, hashBytes } from "./clip.mjs";
import { PLUGIN_VERSION } from "./version.mjs";

const FAIL_WINDOW_MS = 60 * 1000;
const FAIL_LIMIT = 6;
/** 被控端剪贴板轮询间隔。 */
const CLIP_POLL_MS = 900;

/** 剪贴板内容指纹：只用来判断“两端是不是同一份文本”，不落盘。 */
function hashText(text) {
  return createHash("sha1").update(String(text ?? ""), "utf8").digest("hex");
}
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
    this.displays = [];
    this.displayRefreshAt = 0;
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

  normalizeDisplays(raw) {
    const source = Array.isArray(raw?.displays) ? raw.displays : raw?.display ? [raw.display] : [];
    return source
      .filter((item) => item && typeof item === "object")
      .map((item, index) => ({
        id: String(item.id || (item.primary ? "primary" : `display-${index + 1}`)),
        name: String(item.name || (item.primary ? "主显示器" : `显示器 ${index + 1}`)).slice(0, 80),
        x: Number(item.x) || 0,
        y: Number(item.y) || 0,
        w: Math.max(1, Number(item.w) || 1),
        h: Math.max(1, Number(item.h) || 1),
        primary: item.primary === true,
        scale: Number(item.scale) || 1,
      }));
  }

  async refreshDisplays(force = false) {
    if (!force && this.displays.length && Date.now() - this.displayRefreshAt < 1000) {
      return this.displays;
    }
    try {
      const raw = await this.helper.displaysList();
      const list = this.normalizeDisplays(raw);
      if (list.length) {
        this.displays = list;
        this.displayRefreshAt = Date.now();
      }
    } catch (e) {
      this.log("debug", `枚举显示器失败: ${e?.message || e}`);
    }
    return this.displays;
  }

  getDisplays() {
    return this.displays;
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
      const requestedQuality = normalizeCaptureQuality(hello.quality || cfg.captureQuality);
      const requestedFps = normalizeCaptureFps(hello.fps, cfg.captureFps);
      // 新版查看器会自己画独立光标层；被控端就不再把系统光标烤进视频帧，
      // 避免双光标，也让指针反馈不再受 JPEG 帧率限制。老查看器保持原行为。
      const wantsCursorOverlay = hello.cursorOverlay === true;
      const qualityInfo = publicQuality(requestedQuality, requestedFps);
      const displays = await this.refreshDisplays(true);
      const fallbackDisplay = {
        id: "primary",
        name: "主显示器",
        x: 0,
        y: 0,
        w: Math.max(1, Number(screen?.width) || 0),
        h: Math.max(1, Number(screen?.height) || 0),
        primary: true,
        scale: 1,
      };
      const availableDisplays = displays.length ? displays : [fallbackDisplay];
      // 查看器请求的 id 不存在时回退主屏，ready 会带回真正选中的屏幕。
      const selectedDisplay =
        availableDisplays.find((d) => d.id === String(hello.display || "")) ||
        availableDisplays.find((d) => d.primary) ||
        availableDisplays[0];
      const peer = {
        id: viewerId,
        name: String(hello.viewerName ?? "查看器").slice(0, 32),
        host: ip,
      };
      // 能力清单：老版本没有这个字段，新查看器据此提示“对方版本过旧”，
      // 而不是让剪贴板/文件传输静默失败。
      // 剪贴板还依赖原生组件：插件升级时如果 ms-remote-agent.exe 被占用没换掉，
      // 后台是新版但 exe 还是旧的，这里探一下就知道，别让查看器以为能同步。
      const caps = ["files", "fs", "drop", "pull", "clip-ack"];
      try {
        await this.helper.clipSeq();
        caps.unshift("clip");
        // 图片同步依赖新版原生组件（clipboard.kind/getImage/setImage）。
        try {
          await this.helper.clipKind();
          caps.push("clip-image");
        } catch {
          this.log("warn", "原生组件不支持图片剪贴板，本次只同步文本");
        }
      } catch {
        this.log("warn", "原生组件不支持剪贴板，本次不声明 clip 能力（多半是 ms-remote-agent.exe 没更新）");
      }
      const ready = {
        t: "ready",
        v: 1,
        sessionId,
        screen: { width: selectedDisplay.w, height: selectedDisplay.h },
        display: selectedDisplay,
        displays: availableDisplays,
        // 给查看器看的「被控设备」身份；不是查看器自己的身份。
        peer: { id: cfg.deviceId, name: cfg.deviceName },
        epoch: cfg.tempEpoch,
        quality: qualityInfo,
        fps: requestedFps,
        cursorOverlay: wantsCursorOverlay,
        ver: PLUGIN_VERSION,
        caps,
      };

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
        display: selectedDisplay,
        displays: availableDisplays,
        log: this.log,
      });
      this.active = session;
      this.log("info", `${peer.name} (${ip}) 已连接并认证`);
      try {
        const started = await this.helper.captureStart({
          ...captureParams(requestedQuality, requestedFps),
          cursor: !wantsCursorOverlay,
          display: selectedDisplay.id,
        });
        const actualDisplays = this.normalizeDisplays(started);
        if (actualDisplays.length) {
          session.displays = actualDisplays;
          this.displays = actualDisplays;
          this.displayRefreshAt = Date.now();
        }
        const actual =
          this.normalizeDisplays({ display: started?.display })[0] ||
          session.displays.find((d) => d.id === selectedDisplay.id) ||
          selectedDisplay;
        session.display = actual;
        ready.display = actual;
        ready.displays = session.displays;
        ready.screen = { width: actual.w, height: actual.h };
        socket.write(encodeMessage(TYPE_JSON, JSON.stringify(ready), sendState));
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
      this.notify("session-start", {
        direction: "in",
        sessionId,
        peerName: peer.name,
        peerId: peer.id,
        host: ip,
      });
      this.audit({ type: "in", result: "ok", host: ip, peerName: peer.name });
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
  constructor({
    server, socket, reader, sendState, recvKey, peer, sessionId, quality, fps,
    cursorOverlay, display, displays, log,
  }) {
    this.server = server;
    this.socket = socket;
    this.reader = reader;
    this.sendState = sendState;
    this.recvKey = recvKey;
    this.peer = peer;
    this.sessionId = sessionId;
    this.quality = quality || DEFAULT_CAPTURE_QUALITY;
    this.fps = normalizeCaptureFps(fps);
    this.cursorOverlay = cursorOverlay === true;
    this.display = display || { id: "primary" };
    this.displays = Array.isArray(displays) ? displays : [];
    this.qualityBusy = false;
    this.displayBusy = false;
    this.log = log;
    this.closed = false;
    this.needKeyframe = false;
    // 剪贴板：只有查看器要求“双向同步”时才轮询本机剪贴板并回传。
    this.clipWatch = false;
    this.clipTimer = null;
    this.clipSeq = 0;
    this.clipHash = "";
    this.files = new FileReceiver({ notify: this.server.notify, log: this.log });
    // 反向取回：查看器拉文件时，逐块等它回 pull-ack 再发下一块。
    this.pullWaiters = new Map();
    this.pullBusy = false;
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
        } else if (data.t === "display") {
          void this.applyDisplay(data.id);
        } else if (data.t === "clip") {
          void this.applyClipboard(data);
        } else if (data.t === "clip-watch") {
          this.setClipboardWatch(data.on === true);
        } else if (this.files.isFileMessage(data.t)) {
          void this.files.handle(this, data);
        } else if (data.t === "fs-list") {
          void this.replyDirs(data);
        } else if (data.t === "drop-target") {
          void this.replyDropTarget(data);
        } else if (data.t === "item-at") {
          void this.replyItemAt(data);
        } else if (data.t === "pull") {
          void this.pullFile(data);
        } else if (data.t === "pull-ack") {
          this.settlePullAck(data.reqId, Number(data.seq) || 0);
        } else if (data.t === "pull-done") {
          this.log(data.ok === true ? "info" : "warn", `查看器${data.ok === true ? "已收下" : "没能收下"}取回的文件${data.path ? "：" + data.path : ""}`);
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

  /* ---------------- 远端目录浏览 ---------------- */

  async replyDirs(data) {
    const reqId = String(data.reqId || "");
    if (!reqId) return;
    try {
      const info = await listDirs(data.path);
      this.sendJson({ t: "fs-list", reqId, ok: true, ...info });
    } catch (e) {
      this.sendJson({ t: "fs-list", reqId, ok: false, message: e?.message || "无法读取目录" });
    }
  }

  /** 拖拽落点：把归一化坐标换算成被控端那个位置下面的文件夹。 */
  async replyDropTarget(data) {
    const reqId = String(data.reqId || "");
    if (!reqId) return;
    try {
      const r = await dropDirAt(Number(data.nx), Number(data.ny), this.display);
      this.sendJson({ t: "drop-target", reqId, ok: r.ok === true, dir: r.dir || "", point: { x: r.x, y: r.y } });
    } catch (e) {
      this.sendJson({ t: "drop-target", reqId, ok: false, dir: "", message: e?.message || "无法解析落点" });
    }
  }

  /** 取回文件：解析光标下面那个条目的完整路径（文件或文件夹）。 */
  async replyItemAt(data) {
    const reqId = String(data.reqId || "");
    if (!reqId) return;
    try {
      const r = await itemAt(Number(data.nx), Number(data.ny), this.display);
      this.sendJson({
        t: "item-at",
        reqId,
        ok: r.ok === true,
        path: r.path || "",
        isDir: r.isDir === true,
        dir: r.dir || "",
        point: { x: r.x, y: r.y },
      });
    } catch (e) {
      this.sendJson({ t: "item-at", reqId, ok: false, message: e?.message || "无法解析落点" });
    }
  }

  /* ---------------- 反向取回（远端 → 本机） ---------------- */

  async pullFile(data) {
    const reqId = String(data.reqId || "");
    if (this.closed || !reqId) return;
    if (this.pullBusy) {
      this.sendJson({ t: "pull-error", reqId, message: "上一条取回还没结束" });
      return;
    }
    this.pullBusy = true;
    try {
      const info = await streamFileToViewer({
        path: data.path,
        reqId,
        send: (msg) => this.sendJson(msg),
        waitAck: (seq) => this.waitPullAck(reqId, seq),
        log: this.log,
      });
      this.server.log("info", `已回传文件给查看器：${info.name}（${(info.size / 1024 / 1024).toFixed(1)} MB）`);
    } catch (e) {
      this.sendJson({ t: "pull-error", reqId, message: e?.message || "取回失败" });
      this.server.log("warn", `回传文件失败: ${e?.message || e}`);
    } finally {
      this.pullBusy = false;
      for (const [, w] of this.pullWaiters) w.reject(new Error("取回结束"));
      this.pullWaiters.clear();
    }
  }

  waitPullAck(reqId, seq) {
    return new Promise((resolve, reject) => {
      const key = `${reqId}:${seq}`;
      const timer = setTimeout(() => {
        this.pullWaiters.delete(key);
        reject(new Error("对端确认超时"));
      }, 20000);
      timer.unref?.();
      this.pullWaiters.set(key, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  settlePullAck(reqId, seq) {
    const key = `${String(reqId)}:${Number(seq) || 0}`;
    const w = this.pullWaiters.get(key);
    if (!w) return;
    this.pullWaiters.delete(key);
    w.resolve();
  }

  /* ---------------- 剪贴板同步 ---------------- */

  async applyClipboard(data) {
    if (this.closed) return;
    const payload = data && typeof data === "object" ? data : { text: data };
    // 图片：还原成 CF_DIB 原始字节再写系统剪贴板。
    if (payload.kind === "image" || payload.dib) {
      try {
        const img = decodeClipImage(payload);
        this.clipHash = `i:${hashBytes(img.dib)}`;
        await this.server.helper.clipSetImage(img.dib);
        this.clipSeq = await this.server.helper.clipSeq();
        const desc = describeImage(img.w, img.h, img.dib.length);
        this.server.log("info", `剪贴板图片已更新（${desc}，来自查看器）`);
        this.server.notify("clipboard", { direction: "in", image: true, w: img.w, h: img.h });
      } catch (e) {
        this.server.log("warn", `写入剪贴板图片失败: ${e?.message || e}`);
      }
      return;
    }
    const value = typeof payload.text === "string" ? payload.text : "";
    if (!value) return;
    this.clipHash = hashText(value);
    try {
      await this.server.helper.clipSet(value);
      this.clipSeq = await this.server.helper.clipSeq();
      this.server.log("debug", `剪贴板已更新（${value.length} 字符，来自查看器）`);
      this.server.notify("clipboard", { direction: "in", chars: value.length });
    } catch (e) {
      this.server.log("debug", `写入剪贴板失败: ${e?.message || e}`);
    }
  }

  setClipboardWatch(on) {
    if (this.closed) return;
    this.clipWatch = Boolean(on);
    if (!this.clipWatch) {
      clearInterval(this.clipTimer);
      this.clipTimer = null;
      this.sendJson({ t: "clip-watch-ack", on: false });
      return;
    }
    if (this.clipTimer) return;
    void (async () => {
      try {
        this.clipSeq = await this.server.helper.clipSeq();
      } catch {
        /* ignore */
      }
      // 明确回执：查看端据此判断同步是否真的生效（旧版本不会回这条）。
      this.sendJson({ t: "clip-watch-ack", on: Boolean(this.clipWatch) });
    })();
    this.clipTimer = setInterval(() => {
      void this.pollClipboard();
    }, CLIP_POLL_MS);
    this.clipTimer.unref?.();
  }

  async pollClipboard() {
    if (this.closed || !this.clipWatch) return;
    try {
      let seq = 0;
      try {
        seq = await this.server.helper.clipSeq();
      } catch {
        /* 取不到序列号就退化成按内容比对 */
      }
      // 序列号不可用（部分环境恒为 0）时不能直接放弃，否则“同步开着但永远不动”。
      if (seq) {
        if (seq === this.clipSeq) return;
        this.clipSeq = seq;
      } else {
        const now = Date.now();
        if (now - (this.clipFallbackAt || 0) < 2000) return;
        this.clipFallbackAt = now;
      }
      const kind = await this.server.helper.clipKind();
      // 文本优先：带格式复制时文本比整页截图更有用。
      if (kind.text) {
        const got = await this.server.helper.clipGet(CLIP_TEXT_LIMIT);
        const text = got.text || "";
        if (!text) return;
        const hash = hashText(text);
        // 和自己刚写给系统剪贴板的内容一样就不回传，避免两端来回弹。
        if (hash === this.clipHash) return;
        this.clipHash = hash;
        this.sendJson({ t: "clip", kind: "text", text });
        this.server.notify("clipboard", { direction: "out", chars: text.length });
        return;
      }
      if (kind.image) {
        const img = await this.server.helper.clipGetImage();
        const hash = `i:${hashBytes(img.dib)}`;
        if (hash === this.clipHash) return;
        const payload = encodeClipImage(img.dib, img.w, img.h);
        this.clipHash = hash;
        this.sendJson({ t: "clip", ...payload });
        const desc = describeImage(img.w, img.h, img.dib.length);
        this.server.log("info", `把剪贴板图片回传给查看器（${desc}）`);
        this.server.notify("clipboard", { direction: "out", image: true, w: img.w, h: img.h });
        return;
      }
      this.clipHash = "";
    } catch (e) {
      this.server.log("debug", `读取剪贴板失败: ${e?.message || e}`);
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
        display: this.display.id,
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

  async applyDisplay(id) {
    if (this.closed) return;
    const wanted = String(id || "");
    if (!wanted) {
      this.sendJson({ t: "display", ok: false, code: "E_BAD_DISPLAY", message: "缺少显示器 id" });
      return;
    }
    if (wanted === this.display.id) {
      this.sendJson({
        t: "display",
        ok: true,
        display: this.display,
        displays: this.displays,
        screen: { width: this.display.w, height: this.display.h },
      });
      return;
    }
    if (this.displayBusy || this.qualityBusy) {
      this.sendJson({ t: "display", ok: false, code: "E_BUSY", message: "画面参数正在切换" });
      return;
    }
    this.displayBusy = true;
    try {
      const list = await this.server.refreshDisplays(true);
      const target = list.find((d) => d.id === wanted);
      if (!target) {
        this.sendJson({
          t: "display",
          ok: false,
          code: "E_NO_DISPLAY",
          message: "远端已找不到这块显示器",
          displays: list,
        });
        return;
      }
      await this.server.helper.captureStart({
        ...captureParams(this.quality, this.fps),
        cursor: !this.cursorOverlay,
        display: target.id,
      });
      this.display = target;
      this.displays = list;
      this.server.log("info", `切换远端显示器：${target.name} (${target.w}×${target.h})`);
      this.sendJson({
        t: "display",
        ok: true,
        display: target,
        displays: list,
        screen: { width: target.w, height: target.h },
      });
      void this.server.helper.call("capture.keyframe", {}, 3000).catch(() => {});
    } catch (e) {
      this.sendJson({
        t: "display",
        ok: false,
        code: "E_HELPER",
        message: e?.message || "切换显示器失败",
      });
    } finally {
      this.displayBusy = false;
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
    clearInterval(this.clipTimer);
    this.clipTimer = null;
    // 反向取回还在等查看器确认的块：直接失败，别让发送协程挂在超时上。
    for (const [, w] of this.pullWaiters || []) w.reject(new Error("会话已结束"));
    (this.pullWaiters || new Map()).clear();
    try {
      this.files.dispose();
    } catch {
      /* ignore */
    }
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
