/**
 * 查看端键盘独占：启动 helper 的 `--keyboard-hook --idle` 独立进程。
 *
 * 这个进程安装 WH_KEYBOARD_LL，但以「空转」方式启动：钩子装好、按键照常放行，
 * 只有后台往 stdin 写一条 `on` 才开始吞键，写 `off` 立刻把键盘还给本机。
 * 这样接管/释放只是一次管道写入，不再每次重新 spawn 进程、重新安装钩子——
 * 远控窗口一聚焦就能马上接管，切走后也能马上释放。
 *
 * 进程在会话建立时预热（prepare），会话全部结束后 dispose；单路关闭只释放接管。
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";

import { HELPER_PATH } from "./helper.mjs";

const START_TIMEOUT_MS = 5000;

export class KeyboardHook extends EventEmitter {
  constructor(log) {
    super();
    this.log = log || (() => {});
    this.proc = null;
    this.readyPromise = null;
    this.onKey = null;
    this.pressed = new Set();
    this.startTimer = null;
    this.capturing = false;
  }

  /** 进程是否存活（预热完成后即使没接管也为 true）。 */
  get active() {
    return Boolean(this.proc && this.proc.exitCode == null && !this.proc.killed);
  }

  /** 是否正在吞键（= 钩子活着且已下发 on）。 */
  get capturingNow() {
    return this.capturing && this.active;
  }

  /**
   * 预热：把钩子进程拉起来并等它 ready，但**不接管**，按键照常进本机。
   * 会话一建立就调用，把 spawn + 装钩子的几百毫秒提前铺掉。
   */
  prepare() {
    if (this.active) return Promise.resolve({ ok: true, active: true });
    if (this.readyPromise) return this.readyPromise;
    if (!existsSync(HELPER_PATH)) {
      return Promise.resolve({ ok: false, code: "E_HELPER", message: "辅助进程不存在，请重新安装插件" });
    }

    let resolveReady;
    const ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    this.readyPromise = ready;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolveReady(value);
    };
    const fail = (message, code) => settle({ ok: false, code: code || "E_KEYBOARD_HOOK", message: message || "键盘接管失败" });

    let proc;
    try {
      proc = spawn(HELPER_PATH, ["--keyboard-hook", "--idle"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      this.readyPromise = null;
      return Promise.resolve({ ok: false, code: e?.code || "E_KEYBOARD_HOOK", message: e?.message || "键盘钩子启动失败" });
    }
    this.proc = proc;
    this.capturing = false;

    let buf = "";
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const line = buf.slice(0, buf.indexOf("\n")).replace(/\r$/, "").trim();
        buf = buf.slice(buf.indexOf("\n") + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.event === "ready") {
          clearTimeout(this.startTimer);
          this.startTimer = null;
          this.readyPromise = null;
          settle({ ok: true, active: true });
        } else if (msg.event === "key") {
          // 钩子只在 on 之后才吐键；这里再兜一层，释放瞬间在途的键不再转发。
          if (this.capturing) this.handleKey(msg);
        } else if (msg.event === "error") {
          clearTimeout(this.startTimer);
          this.startTimer = null;
          this.readyPromise = null;
          fail(msg.message || "键盘钩子启动失败");
        }
      }
    });
    proc.stderr.on("data", (d) => {
      const text = d.toString("utf8").trim();
      if (text) this.log("debug", `键盘钩子: ${text.slice(0, 300)}`);
    });
    // 管道被对端关掉时不要让后台进程被 EPIPE 崩掉。
    proc.stdin.on("error", () => { /* ignore */ });
    proc.on("error", (e) => {
      this.log("error", `键盘钩子启动失败: ${e?.message || e}`);
      clearTimeout(this.startTimer);
      this.startTimer = null;
      this.readyPromise = null;
      fail(e?.message || "键盘钩子启动失败");
    });
    proc.on("exit", (code) => {
      if (this.proc !== proc) return;
      const wasCapturing = this.capturing;
      this.proc = null;
      this.capturing = false;
      this.readyPromise = null;
      clearTimeout(this.startTimer);
      this.startTimer = null;
      this.flushPressed();
      if (wasCapturing) this.log("warn", `键盘钩子退出：code=${code}`);
      fail("键盘钩子已退出");
      this.emit("exit", code);
    });
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      this.readyPromise = null;
      fail("键盘钩子启动超时");
    }, START_TIMEOUT_MS);

    return ready;
  }

  async start(onKey) {
    this.onKey = typeof onKey === "function" ? onKey : this.onKey;
    const r = await this.prepare();
    if (!r.ok) {
      this.onKey = null;
      return r;
    }
    if (!this.active) return { ok: false, code: "E_KEYBOARD_HOOK", message: "键盘钩子已退出" };
    if (!this.capturingNow) {
      this.pressed.clear();
      this.capturing = true;
      this.write("on");
      this.log("info", "已接管本地键盘，按键直达被控端");
    }
    return { ok: true, active: true };
  }

  /** 只切换「是否吞键」，进程保持存活，便于下一次瞬时接管。 */
  setCapture(on) {
    const want = Boolean(on);
    if (this.capturing === want) return;
    this.capturing = want;
    if (!want) this.flushPressed();
    if (this.active) this.write(want ? "on" : "off");
  }

  /** 释放接管（默认保留进程，切回来能立刻再接管）。 */
  stop() {
    this.setCapture(false);
    this.onKey = null;
  }

  /** 彻底结束钩子进程（会话全部结束/后台退出时）。 */
  dispose() {
    const proc = this.proc;
    this.proc = null;
    this.capturing = false;
    this.readyPromise = null;
    this.flushPressed();
    this.onKey = null;
    try { proc && proc.kill(); } catch { /* ignore */ }
  }

  write(cmd) {
    try {
      if (this.proc && this.proc.stdin?.writable) this.proc.stdin.write(`${cmd}\n`);
    } catch (e) {
      this.log("debug", `键盘钩子命令失败: ${e?.message || e}`);
    }
  }

  /** 释放时给被控端补发 key-up，避免远端卡住修饰键。 */
  flushPressed() {
    const cb = this.onKey;
    const held = [...this.pressed];
    this.pressed.clear();
    for (const vk of held) {
      try { cb && cb({ vk, down: false }); } catch { /* ignore */ }
    }
  }

  handleKey(msg) {
    const vk = Number(msg.vk) || 0;
    if (!vk) return;
    const down = Boolean(msg.down);
    if (down) this.pressed.add(vk);
    else this.pressed.delete(vk);
    const event = { vk, down, scan: Number(msg.scan) || 0, extended: Boolean(msg.extended) };
    this.emit("key", event);
    if (!this.onKey) return;
    try {
      this.onKey(event);
    } catch (e) {
      this.log("debug", `键盘转发失败: ${e?.message || e}`);
    }
  }
}
