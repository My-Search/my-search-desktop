/**
 * 插件注册表对账（纯逻辑，无 IO / 无 Tauri 依赖）。
 *
 * 事故背景（2026-12-10）：注册表的唯一权威副本原本只存在 WebView 的 localStorage，
 * 而 Chromium 会因「版本不兼容 / 损坏 / 清理」把整个 Local Storage 的 leveldb 删掉
 * 重建（LevelDB 日志："Creating DB ... since it was missing"）。注册表随之归零，
 * `loadRegistry()` 又把「读不到」静默当作「没装过」——磁盘上 11 个插件从面板消失，
 * 用户没有任何自救入口。
 *
 * 这里把三份数据对账：
 *   1. **磁盘 `plugins/<id>/plugin.json`**（事实：文件在 = 装过，清单/版本以它为准）
 *   2. **localStorage 注册表**（用户态：授权、自启动、主题、暂停使用）
 *   3. **`internal/plugin-registry.json` 落盘镜像**（localStorage 被清时的用户态兜底）
 *
 * 规则：
 *   - 磁盘有、注册表无 → 重建记录（真正的「找回来」）；
 *   - 磁盘有、注册表有但清单/版本旧 → 以磁盘对齐，用户选择一律保留；
 *   - 磁盘已无且记录归我们管 → 删记录（那才是真的卸载残留）；
 *   - 注册表无、镜像有 → 先用镜像把用户态捡回来，再按磁盘校正。
 *
 * IO 与持久化在 `registry-heal.ts`，测试直接跑这个模块（无副作用）。
 */

import { parsePluginManifest } from "./manifest.ts";
import { isKnownPermission, riskOf } from "./permissions.ts";
import {
  createPluginRecord,
  findPlugin,
  PLUGIN_REGISTRY_VERSION,
  upsertPlugin,
  type PluginRecord,
  type PluginRegistryFile,
} from "./registry.ts";

/** 随应用分发、安装后落在 `plugins/` 下的内置插件（记录里的 dir 为空字符串） */
const BUILTIN_PLUGIN_IDS = new Set(["com.mysearch.market", "com.mysearch.file-search"]);

/** 记录里「安装在应用数据目录 plugins/<id>」的相对路径前缀 */
const INSTALLED_DIR_PREFIX = "plugins/";

/** 磁盘扫描得到的一个插件（`plugin.json` 原文可读时才有 id/manifest） */
export interface DiskPlugin {
  /** `plugins/` 下的目录名 */
  dirName: string;
  /** 清单可读且与目录名一致时的 id */
  id: string | null;
  /** plugin.json 原文 */
  manifest: string | null;
}

/** 一次对账的结果 */
export interface ReconcileReport {
  /** 磁盘上有、注册表里没有：本次重建的 id */
  recovered: string[];
  /** 从落盘镜像补回用户态的 id */
  fromMirror: string[];
  /** 清单/版本以磁盘为准做了对齐的 id */
  aligned: string[];
  /** 磁盘上已不存在，记录被移除的 id */
  dropped: string[];
  /** 注册表内容是否发生变化（false = 无需写回） */
  changed: boolean;
}

/** 解析一份注册表 JSON（结构不合法返回 null，不抛异常） */
export function parseRegistryJson(raw: string | null | undefined): PluginRegistryFile | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PluginRegistryFile;
    if (!parsed || !Array.isArray(parsed.plugins)) return null;
    return {
      version: parsed.version ?? PLUGIN_REGISTRY_VERSION,
      plugins: parsed.plugins.filter((p): p is PluginRecord => !!p && typeof p.id === "string"),
    };
  } catch {
    return null;
  }
}

/** 统一成注册表里用的正斜杠相对路径 */
function normalizeDir(dir: string | undefined): string {
  return (dir ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * 取记录里「归我们管」的安装目录名（`plugins/<id>` 的 `<id>`）；不归我们管返回 null。
 *
 * 只认**相对路径** `plugins/<id>` 且必须是单级目录：这是宿主给「从包安装」的插件
 * 写的目录形式，也是「目录还在不在」的判定键。
 * 绝对路径一律视为目录直挂（仓库源码 / 用户自选目录），磁盘扫描看不到它们是
 * 正常的，删记录等于把用户手动挂载的插件干掉；内置插件的 dir 为空（内容随应用
 * 资源分发），文件被删由引导重装——两者都不参与「文件没了就删记录」。
 */
export function dirIsManaged(rec: PluginRecord): string | null {
  const dir = normalizeDir(rec.dir);
  if (!dir) return null;
  if (rec.source?.dev) return null;
  const prefix = `${INSTALLED_DIR_PREFIX}`;
  if (!dir.startsWith(prefix)) return null;
  const name = dir.slice(prefix.length);
  // 只认单级目录名（`plugins/<id>`）；带斜杠的深层路径不是安装目录形式
  return name.length > 0 && !name.includes("/") ? name : null;
}

/** 两条记录的「装的东西」是否一致（只比清单侧字段，用户态不参与） */
function sameInstallation(a: PluginRecord, b: PluginRecord): boolean {
  return (
    a.version === b.version &&
    a.name === b.name &&
    a.apiVersion === b.apiVersion &&
    JSON.stringify(a.manifest) === JSON.stringify(b.manifest)
  );
}

/** 注册表指纹（用于判断是否需要写回） */
export function registryFingerprint(reg: PluginRegistryFile): string {
  return JSON.stringify([...reg.plugins].sort((a, b) => a.id.localeCompare(b.id)));
}

/** 对账结果：应写回的注册表 + 报告 */
export interface ReconcileResult {
  registry: PluginRegistryFile;
  report: ReconcileReport;
}

/**
 * 以磁盘为准对账注册表。
 *
 * @param local     localStorage 里的注册表（可能因为被清空而只有内置项）
 * @param mirror    落盘镜像解析结果（可为 null）
 * @param disk      磁盘扫描结果
 * @param isKnownPermission 权限串校验（注入避免循环依赖）
 */
export function reconcileRegistry(
  local: PluginRegistryFile,
  mirror: PluginRegistryFile | null,
  disk: readonly DiskPlugin[],
  checkPermission: (id: string) => boolean = isKnownPermission
): ReconcileResult {
  const report: ReconcileReport = {
    recovered: [],
    fromMirror: [],
    aligned: [],
    dropped: [],
    changed: false,
  };

  // 1) 合并落盘镜像：用户态（授权/自启动/主题/暂停使用）优先从镜像捡回来
  const merged: PluginRegistryFile = { version: PLUGIN_REGISTRY_VERSION, plugins: [...local.plugins] };
  if (mirror) {
    for (const rec of mirror.plugins) {
      if (findPlugin(merged, rec.id)) continue;
      merged.plugins.push(rec);
      report.fromMirror.push(rec.id);
    }
  }

  const onDisk = new Set(disk.map((d) => d.dirName));

  // 2) 移除「文件真没了」的记录（按**目录存在性**判定：清单一时读不出来 ≠ 已卸载）
  const kept: PluginRecord[] = [];
  for (const rec of merged.plugins) {
    const managedName = dirIsManaged(rec);
    if (managedName !== null && !onDisk.has(managedName)) {
      report.dropped.push(rec.id);
      continue;
    }
    kept.push(rec);
  }
  const reg: PluginRegistryFile = { version: PLUGIN_REGISTRY_VERSION, plugins: kept };

  // 3) 磁盘有、注册表没有 → 重建；有但清单/版本旧 → 以磁盘对齐
  for (const snap of disk) {
    if (!snap.id || !snap.manifest) continue;
    const parsed = parsePluginManifest(snap.manifest, checkPermission);
    if (!parsed.ok) continue; // 清单不合法的目录不进注册表（会在面板里表现为「看不见」，但不会污染注册表）
    const manifest = parsed.manifest;
    const prev = findPlugin(reg, manifest.id);
    const builtin = BUILTIN_PLUGIN_IDS.has(manifest.id);

    if (!prev) {
      // 只自动授予「非极高风险」权限：运行本机程序 / 密钥 / 手势执行等必须由用户
      // 当场确认，不能因为一次自愈就悄悄提权。
      const grants = (manifest.permissions ?? []).filter((p) => riskOf(p) !== "critical");
      reg.plugins.push(
        createPluginRecord({
          manifest,
          dir: builtin ? "" : `${INSTALLED_DIR_PREFIX}${manifest.id}`,
          source: builtin ? { kind: "builtin" } : { kind: "file", ref: "磁盘恢复" },
          grants,
          integrity: { sha256: null, signed: false },
        })
      );
      report.recovered.push(manifest.id);
      continue;
    }

    const incoming = createPluginRecord({ manifest, dir: prev.dir, source: prev.source });
    if (!sameInstallation(prev, incoming)) {
      upsertPlugin(reg, incoming, { preserveUserChoices: true });
      report.aligned.push(manifest.id);
    }
  }

  report.changed = registryFingerprint(reg) !== registryFingerprint(local);
  return { registry: reg, report };
}