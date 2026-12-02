/**
 * 本机会话窗口用的 MJPEG / 输入网关。
 *
 * 只监听 127.0.0.1 随机端口，并用 32 字节随机 token 校验；插件会话窗口
 * （isolated:false）通过 http://127.0.0.1 读取 MJPEG，避免把 80KB/帧的
 * base64 数据反复穿过宿主通知总线。
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

/** 读 JPEG SOF 段里的宽高，判断这张补丁是否覆盖整屏。 */
function jpegMatchesSize(jpeg, width, height) {
  var i = 2;
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) {
      i += 1;
      continue;
    }
    var marker = jpeg[i + 1];
    if (marker >= 0xc0 && marker <= 0xc3) {
      var h = jpeg.readUInt16BE(i + 5);
      var w = jpeg.readUInt16BE(i + 7);
      return w === width && h === height;
    }
    var len = jpeg.readUInt16BE(i + 2);
    if (len < 2) return false;
    i += 2 + len;
  }
  return false;
}

export class SessionHub {
  constructor({ onInput, onDisconnect, onNoViewers, getState }) {
    this.onInput = onInput;
    this.onDisconnect = onDisconnect;
    this.onNoViewers = onNoViewers;
    this.getState = getState;
    this.token = randomBytes(24).toString("hex");
    this.server = null;
    this.port = 0;
    this.clients = new Set();
    // 只有真正有查看器连过画面流，才用“查看器全部关闭”来结束会话；
    // 避免会话刚建立、窗口还没连上时被误判。
    this.viewerSeen = false;
    this.emptyTimer = null;
    this.frame = null;
    this.frameSeq = 0;
    this.keyFrame = null;
    this.keyFrameSeq = 0;
    this.width = 0;
    this.height = 0;
    this.lastFrameAt = 0;
  }

  async start() {
    const server = createServer((req, res) => this.handle(req, res));
    this.server = server;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    this.port = server.address().port;
    const base = `http://127.0.0.1:${this.port}`;
    return {
      base,
      streamUrl: `${base}/stream?token=${this.token}`,
      inputUrl: `${base}/input?token=${this.token}`,
      stateUrl: `${base}/state?token=${this.token}`,
      disconnectUrl: `${base}/disconnect?token=${this.token}`,
    };
  }

  async stop() {
    clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
    this.viewerSeen = false;
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.clients.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise((resolve) => server.close(() => resolve()));
  }

  /**
   * 查看器窗口关闭时，页面卸载事件可能来不及发 RPC；画面流断开是更可靠的信号。
   * 留 4 秒宽限，防止刷新页面或短暂重连被误判为断开。
   */
  scheduleNoViewerCheck() {
    clearTimeout(this.emptyTimer);
    this.emptyTimer = null;
    if (!this.viewerSeen || this.clients.size > 0) return;
    this.emptyTimer = setTimeout(() => {
      this.emptyTimer = null;
      if (this.viewerSeen && this.clients.size === 0) {
        try {
          if (this.onNoViewers) this.onNoViewers();
        } catch {
          /* ignore */
        }
      }
    }, 4000);
  }

  setFrame(frame) {
    var f = {
      jpeg: frame.jpeg,
      x: frame.x || 0,
      y: frame.y || 0,
      width: frame.width,
      height: frame.height,
    };
    // 只把真正覆盖整屏的帧留作“底图”，局部补丁不能当新客户端的首帧。
    if (f.x === 0 && f.y === 0 && jpegMatchesSize(f.jpeg, f.width, f.height)) {
      this.keyFrame = f;
      this.keyFrameSeq = frame.seq;
    }
    this.frame = f;
    this.frameSeq = frame.seq;
    this.width = frame.width;
    this.height = frame.height;
    this.lastFrameAt = Date.now();
    for (const res of this.clients) this.pushLatest(res);
  }

  /**
   * 每个 MJPEG 客户端最多只排一帧：上一帧写完后才画下一帧，期间只保留最新帧。
   * 旧实现直接 res.write 三连，浏览器解码慢时 Node 缓冲会堆到 2MB，
   * 画面看起来“卡住”，但输入通道仍然正常。
   */
  pushLatest(res, preferKey) {
    if (!this.frame || res._lrWriting || res.writableEnded) return;
    var seq = preferKey && this.keyFrame ? this.keyFrameSeq : this.frameSeq;
    if (res._lrSentSeq === seq) return;
    var f = preferKey && this.keyFrame ? this.keyFrame : this.frame;
    if (!f) return;
    var jpeg = f.jpeg;
    var head = Buffer.from(
      `--frame\r\nContent-Type: image/jpeg\r\n` +
        `X-LR-X: ${f.x}\r\nX-LR-Y: ${f.y}\r\nX-LR-W: ${f.width}\r\nX-LR-H: ${f.height}\r\n` +
        `Content-Length: ${jpeg.length}\r\n\r\n`,
      "utf8"
    );
    res._lrWriting = true;
    res.write(head);
    res.write(jpeg);
    res.write("\r\n", () => {
      res._lrWriting = false;
      res._lrSentSeq = seq;
      // 写入期间可能又来了新帧，只补最新那一张。
      if (!res.writableEnded && this.frameSeq !== seq) this.pushLatest(res);
    });
  }

  snapshotFrame() {
    if (!this.frame) return null;
    return {
      seq: this.frameSeq,
      x: this.frame.x,
      y: this.frame.y,
      width: this.frame.width,
      height: this.frame.height,
      at: this.lastFrameAt,
      jpeg: this.frame.jpeg,
    };
  }

  handle(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.searchParams.get("token") !== this.token) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("forbidden");
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    // WebView2 从 tauri:// 访问 127.0.0.1 可能触发 Private Network Access 预检。
    if (String(req.headers["access-control-request-private-network"] || "") === "true") {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/stream" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "multipart/x-mixed-replace; boundary=frame",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        Pragma: "no-cache",
        Connection: "keep-alive",
      });
      this.clients.add(res);
      this.viewerSeen = true;
      clearTimeout(this.emptyTimer);
      this.emptyTimer = null;
      if (this.keyFrame) this.pushLatest(res, true);
      else if (this.frame) this.pushLatest(res);
      req.on("close", () => {
        this.clients.delete(res);
        this.scheduleNoViewerCheck();
      });
      return;
    }

    if (url.pathname === "/input" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 8192) req.destroy();
      });
      req.on("end", () => {
        try {
          const data = JSON.parse(body || "{}");
          const ok = this.onInput ? this.onInput(data) : false;
          res.writeHead(ok ? 200 : 409, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e?.message || "bad request" }));
        }
      });
      return;
    }

    if (url.pathname === "/state" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(this.getState ? this.getState() : {}));
      return;
    }

    if (url.pathname === "/disconnect" && req.method === "POST") {
      try {
        if (this.onDisconnect) this.onDisconnect();
      } catch {
        /* ignore */
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found");
  }
}
