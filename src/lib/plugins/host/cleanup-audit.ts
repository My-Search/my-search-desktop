/**
 * 会话清理审计（宿主兜底）。
 *
 * 为什么需要：
 * inlay 插件与宿主跑在同一个 window / document 里。宿主销毁插件会话时，
 * 只能"请求"插件自己收尾（`host.__msPluginCleanup`），无法强制清掉插件闭包里的
 * `setInterval` / 事件订阅。于是插件一旦漏注册，旧脚本会在 DOM 被摘掉后继续跑；
 * 而它若用 `document.getElementById` 查找元素，找到的会是**新挂载界面**里的同名
 * 元素，把冻结的旧状态写进去。典型症状：主面板「临时密码」右侧在
 * 「xx:xx 后更换」与「已过期」之间每秒闪换（v1.0.23 的局域网远控即此问题）。
 *
 * 宿主没有办法隔离子树，所以这里把"插件没实现清理"从**隐性泄漏**变成**显性诊断**：
 *   1. 记录缺钩子的插件（供诊断 / 回归测试查询）；
 *   2. 每个插件每次运行只告警一次（控制台），调用方可把同一条消息写进插件日志。
 */

const missing = new Set<string>();
const warned = new Set<string>();

export interface CleanupAuditResult {
  /** 插件实现了清理钩子 */
  ok: boolean;
  /** 首次发现该插件缺钩子时给出可直接写日志的说明；后续调用为 undefined */
  message?: string;
}

/**
 * 检查会话载体上有没有 `__msPluginCleanup`。
 *
 * @param pluginId 插件 id（只用于告警文案与记录）
 * @param container 会话载体 DOM（插件脚本收到的是同一个节点）
 */
export function auditSessionCleanup(pluginId: string, container: unknown): CleanupAuditResult {
  const hook = (container as { __msPluginCleanup?: unknown } | null | undefined)?.__msPluginCleanup;
  if (typeof hook === "function") return { ok: true };

  missing.add(pluginId);
  if (warned.has(pluginId)) return { ok: false };
  warned.add(pluginId);

  const message =
    "[宿主] 该插件未实现会话清理钩子（host.__msPluginCleanup）：会话销毁后旧脚本的定时器/轮询不会被回收，" +
    "会继续写入重新挂载后的界面。请在插件入口脚本里注册清理函数，" +
    "例如：host.__msPluginCleanup = function () { clearInterval(timer); off(); };";
  // 开发期可见即可；生产环境由调用方写入插件日志，避免每次卸载都刷控制台
  console.warn(`[插件] ${pluginId} ${message}`);
  return { ok: false, message };
}

/** 本轮运行中缺少清理钩子的插件（诊断 / 测试用） */
export function missingCleanupPlugins(): string[] {
  return [...missing];
}

/** 清空审计记录（测试用） */
export function resetSessionCleanupAudit(): void {
  missing.clear();
  warned.clear();
}
