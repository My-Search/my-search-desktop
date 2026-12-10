/**
 * 插件注册表自愈（IO 侧）—— 把「磁盘上的插件」变成最终事实。
 *
 * 纯逻辑在 `registry-reconcile.ts`，这里只负责取三份数据、写回、留镜像。
 *
 * 为什么必须有这一步：注册表原本只存在 WebView 的 localStorage，而 Chromium
 * 会因「版本不兼容 / 损坏 / 清理」把整个 Local Storage 的 leveldb 删掉重建
 * （2026-12-10 的 LevelDB 日志："Creating DB ... since it was missing"）。
 * 注册表归零后，`loadRegistry()` 静默返回空表，磁盘上 11 个插件就此从面板消失。
 */

import { isTauri } from "../tauri-bridge.ts";
import { loadRegistryMirror, saveRegistryMirror, scanInstalledPlugins } from "./ipc.ts";
import { loadRegistry, saveRegistry } from "./registry.ts";
import { parseRegistryJson, reconcileRegistry, type ReconcileReport } from "./registry-reconcile.ts";

/** 空报告（不涉及磁盘改动时的返回，便于调用方统一处理） */
function emptyReport(): ReconcileReport {
  return { recovered: [], fromMirror: [], aligned: [], dropped: [], changed: false };
}

/**
 * 以磁盘为准自愈注册表；幂等，可每次启动都跑。
 *
 * 无 Tauri（浏览器里 `npm run dev` 调试）时直接返回空报告：没有磁盘可查。
 */
export async function healPluginRegistryFromDisk(): Promise<ReconcileReport> {
  if (!isTauri) return emptyReport();

  let disk;
  try {
    disk = await scanInstalledPlugins();
  } catch (e) {
    // 扫描失败（权限/IO）时不做任何删改：宁可这轮不自愈，也不能把记录误删
    console.warn("[插件自愈] 扫描插件目录失败，本轮跳过:", e);
    return emptyReport();
  }

  const local = loadRegistry();
  const mirror = parseRegistryJson(await loadRegistryMirror());
  const { registry, report } = reconcileRegistry(local, mirror, disk);

  if (report.changed) saveRegistry(registry);
  // 内容没变也要补镜像：老版本升级上来时镜像可能还不存在
  await saveRegistryMirror(JSON.stringify(registry)).catch((e) => {
    console.warn("[插件自愈] 写入注册表镜像失败:", e);
  });

  if (report.changed) {
    console.info(
      `[插件自愈] 重建 ${report.recovered.length} 个、镜像补回 ${report.fromMirror.length} 个、` +
        `对齐 ${report.aligned.length} 个、移除 ${report.dropped.length} 个` +
        (report.recovered.length ? `：${report.recovered.join(", ")}` : "")
    );
  }
  return report;
}