/**
 * 插件注册表自愈的对账契约（纯逻辑，无 Tauri / 无真实磁盘）。
 *
 * 背景：2026-12-10 事故 —— WebView 把 Local Storage 的 leveldb 整库删掉重建，
 * 注册表归零，`loadRegistry()` 静默返回空表，磁盘上 11 个插件从面板消失。
 *
 * 这里钉死「自愈」的边界（纯 JS，断言即契约）：
 *   1. 磁盘有、注册表无 → 必须重建（否则文件在也永远看不见）；
 *   2. 极高风险权限（backend.spawn 等）绝不能被自愈悄悄授予；
 *   3. 从镜像恢复时用户态（暂停使用/自启动/主题/授权）不得被清单覆盖；
 *   4. 磁盘真的没了才删记录；目录直挂（dev）与内置插件不受此规则影响；
 *   5. 幂等：同一份数据对账两次，第二次不得再写。
 *
 * 用法: node test/plugin-registry-heal.test.mjs
 */
import assert from "node:assert/strict";

import { dirIsManaged, parseRegistryJson, reconcileRegistry } from "../src/lib/plugins/registry-reconcile.ts";
import { createPluginRecord, PLUGIN_REGISTRY_VERSION } from "../src/lib/plugins/registry.ts";

const emptyRegistry = () => ({ version: PLUGIN_REGISTRY_VERSION, plugins: [] });

/** 一份合法的最小清单 */
const manifestJson = (id, version = "1.0.0", extra = {}) =>
  JSON.stringify({ id, name: id, version, apiVersion: 1, ...extra });

/** 把 id 列表变成磁盘扫描结果 */
const diskOf = (ids, version = "1.0.0") =>
  ids.map((id) => ({ dirName: id, id, manifest: manifestJson(id, version) }));

const find = (reg, id) => reg.plugins.find((p) => p.id === id);

/* ---------------------------------------------------------------- 1. 重建 */

{
  const ids = ["com.demo.alpha", "com.mysearch.market", "com.demo.todo"];
  const { registry, report } = reconcileRegistry(emptyRegistry(), null, diskOf(ids));

  assert.deepEqual([...report.recovered].sort(), [...ids].sort(), "磁盘上的插件必须全部被重建");
  assert.equal(report.changed, true, "空表 + 有插件 = 必须写回");
  assert.equal(registry.plugins.length, 3);

  // 普通插件：落在 plugins/<id>，来源标记为「磁盘恢复」
  const alpha = find(registry, "com.demo.alpha");
  assert.equal(alpha.dir, "plugins/com.demo.alpha");
  assert.deepEqual(alpha.source, { kind: "file", ref: "磁盘恢复" });

  // 内置插件：dir 为空、来源 builtin（与正常安装流程一致）
  const market = find(registry, "com.mysearch.market");
  assert.equal(market.dir, "");
  assert.deepEqual(market.source, { kind: "builtin" });

  // 重建出来的记录必须是「可用」状态
  assert.equal(alpha.enabled, true);
  assert.equal(alpha.version, "1.0.0");
}

/* ------------------------------------------- 2. 极高风险权限不自动授予 */

{
  const disk = [
    {
      id: "com.demo.danger",
      manifest: manifestJson("com.demo.danger", "1.0.0", {
        permissions: ["gesture.exec", "plugin.install", "ui.inlay", "store"],
      }),
    },
  ];
  const { registry } = reconcileRegistry(emptyRegistry(), null, disk);
  const rec = find(registry, "com.demo.danger");
  assert.deepEqual(rec.grants.map((g) => g.permission).sort(), ["store", "ui.inlay"]);
  assert.equal(rec.grants.every((g) => g.source === "install"), true);
}

/* --------------------------------------- 3. 镜像恢复用户态 + 版本以磁盘为准 */

{
  const baseManifest = JSON.parse(manifestJson("com.demo.todo", "1.0.0", { permissions: ["ui.inlay"] }));
  const mirrorRecord = createPluginRecord({
    manifest: baseManifest,
    dir: "plugins/com.demo.todo",
    source: { kind: "market", ref: "https://example.com/todo.mspp" },
    grants: ["ui.inlay", "backend.spawn"],
    now: 1_700_000_000_000,
  });
  mirrorRecord.enabled = false; // 用户在这台机器上「暂停使用」
  mirrorRecord.autoStart = "never";
  mirrorRecord.themePreference = "dark";
  mirrorRecord.denied = ["ui.notify"];

  const mirror = { version: PLUGIN_REGISTRY_VERSION, plugins: [mirrorRecord] };
  // 磁盘已升到 1.2.0
  const { registry, report } = reconcileRegistry(emptyRegistry(), mirror, diskOf(["com.demo.todo"], "1.2.0"));
  const rec = find(registry, "com.demo.todo");

  assert.deepEqual(report.fromMirror, ["com.demo.todo"], "镜像里的记录要先被捡回来");
  assert.deepEqual(report.aligned, ["com.demo.todo"], "版本落后于磁盘要按磁盘对齐");
  assert.deepEqual(report.recovered, [], "镜像已有记录，不算重建");

  assert.equal(rec.version, "1.2.0", "清单/版本以磁盘为准");
  assert.equal(rec.enabled, false, "暂停使用是用户选择，不能被自愈改回启用");
  assert.equal(rec.autoStart, "never", "自启动策略是用户选择");
  assert.equal(rec.themePreference, "dark", "主题偏好是用户选择");
  assert.deepEqual(rec.denied, ["ui.notify"], "拒绝记录要保留");
  assert.deepEqual(
    rec.grants.map((g) => g.permission).sort(),
    ["backend.spawn", "ui.inlay"],
    "已授权记录要保留（含 critical：那是用户当初在安装时确认过的）"
  );
  assert.equal(rec.installedAt, 1_700_000_000_000, "首次安装时间不能被自愈刷新");
}

/* -------------------------------------------- 4. 磁盘没了才删；dev 挂载保留 */

{
  const installed = createPluginRecord({
    manifest: JSON.parse(manifestJson("com.demo.installed")),
    dir: "plugins/com.demo.installed",
    source: { kind: "file", ref: "x.mspp" },
  });
  const devLinked = createPluginRecord({
    manifest: JSON.parse(manifestJson("com.demo.dev")),
    dir: "D:\\code\\demo-plugin",
    source: { kind: "folder", dev: true },
  });
  const builtin = createPluginRecord({
    manifest: JSON.parse(manifestJson("com.mysearch.market")),
    dir: "",
    source: { kind: "builtin" },
  });

  const local = { version: PLUGIN_REGISTRY_VERSION, plugins: [installed, devLinked, builtin] };
  // 磁盘上一个都没有（内置的落盘副本也被删了）
  const { registry, report } = reconcileRegistry(local, null, []);

  assert.deepEqual(report.dropped, ["com.demo.installed"], "文件真没了才删记录");
  assert.ok(find(registry, "com.demo.dev"), "目录直挂不受磁盘扫描约束");
  assert.ok(find(registry, "com.mysearch.market"), "内置插件记录由资源引导，不因文件缺失移除");
  assert.equal(dirIsManaged(devLinked), null);
  assert.equal(dirIsManaged(builtin), null);
  assert.equal(dirIsManaged(installed), "com.demo.installed");

  // 保守优先：绝对路径（哪怕看起来像 plugins/<id>）不参与「文件没了就删」，
  // 否则老版本存过绝对路径、或用户把插件目录挂在仓库里时会被误删记录。
  const absolute = createPluginRecord({
    manifest: JSON.parse(manifestJson("com.demo.absolute")),
    dir: "C:\\elsewhere\\plugins\\com.demo.absolute",
    source: { kind: "file", ref: "y.mspp" },
  });
  assert.equal(dirIsManaged(absolute), null);
  const keepAbs = reconcileRegistry(
    { version: PLUGIN_REGISTRY_VERSION, plugins: [absolute] },
    null,
    []
  );
  assert.ok(find(keepAbs.registry, "com.demo.absolute"), "绝对路径记录不得被自愈删除");
}

/* ------------------------------------------------------------- 5. 幂等 */

{
  const first = reconcileRegistry(emptyRegistry(), null, diskOf(["com.demo.a", "com.demo.b"]));
  const second = reconcileRegistry(first.registry, null, diskOf(["com.demo.a", "com.demo.b"]));
  assert.equal(second.report.changed, false, "同一份数据第二次对账不得再写盘");
  assert.deepEqual(second.report.recovered, []);
  assert.equal(
    JSON.stringify(second.registry.plugins),
    JSON.stringify(first.registry.plugins),
    "第二次对账不得改动记录"
  );
}

/* ------------------------------------------------- 6. 坏清单：跳过、不抛 */

{
  const disk = [
    { dirName: "com.demo.broken", id: "com.demo.broken", manifest: "{ not json" },
    // 目录在、清单读不出来（被杀软占用 / 正在写入）：存在性已知，但没有清单可重建
    { dirName: "com.demo.locked", id: null, manifest: null },
    { dirName: "com.demo.good", id: "com.demo.good", manifest: manifestJson("com.demo.good") },
  ];
  const { registry, report } = reconcileRegistry(emptyRegistry(), null, disk);
  assert.deepEqual(report.recovered, ["com.demo.good"], "坏清单 / 读不出的目录不能进注册表");
  assert.equal(registry.plugins.length, 1);
}

/* ------------------- 6b. 目录在、清单读不出来 → 不得删掉已有记录 */

{
  const existing = createPluginRecord({
    manifest: JSON.parse(manifestJson("com.demo.locked")),
    dir: "plugins/com.demo.locked",
    source: { kind: "market", ref: "x.mspp" },
  });
  const { registry, report } = reconcileRegistry(
    { version: PLUGIN_REGISTRY_VERSION, plugins: [existing] },
    null,
    [{ dirName: "com.demo.locked", id: null, manifest: null }]
  );
  assert.deepEqual(report.dropped, [], "清单读不出来 ≠ 已卸载，绝不能因为读不到就删记录");
  assert.ok(find(registry, "com.demo.locked"));
}

/* --------------------------------------------- 7. 坏镜像：当没有镜像处理 */

{
  assert.equal(parseRegistryJson("{ broken"), null);
  assert.equal(parseRegistryJson(null), null);
  assert.equal(parseRegistryJson(JSON.stringify({ plugins: "nope" })), null);
  const ok = parseRegistryJson(JSON.stringify({ version: 1, plugins: [{ id: "x" }] }));
  assert.equal(ok?.plugins.length, 1);
}

console.log("plugin-registry-heal: all assertions passed");