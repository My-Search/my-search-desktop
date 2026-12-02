/**
 * 查看端键盘独占：启动 helper 的 `--keyboard-hook` 独立进程。
 *
 * 这个进程安装 WH_KEYBOARD_LL，把本地物理键盘事件吞掉并通过 stdout 逐行 JSON
 * 交给这里，再由插件后台转发给被控端。只有查看端会话窗口聚焦时才会启动；
 * 进程退出（主动停止/异常/会话结束）后钩子自动释放，本地键盘恢复。
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";

import { HELPER_PATH } from "./helper.mjs";

export class KeyboardHook extends EventEmitter {
  constructor(log) {
    super();
    this.log = log || (() => {});
    this.proc = null;
    this.starting = false;
    this.onKey = null;
    this.pressed = new Set();
    this.startTimer = null;
  }

  get active() {
    return Boolean(this.proc && this.proc.exitCode == null && !this.proc.killed);
  }

  async start(onKey) {
    if (this.active) return { ok: true, active: true };
    if (this.starting) return { ok: false, code: "E_BUSY", message: "键盘接管正在启动" };
    if (!existsSync(HELPER_PATH)) {
      return { ok: false, code: "E_HELPER", message: "辅助进程不存在，请重新安装插件" };
    }
    this.starting = true;
    this.onKey = typeof onKey === "function" ? onKey : null;
    this.pressed.clear();
    let resolveStart;
    let rejectStart;
    const ready = new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    let proc;
    try {
      proc = spawn(HELPER_PATH, ["--keyboard-hook"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;
      let buf = "";
      proc.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (buf.includes("\n")) {
          const line = buf.slice(0, buf.indexOf("\n")).replace(/\r$/, "").trim();
          buf = buf.slice(buf.indexOf("\n") + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.event === "ready") resolveStart({ ok: true, active: true });
          else if (msg.event === "key") this.handleKey(msg);
          else if (msg.event === "error") {
            const err = new Error(msg.message || "键盘钩子启动失败");
            err.code = "E_KEYBOARD_HOOK";
            rejectStart(err);
          }
        }
      });
      proc.stderr.on("data", (d) => {
        const text = d.toString("utf8").trim();
        if (text) this.log("debug", `键盘钩子: ${text.slice(0, 300)}`);
      });
      proc.on("error", (e) => {
        this.log("error", `键盘钩子启动失败: ${e?.message || e}`);
        rejectStart(e);
      });
      proc.on("exit", (code) => {
        if (this.proc !== proc) return;
        this.proc = null;
        const cb = this.onKey;
        const held = [...this.pressed];
        this.onKey = null;
        this.pressed.clear();
        for (const vk of held) {
          try { cb && cb({ vk, down: false }); } catch { /* ignore */ }
        }
        this.log("warn", `键盘钩子退出：code=${code}`);
        rejectStart(new Error("键盘钩子已退出"));
        this.emit("exit", code);
      });
      this.startTimer = setTimeout(() => rejectStart(new Error("键盘钩子启动超时")), 5000);
      const r = await ready;
      clearTimeout(this.startTimer);
      this.startTimer = null;
      this.starting = false;
      this.log("info", "已接管本地键盘，按键直达被控端");
      return r;
    } catch (e) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
      this.starting = false;
      this.onKey = null;
      this.pressed.clear();
      if (this.proc === proc) this.proc = null;
      try { proc && proc.kill(); } catch { /* ignore */ }
      return { ok: false, code: e?.code || "E_KEYBOARD_HOOK", message: e?.message || "键盘接管失败" };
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

  stop() {
    const proc = this.proc;
    this.proc = null;
    const cb = this.onKey;
    const held = [...this.pressed];
    this.onKey = null;
    this.pressed.clear();
    for (const vk of held) {
      try { cb && cb({ vk, down: false }); } catch { /* ignore */ }
    }
    try { proc && proc.kill(); } catch { /* ignore */ }
  }
}
