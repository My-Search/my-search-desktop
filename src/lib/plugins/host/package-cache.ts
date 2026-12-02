/**
 * 已下载安装包的内存缓存（会话内有效）。
 *
 * 场景：更新包下载完成、确认弹窗被用户关掉后，再次点「更新」不应重新走整包
 * 下载（大包在弱网下很慢）。按 `插件 id + 包 sha256` 命中，命中即复用已预处理
 * 的文件列表，弹窗直接从内存打开。
 *
 * 只缓存「已验签并解包」的结果，最多保留 4 个插件，避免长期占用内存；
 * 安装成功后主动清除，安装失败/取消则保留，方便用户直接重试。
 */

import type { PreparedInstall } from "../install.ts";

interface CachedPackage {
  sha256: string;
  hostVersion: string;
  prepared: PreparedInstall;
}

const MAX_ENTRIES = 4;
const cache = new Map<string, CachedPackage>();

function currentHostVersion(): string {
  return typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "";
}

/** 命中则返回已预处理好的包（并按 LRU 刷新顺序），否则 null。 */
export function getCachedPackage(pluginId: string, sha256: string): PreparedInstall | null {
  const hit = cache.get(pluginId);
  if (!hit || hit.sha256 !== sha256 || hit.hostVersion !== currentHostVersion()) {
    return null;
  }
  // LRU：命中后移到队尾
  cache.delete(pluginId);
  cache.set(pluginId, hit);
  return hit.prepared;
}

/** 下载并预处理成功后写入缓存。 */
export function putCachedPackage(pluginId: string, sha256: string, prepared: PreparedInstall): void {
  cache.delete(pluginId);
  cache.set(pluginId, { sha256, hostVersion: currentHostVersion(), prepared });
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 安装成功后清除，避免旧包占位。 */
export function dropCachedPackage(pluginId: string): void {
  cache.delete(pluginId);
}
