/**
 * 会话清理审计（宿主兜底）回归。
 *
 * 覆盖：
 *   1. 插件没注册 `host.__msPluginCleanup` 时，审计返回 ok=false 并给出可写日志的说明；
 *   2. 同一插件本次运行只告警一次，不刷屏；
 *   3. 注册了钩子的插件不告警；
 *   4. 视图宿主确实调用审计、并把说明写进插件日志；Rust 侧有对应的 `plugin_log_note` 命令。
 *
 * 背景：inlay 插件与宿主同 document，旧脚本漏清理会写进重新挂载的新界面
 * （局域网远控「临时密码倒计时 / 已过期」闪换即此问题）。
 *
 * 用法: node test/plugin-cleanup-audit.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const {
  auditSessionCleanup,
  missingCleanupPlugins,
  resetSessionCleanupAudit,
} = await import("../src/lib/plugins/host/cleanup-audit.ts");

let passed = 0;
function pass(name) {
  passed++;
  console.log(`PASS  ${name}`);
}

/** 捕获 console.warn（审计只在首次发现时告警） */
function captureWarn(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => lines.push(args.join(" "));
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

/* ============ 1. 缺钩子 → 告警 + 记录 ============ */
{
  resetSessionCleanupAudit();
  let first;
  const warns = captureWarn(() => {
    first = auditSessionCleanup("com.example.leaky", {});
  });
  assert.equal(first.ok, false, "缺钩子应判定为未清理");
  assert.ok(first.message && first.message.includes("__msPluginCleanup"), "说明里应指出要注册的钩子");
  assert.equal(warns.length, 1, "首次发现应告警一次");
  assert.match(warns[0], /com\.example\.leaky/);
  assert.deepEqual(missingCleanupPlugins(), ["com.example.leaky"]);
  pass("缺钩子 → 返回未清理、告警一次、记入缺失名单");
}

/* ============ 2. 同一插件不重复告警 ============ */
{
  resetSessionCleanupAudit();
  captureWarn(() => auditSessionCleanup("com.example.leaky", {}));
  let second;
  const warns = captureWarn(() => {
    second = auditSessionCleanup("com.example.leaky", {});
  });
  assert.equal(second.ok, false);
  assert.equal(second.message, undefined, "后续调用不再返回日志说明（避免重复写日志）");
  assert.equal(warns.length, 0, "同一插件本次运行只告警一次");
  pass("同一插件只告警一次，避免卸载时刷屏");
}

/* ============ 3. 注册了钩子 → 不告警 ============ */
{
  resetSessionCleanupAudit();
  let calls = 0;
  const container = { __msPluginCleanup: () => { calls++; } };
  let result;
  const warns = captureWarn(() => {
    result = auditSessionCleanup("com.example.clean", container);
  });
  assert.equal(result.ok, true, "有钩子应判定为可清理");
  assert.equal(warns.length, 0, "有钩子不应告警");
  assert.deepEqual(missingCleanupPlugins(), []);
  if (typeof container.__msPluginCleanup === "function") container.__msPluginCleanup();
  assert.equal(calls, 1, "审计不替宿主调用钩子，钩子仍由 release 调用");
  pass("已注册钩子的插件不被告警");
}

/* ============ 4. 宿主接线与日志通道契约 ============ */
{
  const viewHost = readFileSync(
    path.join(root, "src/windows/search/usePluginViewHost.ts"),
    "utf8"
  );
  assert.match(viewHost, /auditSessionCleanup\(pluginId, session\.channel\.container\)/, "release 走审计检查");
  assert.match(viewHost, /appendPluginLog\(pluginId, audit\.message\)/, "缺钩子时把说明写进插件日志");

  const ipc = readFileSync(path.join(root, "src/lib/plugins/ipc.ts"), "utf8");
  assert.match(ipc, /invoke\("plugin_log_note"/, "前端通过 plugin_log_note 写日志");

  const rust = readFileSync(path.join(root, "src-tauri/src/plugin_host.rs"), "utf8");
  assert.match(rust, /pub fn plugin_log_note\(/, "Rust 侧提供 plugin_log_note 命令");

  const lib = readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
  assert.match(lib, /plugin_host::plugin_log_note/, "命令已注册到 invoke_handler");
  pass("视图宿主、IPC、Rust 三处接线齐全");
}

console.log(`\n全部通过（${passed} 项）`);
