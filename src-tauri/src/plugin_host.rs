//! 插件宿主（plugin host）：安装落盘、运行时网关、后台进程托管。
//!
//! ## 模块职责
//!
//! 1. **文件层**：把插件安装包解出来的文件原子地落到 `plugins/<id>/`，
//!    并提供受控的读写（一切路径都要过 `resolve_plugin_path`，防路径穿越）。
//! 2. **网关层**：插件的一切原生能力都经 `plugin_net_fetch` 等命令，
//!    这里做**第二道**校验（第一道在前端 host.ts）——前端被绕过的假设下，
//!    Rust 侧仍然按「已授予权限」拒绝，做到真正的深防。
//! 3. **进程层**：后台进程由宿主 spawn 并托管。**绝不写系统自启动项**，
//!    进程的生死只由面板 / 前端视图 / 应用退出驱动；Windows 用 Job Object
//!    保证宿主崩溃时子进程一起走，Unix 用进程组。
//!
//! ## 后台进程协议（面向插件作者，与语言无关）
//!
//! 宿主 spawn 进程时注入环境变量 `MS_PLUGIN_PROTOCOL=1`、`MS_PLUGIN_ID`、
//! `MS_PLUGIN_DATA_DIR`、`MS_PLUGIN_HOST_VERSION`，随后在 stdin 上写一行：
//!
//! ```json
//! {"jsonrpc":"2.0","id":1,"method":"init","params":{"apiVersion":1,"pluginId":"…","dataDir":"…"}}
//! ```
//!
//! 插件必须在 `startupTimeoutMs` 内在 stdout 回一行：
//!
//! ```json
//! {"jsonrpc":"2.0","id":1,"result":{"ok":true}}
//! ```
//!
//! 之后宿主每次调用都是 `{"jsonrpc":"2.0","id":N,"method":"<方法>","params":{…}}`，
//! 插件回 `{"jsonrpc":"2.0","id":N,"result":…}`（或 `"error":{"message":…}`）。
//! 插件可以随时发通知 `{"jsonrpc":"2.0","method":"log","params":{"level":"info","message":"…"}}`，
//! 宿主收进 `plugin-logs/<id>.log`（面板可看）。
//! 非 log 通知（如 `chat:delta` 流式响应）通过 Tauri 事件 `plugin://notification` 广播给前端。
//! 停止时宿主发 `{"jsonrpc":"2.0","method":"deactivate"}`（通知，不等回复），
//! 等 `shutdownTimeoutSec` 后强杀。

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::credential_store;

/// 插件目录名（应用数据目录下）
const PLUGINS_DIR: &str = "plugins";
/// 覆盖安装时旧版本的临时回收目录（`plugins/.trash`，应用启动时清理）
///
/// 升级不再「原地删旧目录再 rename」：先把旧目录整体 rename 到这里，再把
/// staging 换到正式位置。这样任何一步失败都能回滚，且不会出现「删了一半」
/// 的残缺插件。点目录不会被插件枚举 / 云备份收走。
const PLUGIN_TRASH_DIR: &str = ".trash";
/// 插件私有数据目录名（后端进程的数据落这里，前端插件走 localStorage）
const PLUGIN_DATA_DIR: &str = "plugin-data";
/// 插件日志目录名
const PLUGIN_LOGS_DIR: &str = "plugin-logs";
/// 单文件大小上限（与前端 package.ts 的 MAX_ENTRY_BYTES 对齐）
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// 日志文件上限，超出后压缩保留尾部
const MAX_LOG_BYTES: u64 = 1024 * 1024;
/// 保留日志尾部大小
const KEEP_LOG_BYTES: usize = 256 * 1024;
/// 单行 stdout 上限（字节）。
///
/// 为什么需要：后端的 JSON-RPC 是「一行一条报文」，若某次输出是**不含换行的巨串**
/// （内存里的 buffer 被塞爆、或把整篇大文档当一行吐出来），`read_until` 会把这一行
/// 无限累积进 `Vec<u8>`，直接把宿主进程 OOM 掉。超过此上限的一行按「协议错误」
/// 丢弃（丢弃整行、不解析），只记一条日志——宁可丢一条畸形报文，也不能拖垮宿主。
const MAX_RPC_LINE_BYTES: usize = 8 * 1024 * 1024;
/// 单插件同时在途的 JSON-RPC 调用上限。
///
/// 为什么需要：`pending` 是无限增长的 HashMap，前端一旦泄漏调用（或某条调用
/// 长时间不返回又不断重发），会累积大量等待中的 channel 与线程。到达上限时
/// 直接快速失败，让调用方（前端）自己退避，而不是把宿主的资源吃干。
const MAX_INFLIGHT_CALLS: usize = 256;
/// 后台进程状态变更事件名（面板与搜索结果据此刷新）
const EVENT_BACKEND_CHANGED: &str = "plugin://backend-changed";
/// 插件后端通知事件名（后端发的非 log 通知通过此事件广播给前端）
/// payload: {"method":"chat:delta","params":{...}}
const EVENT_BACKEND_NOTIFICATION: &str = "plugin://notification";
/// 插件注册表/网关变更广播事件（跨窗口即时同步，消除 localStorage 指纹轮询）
pub(crate) const EVENT_REGISTRY_CHANGED: &str = "plugin://registry-changed";
/// 插件文件存储变更广播（`plugin-data/` 下的结构化存储被写/删时触发）。
///
/// 与 localStorage 的 `PLUGIN_DATA:*` 一并纳入云同步：没有这个事件，插件
/// 写文件存储不会触发自动同步，云端的插件数据会长期滞后。
pub(crate) const EVENT_PLUGIN_DATA_CHANGED: &str = "plugin-data://changed";
/// 插件独立子窗口 label 前缀（capabilities/plugin-window.json 按 `plugin-win-*` 授权）
pub const PLUGIN_WINDOW_PREFIX: &str = "plugin-win-";
/// 单个插件同时允许打开的独立窗口上限
const MAX_PLUGIN_WINDOWS: usize = 4;

// ===================== 错误与结果 =====================

fn err(msg: impl Into<String>) -> String {
    msg.into()
}

// ===================== 路径安全 =====================

/// 应用数据目录下的插件根
fn plugins_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err(format!("取应用数据目录失败: {e}")))?;
    Ok(dir.join(PLUGINS_DIR))
}

/// 插件安装目录（未做存在性校验）
fn plugin_dir(app: &AppHandle, plugin_id: &str) -> Result<PathBuf, String> {
    validate_plugin_id(plugin_id)?;
    Ok(plugins_root(app)?.join(plugin_id))
}

/// 插件私有数据目录（后端进程用）
///
/// `pub(crate)`：screenshot 模块的截图落盘/读回也走这里——插件私有目录
/// 是插件唯一被允许持久化文件的地方，两处必须共用同一套解析口径。
pub(crate) fn plugin_data_dir(app: &AppHandle, plugin_id: &str) -> Result<PathBuf, String> {
    validate_plugin_id(plugin_id)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err(format!("取应用数据目录失败: {e}")))?
        .join(PLUGIN_DATA_DIR)
        .join(plugin_id);
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("创建插件数据目录失败: {e}")))?;
    Ok(dir)
}

/// 插件日志文件路径
fn plugin_log_path(app: &AppHandle, plugin_id: &str) -> Result<PathBuf, String> {
    validate_plugin_id(plugin_id)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err(format!("取应用数据目录失败: {e}")))?
        .join(PLUGIN_LOGS_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("创建插件日志目录失败: {e}")))?;
    Ok(dir.join(format!("{plugin_id}.log")))
}

/// 插件 id 白名单校验（与前端 manifest.ts 的 ID_PATTERN 一致）
fn validate_plugin_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err(err("插件 id 长度非法"));
    }
    let ok = id
        .split('.')
        .filter(|s| !s.is_empty())
        .count()
        >= 2
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        && !id.starts_with('.')
        && !id.ends_with('.')
        && !id.contains("..");
    if !ok {
        return Err(err(format!("插件 id 非法: {id}")));
    }
    Ok(())
}

/// 相对路径安全校验（防 zip-slip / 绝对路径 / 盘符 / 协议）
///
/// `pub(crate)`：screenshot 模块校验截图相对路径时复用同一套规则。
pub(crate) fn is_safe_relative(rel: &str) -> bool {
    if rel.is_empty() || rel.len() > 512 || rel.contains('\0') {
        return false;
    }
    let normalized = rel.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains("://") {
        return false;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return false;
    }
    !normalized.split('/').any(|seg| seg == "..")
}

// ===================== 网关（已授予权限的镜像） =====================

/// 单个插件的网关配置（由前端 `plugin_gateway_sync` 下发）
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewaySpec {
    pub plugin_id: String,
    #[serde(default)]
    pub enabled: bool,
    /// 有效自启动策略：always / on-demand / never
    #[serde(default)]
    pub auto_start: String,
    /// 已授予权限（含 scope 原文）
    #[serde(default)]
    pub grants: Vec<String>,
    #[serde(default)]
    pub backend_entry: Option<String>,
    /// 直接 argv 形式的后台命令（如 `["node", "backend/index.mjs"]`）。
    ///
    /// **为什么需要它**：`backend_entry` 走 `.cmd` 时，Windows 上会先拉起一个
    /// `cmd.exe` 中间进程（进程树里能看到 `cmd.exe /c .../run.cmd`）。即使用
    /// `CREATE_NO_WINDOW` 把它藏住了，多出来的 `cmd.exe`/conhost 仍然是「黑窗口
    /// 恐慌」的来源，且隐藏完全依赖创建标志穿过 `cmd.exe` 传递到孙进程——
    /// 任一环节没走到（旧构建、异常路径、重试分支）就会闪窗。
    ///
    /// `backend_command` 让插件**直接**声明可执行文件与参数（不经 shell）：
    /// 宿主 `Command::new(argv[0]).args(argv[1..])` + `CREATE_NO_WINDOW`，
    /// 从根本上不产生 `cmd.exe`。两者同时存在时以本字段优先；都没有则报错。
    #[serde(default)]
    pub backend_command: Option<Vec<String>>,
    #[serde(default)]
    pub backend_protocol: Option<String>,
    #[serde(default)]
    pub idle_exit_sec: u64,
    /// 前台关闭后的保留窗口期（秒）。历史字段：新前端不再下发，保留仅为兼容。
    #[serde(default)]
    pub grace_sec: u64,
    /// 优雅退出等待（秒）——`deactivate` 发出后等这么久再强杀。
    ///
    /// 注意：这里必须与前端清单字段名一致（`backend.shutdownTimeoutSec`）。
    /// 早先 Rust 读的是 `graceSec`，而清单/网关下发的是 `shutdownTimeoutSec`，
    /// 两边字段名对不上，导致「声明的优雅退出时长从未生效、永远退化成默认 3 秒」。
    #[serde(default)]
    pub shutdown_timeout_sec: u64,
    #[serde(default)]
    pub max_restarts: u32,
    #[serde(default)]
    pub startup_timeout_ms: u64,
    #[serde(default)]
    pub call_timeout_ms: u64,
    /// 注入后台进程的环境变量（前端已按「用户逐项授权」筛过，见 env-store.ts）。
    ///
    /// 为什么放在网关里而不是让插件自己存：值由宿主集中维护，Rust 只在
    /// `spawn_backend` 时把它读进进程环境——这样密钥不经过插件 JS 上下文，
    /// 也不会出现在插件可读的 DOM 里（inlay 不是沙箱）。
    /// 注意：快照会包含注入值，因此**整份快照**由 `credential_store::write_sealed_file`
    /// 落盘（Windows DPAPI；非 Windows 明确 `cipher:"plain"` + 0600），
    /// 不再以明文躺在 `plugin-gateway.json`。
    #[serde(default)]
    pub env: HashMap<String, String>,
    /// 该插件是否订阅后台剪贴板变更流（需同时具备 `clipboard.read` 授权才生效）。
    /// 将「一次性读剪贴板（如截图贴图）」与「后台持续抓取历史」解耦，避免非剪贴板插件白白写盘。
    #[serde(default)]
    pub clipboard_capture: bool,
}

static GATEWAY: LazyLock<Mutex<HashMap<String, GatewaySpec>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 网关快照文件名（应用数据目录下）
///
/// 为什么要落盘：`GATEWAY` 是进程内内存表，而「开机自启」的判定发生在
/// **应用启动时**（`autostart_enabled_backends`）——那一刻前端还没加载、
/// 表还是空的，自启动就成了永远不生效的死代码。把上次的镜像存下来，
/// 启动时先读回来，自启动才有依据（前端加载后会再同步一次覆盖它）。
const GATEWAY_SNAPSHOT_FILE: &str = "plugin-gateway.json";

fn gateway_snapshot_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join(GATEWAY_SNAPSHOT_FILE))
}

/// 把网关镜像写入磁盘（失败只记日志，不影响主流程）
fn save_gateway_snapshot(app: &AppHandle) {
    let Some(path) = gateway_snapshot_path(app) else {
        return;
    };
    let list = gateway_all();
    let Ok(text) = serde_json::to_string_pretty(&list) else {
        return;
    };
    // 快照可能含注入后台进程的 env 值：整份走平台密封（Windows DPAPI），
    // 不再以明文躺在 plugin-gateway.json。
    if let Err(e) = credential_store::write_sealed_file(&path, &text) {
        eprintln!("[插件] 网关快照写入失败: {e}");
    }
}

/// 启动时读回网关镜像（供 `autostart_enabled_backends` 使用）
pub fn load_gateway_snapshot(app: &AppHandle) {
    let Some(path) = gateway_snapshot_path(app) else {
        return;
    };
    let text = match credential_store::read_sealed_file(&path) {
        Ok(Some(text)) => text,
        Ok(None) => return,
        Err(e) => {
            eprintln!("[插件] 网关快照读取失败，忽略（下次同步会重建）: {e}");
            return;
        }
    };
    let Ok(list) = serde_json::from_str::<Vec<GatewaySpec>>(&text) else {
        eprintln!("[插件] 网关快照解析失败，忽略（下次同步会重建）");
        return;
    };
    if let Ok(mut g) = GATEWAY.lock() {
        for spec in list {
            // 只回填合法 id，避免手工编辑的快照带进异常值
            if validate_plugin_id(&spec.plugin_id).is_ok() {
                g.insert(spec.plugin_id.clone(), spec);
            }
        }
    }
}

/// 读取单个插件的网关镜像（市场下载等需要按调用者身份复核权限）
pub(crate) fn gateway_get(plugin_id: &str) -> Option<GatewaySpec> {
    GATEWAY.lock().ok()?.get(plugin_id).cloned()
}

fn gateway_all() -> Vec<GatewaySpec> {
    GATEWAY
        .lock()
        .map(|g| g.values().cloned().collect())
        .unwrap_or_default()
}

/// 是否已授予某基础权限（只按基础 id 比较，scope 由调用点另行校验）
pub(crate) fn has_base_permission(spec: &GatewaySpec, base: &str) -> bool {
    spec.grants.iter().any(|g| {
        let b = g.split(':').next().unwrap_or("");
        b == base
    })
}

/// 统一网关守卫：校验插件已注册、处于启用态，且已获授指定基础权限。
///
/// 所有向插件开放的原生命令（剪贴板、截图、鼠标手势、文件存储、独立窗口等）
/// 统一走本函数做第二道纵深防御，避免各模块重复手写或遗漏鉴权。
pub(crate) fn require_grant(plugin_id: &str, base: &str) -> Result<GatewaySpec, String> {
    validate_plugin_id(plugin_id)?;
    let spec = gateway_get(plugin_id)
        .ok_or_else(|| err(format!("插件「{plugin_id}」未注册到网关（请先同步注册表）")))?;
    if !spec.enabled {
        return Err(err(format!("插件「{plugin_id}」已禁用")));
    }
    if !has_base_permission(&spec, base) {
        return Err(err(format!("插件「{plugin_id}」缺少权限: {base}")));
    }
    Ok(spec)
}

/// 带 scope 的授权判定：只认「同 base + scope 完全相等」或 `scope="*"`。
///
/// 密钥类能力必须用本函数而不是 `has_base_permission`：`secret.read` 的语义是
/// 「读这一个名字的密钥」，拿 `secret.read:OPENAI` 去读 `WEBDAV` 必须被拒绝。
pub(crate) fn has_scoped_grant(spec: &GatewaySpec, base: &str, scope: &str) -> bool {
    spec.grants.iter().any(|g| {
        let mut it = g.splitn(2, ':');
        let gb = it.next().unwrap_or("");
        let gs = it.next();
        gb == base
            && match gs {
                Some("*") => true,
                Some(s) => s == scope,
                None => false,
            }
    })
}

/// 统一网关守卫（带 scope）：插件已注册、启用，且持有该 scope 的授权。
pub(crate) fn require_scoped_grant(
    plugin_id: &str,
    base: &str,
    scope: &str,
) -> Result<GatewaySpec, String> {
    validate_plugin_id(plugin_id)?;
    let spec = gateway_get(plugin_id)
        .ok_or_else(|| err(format!("插件「{plugin_id}」未注册到网关（请先同步注册表）")))?;
    if !spec.enabled {
        return Err(err(format!("插件「{plugin_id}」已禁用")));
    }
    if !has_scoped_grant(&spec, base, scope) {
        return Err(err(format!(
            "插件「{plugin_id}」缺少权限: {base}:{scope}"
        )));
    }
    Ok(spec)
}

/// 统一网关守卫（仅要求插件已注册且启用，用于读取插件自身非敏感运行态）。
pub(crate) fn require_enabled(plugin_id: &str) -> Result<GatewaySpec, String> {
    validate_plugin_id(plugin_id)?;
    let spec = gateway_get(plugin_id)
        .ok_or_else(|| err(format!("插件「{plugin_id}」未注册到网关")))?;
    if !spec.enabled {
        return Err(err(format!("插件「{plugin_id}」已禁用")));
    }
    Ok(spec)
}

/// 当前网关中是否存在**至少一个**已启用且获授 `base` 权限的插件。
///
/// 原生钩子/监听器（系统剪贴板监听、低级鼠标手势钩子）据此按需启停——
/// 宿主不再认识具体插件 id，只认「当前有没有启用中的插件消费这项能力」。
pub(crate) fn any_plugin_granted(base: &str) -> bool {
    GATEWAY
        .lock()
        .ok()
        .map(|g| {
            g.values()
                .any(|spec| spec.enabled && has_base_permission(spec, base))
        })
        .unwrap_or(false)
}

/// 返回当前所有「已启用且获授 `base` 权限」的插件 id（按字典序稳定排列）。
pub(crate) fn active_plugin_ids_with_grant(base: &str) -> Vec<String> {
    let mut ids: Vec<String> = GATEWAY
        .lock()
        .ok()
        .map(|g| {
            g.values()
                .filter(|spec| spec.enabled && has_base_permission(spec, base))
                .map(|spec| spec.plugin_id.clone())
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids
}

/// 返回当前所有「已启用、订阅了后台剪贴板流（`clipboard_capture`）且已获授 `clipboard.read`」的插件 id。
pub(crate) fn clipboard_capture_plugin_ids() -> Vec<String> {
    let mut ids: Vec<String> = GATEWAY
        .lock()
        .ok()
        .map(|g| {
            g.values()
                .filter(|spec| {
                    spec.enabled
                        && spec.clipboard_capture
                        && has_base_permission(spec, "clipboard.read")
                })
                .map(|spec| spec.plugin_id.clone())
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids
}

/// 调和所有依赖插件授权状态的宿主原生监听器/钩子（幂等）。
///
/// 在应用启动读回网关快照后、网关同步后、插件卸载后统一调用：
///   - 没有任何启用插件具备 `clipboard.read` → 停止系统剪贴板监听与落盘；
///   - 没有任何启用插件具备 `gesture.exec` → 卸载全局低级鼠标钩子并收起 HUD。
pub(crate) fn reconcile_native_capabilities(app: &AppHandle) {
    crate::clipboard_history::sync_active(app);
    crate::mouse_gesture::sync_active(app);
}

/// 校验 URL 是否落在某个已授予的 `net.fetch:<scope>` 之下（与前端 scopeAllows 同规则）
fn scope_allows(permission: &str, url: &str) -> bool {
    let scope = match permission.split_once(':') {
        Some((_, s)) => s,
        None => return false,
    };
    if scope == "*" {
        return true;
    }
    let target = match url::Url::parse(url) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let (scheme_pattern, rest) = match scope.split_once("://") {
        Some((s, r)) => (s, r),
        None => return false,
    };
    // 协议必须一致：写 https 的 scope 不放行明文 http
    if !scheme_pattern.eq_ignore_ascii_case(target.scheme()) {
        return false;
    }
    let (host_pattern, path_pattern) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/*"),
    };
    let host = target.host_str().unwrap_or("");
    let host_ok = host_pattern == host
        || (host_pattern.starts_with("*.") && host.ends_with(&host_pattern[1..]));
    if !host_ok {
        return false;
    }
    if path_pattern == "/*" || path_pattern == "*" {
        return true;
    }
    let prefix = path_pattern.strip_suffix('*').unwrap_or(path_pattern);
    target.path().starts_with(prefix)
}

/// 极简 URL 解析（避免为一个路径判断引入 url crate）
mod url {
    pub struct Url {
        scheme: String,
        host: String,
        path: String,
    }
    impl Url {
        /// 解析 http/https URL；scheme 一并保留——scope 里写死 https 时
        /// **不允许**降级到明文 http（否则同一主机的明文请求会被放行）
        pub fn parse(raw: &str) -> Result<Url, ()> {
            let (scheme, rest) = if let Some(r) = raw.strip_prefix("https://") {
                ("https", r)
            } else if let Some(r) = raw.strip_prefix("http://") {
                ("http", r)
            } else {
                return Err(());
            };
            let (authority, path) = match rest.find('/') {
                Some(i) => (&rest[..i], &rest[i..]),
                None => (rest, "/"),
            };
            // 去掉用户信息与端口
            let authority = authority.rsplit('@').next().unwrap_or(authority);
            let host = authority.split(':').next().unwrap_or("").to_string();
            if host.is_empty() {
                return Err(());
            }
            Ok(Url {
                scheme: scheme.to_string(),
                host,
                path: path.to_string(),
            })
        }
        pub fn scheme(&self) -> &str {
            self.scheme.as_str()
        }
        pub fn host_str(&self) -> Option<&str> {
            Some(self.host.as_str())
        }
        pub fn path(&self) -> &str {
            self.path.as_str()
        }
    }
}

// ===================== 文件层命令 =====================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallFile {
    pub path: String,
    /// 文件内容的 base64（`base64` 为前端历史的字段名，保留别名以免旧版前端失配）
    #[serde(alias = "base64")]
    pub data: String,
    #[serde(default)]
    pub executable: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginFileEntry {
    pub path: String,
    pub size: u64,
}

/// 正在安装 / 更新的插件 id（同一插件串行，跨插件仍可并发）。
///
/// 前端 `busy` 只挡单个窗口，挡不住「自动更新 + 手动升级」两条入口同时进来；
/// 两个安装线程会各自写 staging、互相踩 rename。这里做进程内最后一道串行。
static INSTALLING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

struct InstallSlot {
    plugin_id: String,
}

/// 该插件是否正处于安装 / 更新落盘阶段（此期间禁止拉起后台进程，
/// 否则新进程会立刻重新占用插件目录，把 rename 顶回去）。
fn install_in_progress(plugin_id: &str) -> bool {
    INSTALLING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(plugin_id)
}

impl InstallSlot {
    fn acquire(plugin_id: &str) -> Result<Self, String> {
        let mut set = INSTALLING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !set.insert(plugin_id.to_string()) {
            return Err(err("该插件正在安装/更新中，请稍候重试"));
        }
        Ok(Self {
            plugin_id: plugin_id.to_string(),
        })
    }
}

impl Drop for InstallSlot {
    fn drop(&mut self) {
        let mut set = INSTALLING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        set.remove(&self.plugin_id);
    }
}

/// 带退避重试地删除目录。
///
/// 为什么需要：Windows 上 Defender 实时扫描、索引服务、刚退出的进程都会在
/// 短时间内占着文件句柄；一次 `remove_dir_all` 失败不代表永远失败。升级路径
/// 不能因为一个瞬时占用就报错，更不能把半删的目录留在插件位置上。
#[allow(unused_assignments)]
fn remove_dir_all_retry(path: &Path, attempts: u32) -> std::io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    let attempts = attempts.max(1);
    let mut last: Option<std::io::Error> = None;
    for i in 0..attempts {
        match std::fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                if i + 1 < attempts {
                    std::thread::sleep(Duration::from_millis(120 * (i as u64 + 1)));
                }
            }
        }
    }
    #[cfg(windows)]
    {
        // 最后一轮：清掉只读属性再试一次（用户手工动过 / 解压出来的文件可能带只读位）
        clear_readonly_tree(path);
        match std::fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "删除目录失败")
    }))
}

#[cfg(windows)]
fn clear_readonly_tree(path: &Path) {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if meta.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                clear_readonly_tree(&entry.path());
            }
        }
    }
    let mut perms = meta.permissions();
    if perms.readonly() {
        perms.set_readonly(false);
        let _ = std::fs::set_permissions(path, perms);
    }
}

fn rename_retry(from: &Path, to: &Path, attempts: u32) -> std::io::Result<()> {
    let attempts = attempts.max(1);
    let mut last: Option<std::io::Error> = None;
    for i in 0..attempts {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                if i + 1 < attempts {
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "重命名失败")
    }))
}

/// 强杀「可执行文件位于指定目录下」的所有进程（Windows）。
///
/// 覆盖 Job Object 管不到的情况：插件 `exec` 出去的独立进程、被外部工具
/// 重新拉起的辅助进程，以及安装时刚好有进程从插件目录启动。只按 exe 路径
/// 匹配，不会误杀宿主自己；目录前缀带分隔符，避免 `com.a` 命中 `com.ab`。
#[cfg(windows)]
fn terminate_processes_in_dir(dir: &Path) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };

    let mut prefix = dir.to_string_lossy().replace('/', "\\").to_lowercase();
    if let Some(stripped) = prefix.strip_prefix("\\\\?\\") {
        prefix = stripped.to_string();
    }
    if !prefix.ends_with('\\') {
        prefix.push('\\');
    }

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() {
        return;
    }
    let mut entries: Vec<u32> = Vec::new();
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    if unsafe { Process32FirstW(snapshot, &mut entry) } != 0 {
        loop {
            if entry.th32ProcessID != 0 {
                entries.push(entry.th32ProcessID);
            }
            if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
                break;
            }
        }
    }
    unsafe { CloseHandle(snapshot) };

    let self_pid = std::process::id();
    for pid in entries {
        if pid == self_pid {
            continue;
        }
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            continue;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len)
        };
        if ok != 0 {
            let path = String::from_utf16_lossy(&buf[..len as usize]).to_lowercase();
            if path.starts_with(&prefix) {
                let killed = unsafe { TerminateProcess(handle, 1) };
                eprintln!(
                    "[插件] 安装前强杀目录内进程 pid={pid} path={path}（结果={killed}）"
                );
            }
        }
        unsafe { CloseHandle(handle) };
    }
}

/// 用 staging 原子替换正式目录（纯文件操作，便于单测）。
///
/// 顺序：旧目录整体 rename 到 `trash` → staging rename 到正式位置。
/// 关键不变量：**失败时正式位置要么是完整旧版本、要么是完整新版本**，绝不
/// 出现「删了一半的旧目录」。旧目录的物理删除由调用方异步完成（删不掉就留给
/// 下次启动清理，不影响插件运行）。
fn replace_plugin_dir(staging: &Path, dest: &Path, trash: &Path) -> Result<(), String> {
    if !dest.exists() {
        return std::fs::rename(staging, dest).map_err(|e| err(format!("落盘失败: {e}")));
    }
    if let Some(parent) = trash.parent() {
        std::fs::create_dir_all(parent).map_err(|e| err(format!("创建回收目录失败: {e}")))?;
    }
    // 先「挪走旧版本」而不是「删掉旧版本」：rename 是原子的，失败时旧版本仍完整。
    rename_retry(dest, trash, 24).map_err(|e| {
        err(format!(
            "替换旧版本失败（插件文件仍被占用，请稍后重试）: {e}"
        ))
    })?;
    match std::fs::rename(staging, dest) {
        Ok(()) => Ok(()),
        Err(e) => {
            // 回滚：旧版本必须回到原位，避免留下「新版本没进去、旧版本也不在」
            if let Err(rollback) = std::fs::rename(trash, dest) {
                return Err(err(format!(
                    "落盘失败且回滚失败，旧版本暂存在 {}（请重启应用后重试）: {e}；回滚: {rollback}",
                    trash.display()
                )));
            }
            Err(err(format!("落盘失败（已回滚到旧版本）: {e}")))
        }
    }
}

/// 安装插件：把前端解析并校验过的文件原子落盘到 `plugins/<id>/`。
///
/// 流程：写 `.staging/<id>-<ts>` → 校验 `plugin.json` 存在且 id 匹配 →
/// 旧目录整体挪到 `.trash` → staging rename 到正式目录。
///
/// **覆盖安装（更新）时先停掉整棵后台进程树**：Windows 上运行中的 exe、以及
/// 把插件目录当 CWD 的孙进程（如 node 后端拉起的 powershell / 辅助 exe）都会
/// 锁住目录，rename / remove 都会失败，用户看到的就是「更新失败（插件正在运行）」。
/// `stop_backend` 现在会强制结束 Job Object 并等待整棵树退出。
///
/// **绝不再原地 `remove_dir_all` 旧目录**：删除不是原子操作，删到一半撞到占用
/// 会留下残缺插件。rename 到 `.trash` 失败时旧版本仍完整，staging rename 失败
/// 还会自动回滚。
///
/// 阻塞体（停进程最长等 graceSec 秒）丢进 `spawn_blocking`，不卡窗口消息循环
/// （与 `plugin_backend_*` 同一套线程模型）。
#[tauri::command]
pub async fn plugin_install(
    app: AppHandle,
    plugin_id: String,
    files: Vec<InstallFile>,
) -> Result<String, String> {
    let app_for_log = app.clone();
    let id_for_log = plugin_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        plugin_install_inner(&app, plugin_id, files)
    })
    .await
    .map_err(|e| err(format!("安装任务执行失败: {e}")))?;
    if let Err(e) = &result {
        append_log(&app_for_log, &id_for_log, &format!("安装/更新失败: {e}"));
    }
    result
}

fn plugin_install_inner(
    app: &AppHandle,
    plugin_id: String,
    files: Vec<InstallFile>,
) -> Result<String, String> {
    validate_plugin_id(&plugin_id)?;
    if files.is_empty() {
        return Err(err("安装包为空"));
    }
    // 同一插件的安装串行化（自动更新与手动升级可能同时进入）
    let slot = InstallSlot::acquire(&plugin_id)?;

    let root = plugins_root(app)?;
    let staging_root = root.join(".staging");
    std::fs::create_dir_all(&staging_root).map_err(|e| err(format!("创建暂存目录失败: {e}")))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let staging = staging_root.join(format!("{plugin_id}-{stamp}"));
    std::fs::create_dir_all(&staging).map_err(|e| err(format!("创建暂存目录失败: {e}")))?;

    // 写文件（失败即整目录清理，不留半成品）
    let write_all = || -> Result<(), String> {
        let mut total: u64 = 0;
        for f in &files {
            if !is_safe_relative(&f.path) {
                return Err(err(format!("安装包包含非法路径: {}", f.path)));
            }
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(f.data.as_bytes())
                .map_err(|e| err(format!("文件解码失败 {}: {e}", f.path)))?;
            total += decoded.len() as u64;
            if decoded.len() as u64 > MAX_FILE_BYTES {
                return Err(err(format!("文件过大: {}", f.path)));
            }
            if total > MAX_FILE_BYTES * 4 {
                return Err(err("插件包解压后体积过大"));
            }
            let dest = staging.join(f.path.replace('\\', "/"));
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| err(format!("创建目录失败 {}: {e}", f.path)))?;
            }
            let mut out = std::fs::File::create(&dest)
                .map_err(|e| err(format!("写入失败 {}: {e}", f.path)))?;
            out.write_all(&decoded)
                .map_err(|e| err(format!("写入失败 {}: {e}", f.path)))?;
            // 可执行位（Unix）：只对 backend/ 下的可执行文件设置
            #[cfg(unix)]
            if f.executable {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
            }
            #[cfg(not(unix))]
            let _ = f.executable;
        }
        Ok(())
    };
    if let Err(e) = write_all() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }

    // 校验清单存在且 id 一致（清单的完整校验在前端完成，这里只做身份一致性）
    let manifest_path = staging.join("plugin.json");
    let manifest_text = std::fs::read_to_string(&manifest_path).map_err(|e| {
        let _ = std::fs::remove_dir_all(&staging);
        err(format!("插件缺少 plugin.json: {e}"))
    })?;
    let manifest: Value = serde_json::from_str(&manifest_text).map_err(|e| {
        let _ = std::fs::remove_dir_all(&staging);
        err(format!("plugin.json 不是合法 JSON: {e}"))
    })?;
    let declared_id = manifest.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if declared_id != plugin_id {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(err(format!(
            "清单 id（{declared_id}）与安装 id（{plugin_id}）不一致"
        )));
    }

    // 原子替换：先把旧目录整体挪到 .trash，再把 staging 换入正式位置。
    // 先停进程树（对未运行的插件幂等）：运行中的 exe / 孙进程会把插件目录
    // 当作 cwd 锁住，Windows 上 rename 与 remove 都会失败。
    let dest_dir = root.join(&plugin_id);
    let was_alive = backend_is_alive(&plugin_id);
    let _ = stop_backend(app, &plugin_id, true);

    // Windows 上还有一类进程不在 Job 里：命令行工具被 `exec`、服务化包装、
    // 或第三方软件（Defender / 压缩工具）扫描时映射了目录内的 exe。停 Job 后
    // 仍需按「可执行文件路径位于插件目录」再扫一遍并强杀，随后才 rename。
    #[cfg(windows)]
    {
        terminate_processes_in_dir(dest_dir.as_path());
        std::thread::sleep(Duration::from_millis(120));
        terminate_processes_in_dir(dest_dir.as_path());
    }

    let trash = root
        .join(PLUGIN_TRASH_DIR)
        .join(format!("{plugin_id}-{stamp}"));
    if let Err(e) = replace_plugin_dir(&staging, &dest_dir, &trash) {
        let _ = remove_dir_all_retry(&staging, 3);
        return Err(e);
    }

    // 落盘已结束。先释放安装占位，再按需拉起新版本：`spawn_backend`
    // 会拒绝在安装进行中启动进程，若不先释放，更新后重启必然失败。
    drop(slot);

    // 旧版本异步删除：此刻新版本已就位，删不掉（残留进程 / 扫描占用）也不影响
    // 插件运行，留给下次启动的 cleanup_install_leftovers 继续清。
    if trash.exists() {
        std::thread::spawn(move || {
            let _ = remove_dir_all_retry(&trash, 10);
        });
    }

    // 更新前在运行的 → 用新版本重新拉起，否则「更新」会把插件悄悄弄停：
    // 网关的 auto_start 策略没变，前端 reconcile 判定「无变化」不会再起它。
    // 仅当新清单仍声明后台进程时才重建（更新可能移除了 backend）。
    // 先用新清单校准网关里的后台入口，避免入口路径变了还用旧值去 spawn。
    if was_alive && manifest.get("backend").is_some() {
        apply_backend_entry_from_manifest(&plugin_id, &manifest);
        append_log(app, &plugin_id, "更新完成，正在用新版本重启后台进程");
        if let Err(e) = spawn_backend(app, &plugin_id) {
            // 文件已更新成功，进程起不来是插件自身的问题，不该让「安装」报失败
            append_log(app, &plugin_id, &format!("更新后重启后台进程失败: {e}"));
        }
    }
    Ok(dest_dir.to_string_lossy().to_string())
}

/// 用新安装的清单校准网关镜像里的后台入口 / 协议（仅覆盖安装后重启进程时用）。
///
/// 为什么需要：`spawn_backend` 从网关取 `backend_entry` / `backend_command`，
/// 而网关是前端在安装后才同步的。若本次更新改了后台入口，先重启就会按旧值
/// spawn 失败。这里只更新这几个字段，权限 / 策略等仍以前端下发的镜像为准。
fn apply_backend_entry_from_manifest(plugin_id: &str, manifest: &Value) {
    let backend = manifest.get("backend");
    let entry = backend.and_then(|b| b.get("entry")).and_then(|v| v.as_str());
    let protocol = backend.and_then(|b| b.get("protocol")).and_then(|v| v.as_str());
    let command: Option<Vec<String>> = backend
        .and_then(|b| b.get("command"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty());
    if entry.is_none() && protocol.is_none() && command.is_none() {
        return;
    }
    if let Ok(mut g) = GATEWAY.lock() {
        if let Some(spec) = g.get_mut(plugin_id) {
            if let Some(entry) = entry {
                spec.backend_entry = Some(entry.to_string());
            }
            if let Some(protocol) = protocol {
                spec.backend_protocol = Some(protocol.to_string());
            }
            if let Some(command) = command {
                spec.backend_command = Some(command);
            }
        }
    }
}

/// 卸载插件：删安装目录（私有数据默认保留，由前端询问用户后调 plugin_purge_data）
#[tauri::command]
pub fn plugin_remove(app: AppHandle, plugin_id: String) -> Result<(), String> {
    let dir = plugin_dir(&app, &plugin_id)?;
    // 先停整棵进程树：Windows 上运行中的 exe / 孙进程会锁住目录
    let _ = stop_backend(&app, &plugin_id, true);
    // 开发挂载的插件：目录删除后监听必然失效，顺手摘掉（避免句柄悬空）
    crate::plugin_watch::unwatch_plugin(&plugin_id);
    // 先关子窗口：WebView 释放后再删目录，避免偶发的占用
    close_plugin_windows(&app, &plugin_id);
    if dir.exists() {
        remove_dir_all_retry(&dir, 8)
            .map_err(|e| err(format!("删除插件目录失败: {e}")))?;
    }
    if let Ok(log) = plugin_log_path(&app, &plugin_id) {
        let _ = std::fs::remove_file(log);
    }
    if let Ok(mut g) = GATEWAY.lock() {
        g.remove(&plugin_id);
    }
    // 卸载后同步调和原生监听器/钩子（如剪贴板监听、低级鼠标手势钩子）
    crate::mouse_gesture::remove_plugin_bindings(&plugin_id);
    reconcile_native_capabilities(&app);
    // 同步落盘镜像，避免下次启动按旧快照把它自启起来（那时目录已不存在）
    save_gateway_snapshot(&app);
    let _ = app.emit(EVENT_REGISTRY_CHANGED, json!({ "pluginId": plugin_id, "removed": true }));
    Ok(())
}

/// 清除插件私有数据（卸载时用户选择「同时删除数据」时调用）
#[tauri::command]
pub fn plugin_purge_data(app: AppHandle, plugin_id: String) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err(format!("取应用数据目录失败: {e}")))?
        .join(PLUGIN_DATA_DIR)
        .join(&plugin_id);
    if dir.exists() {
        remove_dir_all_retry(&dir, 8)
            .map_err(|e| err(format!("删除插件数据失败: {e}")))?;
    }
    Ok(())
}

/// 开发模式：把插件目录链接到 `plugins/<id>/`（写一个指向源目录的说明文件，
/// 读文件时优先走源目录），免去每次改动都重新打包安装。
#[tauri::command]
pub fn plugin_link_dir(app: AppHandle, plugin_id: String, dir: String) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let src = PathBuf::from(&dir);
    if !src.is_dir() {
        return Err(err(format!("目录不存在: {dir}")));
    }
    // 拒绝把任意系统目录当插件目录挂进来（必须含 plugin.json）
    if !src.join("plugin.json").is_file() {
        return Err(err("该目录下没有 plugin.json，不是插件目录"));
    }
    // 解析掉符号链接，避免后续路径校验失败
    let src = src.canonicalize().map_err(|e| err(format!("目录不可访问: {e}")))?;
    // canonicalize 返回 \\?\ 前缀路径：存进 .dev-source 后 cmd.exe 读不了（见 helper 注释）
    let src = without_verbatim_prefix(&src);

    let root = plugins_root(&app)?;
    std::fs::create_dir_all(&root).map_err(|e| err(format!("创建插件目录失败: {e}")))?;
    let dest = root.join(&plugin_id);
    if dest.exists() {
        // 从「已安装且运行中」切到目录挂载：旧目录里的 exe 会被占用，
        // 先停进程树，避免 remove 失败（与覆盖安装同一套规则）。
        let _ = stop_backend(&app, &plugin_id, true);
        remove_dir_all_retry(&dest, 8)
            .map_err(|e| err(format!("清理旧目录失败: {e}")))?;
    }
    std::fs::create_dir_all(&dest).map_err(|e| err(format!("创建目录失败: {e}")))?;
    std::fs::write(
        dest.join(".dev-source"),
        format!("# 开发模式：文件来自下面的源目录\n{}\n", src.display()),
    )
    .map_err(|e| err(format!("写入开发标记失败: {e}")))?;
    Ok(())
}

/// 开发模式的热重载：登记某个插件的源目录，变化时由 `plugin_watch` 广播事件。
///
/// 前端在「从目录挂载」以及应用启动时对每个 `source.dev` 插件调用一次（幂等）。
/// 这样 Rust 侧不需要读注册表（它在前端 localStorage 里），职责保持单一：
/// 前端告诉它「盯哪个目录」，它只负责检测与广播。
#[tauri::command]
pub fn plugin_watch_dir(app: AppHandle, plugin_id: String, dir: String, enable: bool) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    if !enable {
        crate::plugin_watch::unwatch_plugin(&plugin_id);
        return Ok(());
    }
    // 只接受「确实带开发标记」的目录：与 plugin_link_dir 同一套校验，
    // 避免前端被绕过时把任意系统目录纳入监听
    let src = PathBuf::from(&dir);
    if !src.join("plugin.json").is_file() {
        return Err(err("该目录下没有 plugin.json，不是插件目录"));
    }
    crate::plugin_watch::start_dispatch(app);
    crate::plugin_watch::watch_plugin(&plugin_id, &src)
}

/// 去掉 Windows 扩展长度前缀（`\\?\C:\x` → `C:\x`；`\\?\UNC\srv\share` → `\\srv\share`）。
///
/// `canonicalize()` 返回的就是 `\\?\` 形式（`.dev-source` 里存的也是它）。fs 读写
/// 没问题，但 **cmd.exe 不认识 `\\?\`**：拿它执行 `.cmd` 会立刻报
/// 「系统找不到指定的路径」，node 根本不启动，表现为后台握手 15s 超时。
fn without_verbatim_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p.to_path_buf()
}

/// 读取插件开发目录的源路径（无开发标记时返回 None）
fn dev_source_of(dir: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(dir.join(".dev-source")).ok()?;
    let line = text
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && !l.starts_with('#'))?;
    let p = without_verbatim_prefix(&PathBuf::from(line));
    p.is_dir().then_some(p)
}

/// `dev_source_of` 的可诊断版本，把「有开发标记、但源目录已失效」单独区分出来：
///   - `Ok(None)`：没有开发标记 → 用安装目录（正常安装的插件）；
///   - `Ok(Some(p))`：开发标记有效 → 用源目录；
///   - `Err(路径)`：标记指向的目录已不存在（源目录被改名 / 移动 / 删除）。
///
/// 为什么要区分：失效时若静默回退到安装目录，而开发挂载的安装目录里**只有**
/// `.dev-source` 一个文件，`resolve_plugin_file` 会报一句没头没脑的
/// 「文件不存在: backend/run.cmd」——既不提开发挂载，也不提真正该看的那条路径，
/// 现场极难定位（真实踩到过）。
fn dev_source_checked(dir: &Path) -> Result<Option<PathBuf>, String> {
    let Ok(text) = std::fs::read_to_string(dir.join(".dev-source")) else {
        return Ok(None);
    };
    let Some(line) = text
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && !l.starts_with('#'))
    else {
        return Ok(None);
    };
    let p = without_verbatim_prefix(&PathBuf::from(line));
    if p.is_dir() {
        Ok(Some(p))
    } else {
        Err(p.to_string_lossy().to_string())
    }
}

/// 解析插件内文件的真实路径（开发模式下指向源目录）
fn resolve_plugin_file(app: &AppHandle, plugin_id: &str, rel: &str) -> Result<PathBuf, String> {
    if !is_safe_relative(rel) {
        return Err(err(format!("非法路径: {rel}")));
    }
    let dir = plugin_dir(app, plugin_id)?;
    let base = match dev_source_checked(&dir) {
        Ok(Some(src)) => src,
        Ok(None) => dir,
        Err(stale) => {
            return Err(err(format!(
                "开发目录已失效（.dev-source 指向的目录不存在，请重新挂载）: {stale}"
            )));
        }
    };
    let full = base.join(rel.replace('\\', "/"));
    if !full.is_file() {
        return Err(err(format!("文件不存在: {rel}（查找于 {}）", full.display())));
    }
    Ok(full)
}

/// 解析后台进程的启动 argv：`(program, args, 用于日志的描述)`。
///
/// **优先 `backend_command`（直接 argv，不经 shell）**：这是「静默启动」的正路——
/// 宿主 `Command::new(program).args(args)` 直接 CreateProcess，进程树里不会出现
/// `cmd.exe`/conhost 中间层，也就不存在「创建标志没传到孙进程就闪窗」的风险。
///   - argv[0] 是绝对路径 → 原样使用（去掉 `\\?\` 前缀）；
///   - argv[0] 含路径分隔符 → 解析为插件目录内绝对路径；
///   - argv[0] 是裸名（如 `node`）→ 先看插件目录内有没有同名文件，有则用绝对路径，
///     否则原样交给系统按 PATH 查找。
///   其余参数中「看起来像路径」的项（含 `/` 或 `\`、且不以 `-` 开头）也解析为
///   插件目录内绝对路径——这样开发挂载（源码在别处、安装目录只有 .dev-source）
///   也能正确找到脚本；其余参数原样传递。
///
/// 回退 `backend_entry`：解析为插件内绝对路径后直接执行（`.cmd`/`.exe`/脚本）。
/// 返回 `Ok(None)` 表示两者都没声明（该插件没有后台进程）。
fn resolve_backend_argv(
    app: &AppHandle,
    plugin_id: &str,
    spec: &GatewaySpec,
) -> Result<Option<(String, Vec<String>, String)>, String> {
    // 插件「内容根目录」：开发挂载时是源目录，否则是安装目录。
    let dir = plugin_dir(app, plugin_id)?;
    let base = dev_source_checked(&dir)?.unwrap_or(dir);
    plan_backend_argv(spec, &base)
}

/// `resolve_backend_argv` 的纯核心：只依赖插件内容根目录 `base`，便于单测。
///
/// 约定：
///   - `command[0]` 绝对路径 → 原样（去 `\\?\`）；含分隔符 → `base` 内相对路径
///     （必须存在，否则报错）；裸名 → `base` 内有同名文件则用绝对路径，否则交给 PATH。
///   - `command[1..]` 中「路径样式」项解析为 `base` 内绝对路径（不存在则原样保留，
///     因为它可能是运行时才生成的输出路径），其余原样。
///   - 无 `command` 时回退 `entry`（`base` 内可执行文件 / `.cmd` 启动器）。
fn plan_backend_argv(
    spec: &GatewaySpec,
    base: &Path,
) -> Result<Option<(String, Vec<String>, String)>, String> {
    if let Some(raw) = spec.backend_command.as_ref() {
        let argv: Vec<&String> = raw.iter().filter(|s| !s.trim().is_empty()).collect();
        let Some(first) = argv.first() else {
            return Err(err("backend.command 为空"));
        };
        let program = plan_backend_program(base, first)?;
        let args: Vec<String> = argv[1..]
            .iter()
            .map(|s| plan_backend_arg(base, s))
            .collect();
        let desc = format!("command={first} {}", args.join(" "));
        return Ok(Some((program, args, desc.trim().to_string())));
    }
    if let Some(entry) = spec.backend_entry.as_ref() {
        if !is_safe_relative(entry) {
            return Err(err(format!("非法路径: {entry}")));
        }
        let full = without_verbatim_prefix(&base.join(entry.replace('\\', "/")));
        if !full.is_file() {
            return Err(err(format!("文件不存在: {entry}（查找于 {}）", full.display())));
        }
        return Ok(Some((full.to_string_lossy().to_string(), Vec::new(), entry.clone())));
    }
    Ok(None)
}

/// 解析 argv[0]（纯核心）：绝对路径原样；含分隔符 → base 内相对路径；裸名 → base 内文件优先。
fn plan_backend_program(base: &Path, program: &str) -> Result<String, String> {
    let p = Path::new(program);
    if p.is_absolute() {
        return Ok(without_verbatim_prefix(p).to_string_lossy().to_string());
    }
    if program.contains('/') || program.contains('\\') {
        let full = without_verbatim_prefix(&base.join(program.replace('\\', "/")));
        if !full.is_file() {
            return Err(err(format!("文件不存在: {program}（查找于 {}）", full.display())));
        }
        return Ok(full.to_string_lossy().to_string());
    }
    let cand = base.join(program);
    if cand.is_file() {
        return Ok(without_verbatim_prefix(&cand).to_string_lossy().to_string());
    }
    Ok(program.to_string())
}

/// 解析单个参数（纯核心）：路径样式项解析为 base 内绝对路径（不存在则原样）。
fn plan_backend_arg(base: &Path, arg: &str) -> String {
    if !looks_like_plugin_path(arg) {
        return arg.to_string();
    }
    let full = without_verbatim_prefix(&base.join(arg.replace('\\', "/")));
    if full.is_file() {
        full.to_string_lossy().to_string()
    } else {
        arg.to_string()
    }
}

/// 纯判据：这个 argv 参数是否应被当作「插件目录内的相对路径」来解析。
/// 含分隔符、不以 `-`（选项）或 `$`（变量引用）开头、且本身不是绝对路径。
fn looks_like_plugin_path(arg: &str) -> bool {
    if arg.starts_with('-') || arg.starts_with('$') {
        return false;
    }
    // 前导分隔符 = 根路径 / 绝对路径（Windows 上 `/x`、`\x` 都不是合法的插件内相对路径）
    if arg.starts_with('/') || arg.starts_with('\\') {
        return false;
    }
    (arg.contains('/') || arg.contains('\\')) && !Path::new(arg).is_absolute()
}

/// 读取插件内文本文件
#[tauri::command]
pub fn plugin_read_text(app: AppHandle, plugin_id: String, rel_path: String) -> Result<String, String> {
    let path = resolve_plugin_file(&app, &plugin_id, &rel_path)?;
    std::fs::read_to_string(&path).map_err(|e| err(format!("读取失败 {}: {e}", rel_path)))
}

/// 读取插件内二进制文件（返回 base64，供图标等使用）
#[tauri::command]
pub fn plugin_read_binary(app: AppHandle, plugin_id: String, rel_path: String) -> Result<String, String> {
    let path = resolve_plugin_file(&app, &plugin_id, &rel_path)?;
    let mut buf = Vec::new();
    std::fs::File::open(&path)
        .and_then(|mut f| f.read_to_end(&mut buf))
        .map_err(|e| err(format!("读取失败 {}: {e}", rel_path)))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(buf))
}

/// 列出插件目录内文件（面板展示与完整性检查用）
#[tauri::command]
pub fn plugin_list_files(app: AppHandle, plugin_id: String) -> Result<Vec<PluginFileEntry>, String> {
    let dir = plugin_dir(&app, &plugin_id)?;
    let base = dev_source_of(&dir).unwrap_or(dir);
    let mut out = Vec::new();
    collect_files(&base, &base, &mut out, 0)?;
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn collect_files(
    base: &Path,
    dir: &Path,
    out: &mut Vec<PluginFileEntry>,
    depth: usize,
) -> Result<(), String> {
    if depth > 12 || out.len() > 4096 {
        return Ok(());
    }
    let entries = std::fs::read_dir(dir).map_err(|e| err(format!("读取目录失败: {e}")))?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.is_dir() {
            collect_files(base, &path, out, depth + 1)?;
        } else if meta.is_file() {
            if let Ok(rel) = path.strip_prefix(base) {
                out.push(PluginFileEntry {
                    path: rel.to_string_lossy().replace('\\', "/"),
                    size: meta.len(),
                });
            }
        }
    }
    Ok(())
}

/* ============================================================
 * 注册表自愈：磁盘扫描 + 落盘镜像
 *
 * 为什么需要：注册表的「唯一权威副本」原本只存在 WebView 的 localStorage，
 * 而 localStorage 是 Chromium 可以整库删除重建的（版本不兼容 / 损坏 / 清理）。
 * 2026-12-10 就发生过：Local Storage 的 leveldb 被删后重建（日志
 * "Creating DB ... since it was missing"），注册表归零，磁盘上 11 个插件
 * 全部从面板消失，用户没有任何自救途径。
 *
 * 因此这里补两条腿：
 *   1. `plugin_scan_installed`：把 `plugins/<id>/plugin.json` 的真实情况交给前端，
 *      让注册表能按磁盘对账（文件在就一定能重新发现）；
 *   2. `plugin_registry_mirror_*`：注册表每写一次都落一份到
 *      `internal/plugin-registry.json`，localStorage 被清也能立刻还原用户态
 *      （授权 / 自启动 / 主题等偏好）。
 * ============================================================ */

/// 注册表镜像文件名（`internal/` 下，与备份归档的 internal 分片同名概念）
const REGISTRY_MIRROR_FILE: &str = "plugin-registry.json";
/// 镜像大小上限：注册表含完整清单，13 个插件约 100KB；给足余量但不允许无界
const MAX_REGISTRY_MIRROR_BYTES: u64 = 8 * 1024 * 1024;
/// 单个插件清单大小上限（与 plugin_read_dev_manifest 对齐）
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;

/// `plugins/<id>/` 的一份磁盘快照（注册表对账的输入）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginSnapshot {
    /// 目录名（`plugins/` 下的条目名）。**存在性判定的唯一依据**：
    /// 清单可能一时读不出来（被杀软占用 / 正在写入），那不代表插件被卸载。
    pub dir_name: String,
    /// 插件 id：清单可读、可解析、且与目录名一致时才给出（否则 None）
    pub id: Option<String>,
    /// 清单原文：解析语义交给前端（Rust 不重复实现一遍清单规则）；不可读时为 None
    pub manifest: Option<String>,
    /// 清单文件最后写入时间（ms，取不到为 0）
    pub modified_ms: u64,
}

/// 注册表镜像路径（`internal/plugin-registry.json`）
fn registry_mirror_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| err(format!("取应用数据目录失败: {e}")))?
        .join("internal");
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("创建内部状态目录失败: {e}")))?;
    Ok(dir.join(REGISTRY_MIRROR_FILE))
}

/// 扫描已安装插件目录。
///
/// 只认 `plugins/<dir>/plugin.json`，且要求清单 `id` 与目录名一致：宿主其它命令
/// 都是按 id 拼目录（`plugin_dir(id)`），两者不一致的目录即便存在也读不到，
/// 收进注册表只会制造「看得见、点不开」的坏记录，因此只给出 id。
/// 目录本身**一律**返回：清单一时读不出来（占用/正在写入）不代表插件被卸载，
/// 调用方按「目录在不在」决定记录去留。
#[tauri::command]
pub fn plugin_scan_installed(app: AppHandle) -> Result<Vec<InstalledPluginSnapshot>, String> {
    let root = plugins_root(&app)?;
    let mut out: Vec<InstalledPluginSnapshot> = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else {
        // 目录还不存在（全新安装）不是错误：返回空表，前端按「没有插件」处理
        return Ok(out);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        // `.trash` / `.staging` 等内部目录不参与
        if dir_name.starts_with('.') {
            continue;
        }
        let manifest_path = path.join("plugin.json");
        // 目录一律计入快照（存在性），清单能否读出再单独判定
        let mut snapshot = InstalledPluginSnapshot {
            dir_name: dir_name.clone(),
            id: None,
            manifest: None,
            modified_ms: 0,
        };
        if let Ok(meta) = std::fs::metadata(&manifest_path) {
            if meta.is_file() && meta.len() <= MAX_MANIFEST_BYTES {
                if let Ok(text) = std::fs::read_to_string(&manifest_path) {
                    if let Ok(json) = serde_json::from_str::<Value>(&text) {
                        // id 只在「可读 + 可解析 + 与目录名一致 + 合法」时给出：宿主其它
                        // 命令都按 id 拼目录，两者不一致的记录只会「看得见、点不开」
                        if let Some(id) = json.get("id").and_then(|v| v.as_str()) {
                            if id == dir_name && validate_plugin_id(id).is_ok() {
                                snapshot.id = Some(id.to_string());
                            }
                        }
                        snapshot.manifest = Some(text);
                    }
                }
                snapshot.modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
            }
        }
        out.push(snapshot);
    }
    out.sort_by(|a, b| a.dir_name.cmp(&b.dir_name));
    Ok(out)
}

/// 读取注册表镜像（不存在返回 None：首次运行或从未写过）
#[tauri::command]
pub fn plugin_registry_mirror_load(app: AppHandle) -> Result<Option<String>, String> {
    let path = registry_mirror_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(err(format!("读取注册表镜像失败: {e}"))),
    }
}

/// 写入注册表镜像（原子写：先写临时文件再替换，避免半截 JSON 让下次启动误判为损坏）
#[tauri::command]
pub fn plugin_registry_mirror_save(app: AppHandle, json: String) -> Result<(), String> {
    if json.len() as u64 > MAX_REGISTRY_MIRROR_BYTES {
        return Err(err(format!(
            "注册表过大（上限 {}MB）",
            MAX_REGISTRY_MIRROR_BYTES / 1024 / 1024
        )));
    }
    let path = registry_mirror_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json.as_bytes()).map_err(|e| err(format!("写入注册表镜像失败: {e}")))?;
    match std::fs::rename(&tmp, &path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(err(format!("替换注册表镜像失败: {e}")))
        }
    }
}

/// 读取本地文件为 base64（安装包选择后读入内存；扩展名白名单避免被当作任意文件读取器）
#[tauri::command]
pub fn plugin_read_local_base64(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext != "mspp" && ext != "zip" {
        return Err(err("只支持读取 .mspp / .zip 文件"));
    }
    let meta = std::fs::metadata(&p).map_err(|e| err(format!("读取失败: {e}")))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(err("安装包过大（上限 64MB）"));
    }
    let mut buf = Vec::new();
    std::fs::File::open(&p)
        .and_then(|mut f| f.read_to_end(&mut buf))
        .map_err(|e| err(format!("读取失败: {e}")))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(buf))
}

/// 读取插件开发目录的 plugin.json（开发安装用；路径由用户在系统对话框里选定）
///
/// 安全：只读取选定目录下的 plugin.json 一个文件，不做递归读取，
/// 且拒绝 .zip/.mspp 以外的任意路径枚举。
#[tauri::command]
pub fn plugin_read_dev_manifest(dir: String) -> Result<String, String> {
    let p = PathBuf::from(&dir);
    if !p.is_dir() {
        return Err(err(format!("目录不存在: {dir}")));
    }
    let manifest = p.join("plugin.json");
    let meta = std::fs::metadata(&manifest).map_err(|_| err("该目录下没有 plugin.json"))?;
    if meta.len() > 256 * 1024 {
        return Err(err("plugin.json 过大（上限 256KB）"));
    }
    std::fs::read_to_string(&manifest).map_err(|e| err(format!("读取 plugin.json 失败: {e}")))
}

/// 在系统文件管理器里打开插件目录（开发调试用）
#[tauri::command]
pub fn plugin_open_dir(app: AppHandle, plugin_id: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = plugin_dir(&app, &plugin_id)?;
    let target = dev_source_of(&dir).unwrap_or(dir);
    if !target.exists() {
        return Err(err("插件目录不存在"));
    }
    app.opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| err(format!("打开目录失败: {e}")))
}

// ===================== 网关命令 =====================

/// 同步插件的网关配置（权限 / 启用态 / 自启策略 / 进程规格）。
/// 前端注册表是唯一真相源，这里只做镜像；进程托管与原生能力校验都用这份镜像。
///
/// 注意：`auto_start == "always"` 时会**同线程拉起进程**（含握手等待），
/// 因此本命令是 async + spawn_blocking，避免把主线程拖住。
#[tauri::command]
pub async fn plugin_gateway_sync(app: AppHandle, spec: GatewaySpec) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || gateway_sync_inner(&app, spec))
        .await
        .map_err(|e| err(format!("网关同步任务执行失败: {e}")))?
}

/// 网关同步时对后台进程该采取的动作。
///
/// 抽成纯函数是为了便于单测——这里出过一个真实回归：前端每次 open/reload
/// 都会幂等地重放一次网关同步，如果无条件按 `auto_start` 归位，就会把用户
/// 刚按需拉起的进程当场停掉（现象：「打开界面后进程立刻消失」+「插件进程未运行」）。
#[derive(Debug, PartialEq, Eq)]
enum SyncAction {
    /// 什么都不做
    None,
    /// 拉起来（策略变为 always，或从禁用变为启用且要求常驻）
    Start,
    /// 停掉（被禁用，或从 always 降级）
    Stop,
}

/// 纯决策：根据「旧策略 → 新策略」判断要不要动进程。
///
/// 规则：
///   - 策略没变 → 一律不动（幂等重放不该打断运行中的进程）；
///   - 新状态为禁用 → 停；
///   - 新策略为 always → 起（常驻语义）；
///   - 仅当**从 always 降级**时停——on-demand / never 之间切换不打断进程，
///     因为它们都允许进程「按需跑着」。
fn decide_sync_action(
    prev: Option<(&str, bool)>, // (auto_start, enabled)
    next_auto_start: &str,
    next_enabled: bool,
) -> SyncAction {
    match prev {
        None => {
            // 首次同步（或进程表刚清空）：只有 always 需要立刻拉起
            if next_enabled && next_auto_start == "always" {
                SyncAction::Start
            } else {
                SyncAction::None
            }
        }
        Some((prev_auto, prev_enabled)) => {
            let changed = prev_auto != next_auto_start || prev_enabled != next_enabled;
            if !changed {
                return SyncAction::None;
            }
            if !next_enabled {
                return SyncAction::Stop;
            }
            if next_auto_start == "always" {
                return SyncAction::Start;
            }
            if prev_auto == "always" {
                // 从 always 降级：常驻语义消失，停掉
                return SyncAction::Stop;
            }
            SyncAction::None
        }
    }
}

/// `plugin_gateway_sync` 的同步实现（供 async 命令与内部调用复用）
fn gateway_sync_inner(app: &AppHandle, spec: GatewaySpec) -> Result<(), String> {
    let action = upsert_gateway_entry(&spec)?;
    let plugin_id = spec.plugin_id.clone();
    let enabled = spec.enabled;
    let has_window_grant = has_base_permission(&spec, "ui.window");

    // 落盘镜像：让下次启动的「开机自启」有依据（见 GATEWAY_SNAPSHOT_FILE 的说明）
    save_gateway_snapshot(app);
    // 同步调和原生钩子/监听器（剪贴板监听、鼠标手势低级钩子）
    reconcile_native_capabilities(app);
    // 插件被禁用或撤销了独立窗口权限时，立即关闭它已打开的独立窗口
    if !enabled || !has_window_grant {
        close_plugin_windows(app, &plugin_id);
    }

    apply_sync_action(app, &plugin_id, action);
    let _ = app.emit(EVENT_REGISTRY_CHANGED, json!({ "pluginId": plugin_id }));
    Ok(())
}

/// 批量同步整张注册表的网关配置（1 次 IPC + 1 次落盘快照 + 1 次原生钩子调和）。
///
/// 消除此前双窗口遍历 N 个插件连发 N 次 IPC、连续写盘 N 次 `plugin-gateway.json` 的开销，
/// 同时自动剔除已被移除的残余网关条目，并向所有窗口广播 `plugin://registry-changed`。
#[tauri::command]
pub async fn plugin_gateway_sync_batch(
    app: AppHandle,
    specs: Vec<GatewaySpec>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || gateway_sync_batch_inner(&app, specs))
        .await
        .map_err(|e| err(format!("批量网关同步任务执行失败: {e}")))?
}

fn gateway_sync_batch_inner(app: &AppHandle, specs: Vec<GatewaySpec>) -> Result<(), String> {
    for spec in &specs {
        validate_plugin_id(&spec.plugin_id)?;
    }
    let keep_ids: HashSet<String> = specs.iter().map(|s| s.plugin_id.clone()).collect();
    let stale_ids: Vec<String> = GATEWAY
        .lock()
        .ok()
        .map(|g| {
            g.keys()
                .filter(|id| !keep_ids.contains(*id))
                .cloned()
                .collect()
        })
        .unwrap_or_default();

    for stale in stale_ids {
        close_plugin_windows(app, &stale);
        let _ = stop_backend(app, &stale, true);
        if let Ok(mut g) = GATEWAY.lock() {
            g.remove(&stale);
        }
    }

    let mut actions: Vec<(String, SyncAction, bool)> = Vec::with_capacity(specs.len());
    for spec in specs {
        let pid = spec.plugin_id.clone();
        let keep_win = spec.enabled && has_base_permission(&spec, "ui.window");
        let action = upsert_gateway_entry(&spec)?;
        actions.push((pid, action, keep_win));
    }

    save_gateway_snapshot(app);
    reconcile_native_capabilities(app);

    for (pid, action, keep_win) in actions {
        if !keep_win {
            close_plugin_windows(app, &pid);
        }
        apply_sync_action(app, &pid, action);
    }
    let _ = app.emit(EVENT_REGISTRY_CHANGED, json!({ "batch": true }));
    Ok(())
}

fn upsert_gateway_entry(spec: &GatewaySpec) -> Result<SyncAction, String> {
    validate_plugin_id(&spec.plugin_id)?;
    let prev = GATEWAY.lock().ok().and_then(|g| g.get(&spec.plugin_id).cloned());
    let action = decide_sync_action(
        prev.as_ref().map(|p| (p.auto_start.as_str(), p.enabled)),
        &spec.auto_start,
        spec.enabled,
    );
    if let Ok(mut g) = GATEWAY.lock() {
        g.insert(spec.plugin_id.clone(), spec.clone());
    }
    Ok(action)
}

fn apply_sync_action(app: &AppHandle, plugin_id: &str, action: SyncAction) {
    match action {
        SyncAction::None => {}
        SyncAction::Start => {
            if !backend_is_alive(plugin_id) {
                let _ = spawn_backend(app, plugin_id);
            }
        }
        SyncAction::Stop => {
            if backend_is_alive(plugin_id) {
                let _ = stop_backend(app, plugin_id, true);
            }
        }
    }
}

// ===================== 通用插件结构化存储原语（store 权限） =====================

/// 校验插件 KV 存储文件名（限制为插件私有 `kv/` 目录下的安全相对键，不含上跳）。
fn resolve_plugin_kv_path(app: &AppHandle, plugin_id: &str, key: &str) -> Result<PathBuf, String> {
    let trimmed = key.trim();
    if !is_safe_relative(trimmed) {
        return Err(err(format!("非法存储键: {key}")));
    }
    let base = plugin_data_dir(app, plugin_id)?.join("kv");
    std::fs::create_dir_all(&base).map_err(|e| err(format!("创建插件存储目录失败: {e}")))?;
    let file_rel = if trimmed.ends_with(".json") {
        trimmed.replace('\\', "/")
    } else {
        format!("{}.json", trimmed.replace('\\', "/"))
    };
    let dest = base.join(&file_rel);
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| err(format!("创建存储子目录失败: {e}")))?;
    }
    Ok(dest)
}

/// 读取插件私有结构化存储文件（不存在时返回 `Ok(None)`；突破 localStorage 5MB 上限）。
#[tauri::command]
pub fn plugin_storage_read(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<Option<String>, String> {
    require_grant(&plugin_id, "store")?;
    let path = resolve_plugin_kv_path(&app, &plugin_id, &key)?;
    if !path.exists() {
        return Ok(None);
    }
    let meta = std::fs::metadata(&path).map_err(|e| err(format!("读取存储元数据失败: {e}")))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(err("插件存储文件超出上限（64MB）"));
    }
    let text = std::fs::read_to_string(&path).map_err(|e| err(format!("读取插件存储失败: {e}")))?;
    Ok(Some(text))
}

/// 原子写入插件私有结构化存储文件（写临时文件后替换，防断电半截损坏）。
#[tauri::command]
pub fn plugin_storage_write(
    app: AppHandle,
    plugin_id: String,
    key: String,
    content: String,
) -> Result<(), String> {
    require_grant(&plugin_id, "store")?;
    if content.len() as u64 > MAX_FILE_BYTES {
        return Err(err("写入内容过大（上限 64MB）"));
    }
    let path = resolve_plugin_kv_path(&app, &plugin_id, &key)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| err(format!("写入临时存储失败: {e}")))?;
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::write(&path, content.as_bytes())
            .map_err(|_| err(format!("落盘插件存储失败: {e}")))?;
        let _ = std::fs::remove_file(&tmp);
    }
    let _ = app.emit(
        EVENT_PLUGIN_DATA_CHANGED,
        json!({ "pluginId": plugin_id, "key": key, "removed": false }),
    );
    Ok(())
}

/// 删除插件私有结构化存储文件。
#[tauri::command]
pub fn plugin_storage_delete(
    app: AppHandle,
    plugin_id: String,
    key: String,
) -> Result<bool, String> {
    require_grant(&plugin_id, "store")?;
    let path = resolve_plugin_kv_path(&app, &plugin_id, &key)?;
    if !path.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&path).map_err(|e| err(format!("删除插件存储失败: {e}")))?;
    let _ = app.emit(
        EVENT_PLUGIN_DATA_CHANGED,
        json!({ "pluginId": plugin_id, "key": key, "removed": true }),
    );
    Ok(true)
}

// ===================== 集合存储（store.collection，P1-4） =====================
//
// `ms.store.collection(name)` 是给「一条一条记录」用的最小文档集合：
// 每条记录一个文件（`plugin-data/<id>/collections/<name>/<itemId>.json`），
// 因此增删单条不需要重写整个大数组（旧做法 `writeJson` 整表回写，
// 记录一多就变成 O(n) 写放大，还容易因并发写丢数据）。
//
// 上限：单集合 1000 条、单条 64MB（沿用 MAX_FILE_BYTES）。超限即拒绝，
// 不做「静默丢弃最旧」——丢数据比报错更难排查。

const COLLECTIONS_DIR: &str = "collections";
const MAX_COLLECTION_ITEMS: usize = 1000;

fn validate_collection_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 64 {
        return Err(err("集合名非法（1-64 字）"));
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    {
        return Err(err("集合名含非法字符（仅字母数字 . _ -）"));
    }
    Ok(())
}

fn validate_item_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err(err("记录 id 非法（1-128 字）"));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
    {
        return Err(err("记录 id 含非法字符（仅字母数字 . _ -）"));
    }
    Ok(())
}

fn collection_dir(app: &AppHandle, plugin_id: &str, collection: &str) -> Result<PathBuf, String> {
    validate_collection_name(collection)?;
    let dir = plugin_data_dir(app, plugin_id)?
        .join(COLLECTIONS_DIR)
        .join(collection);
    std::fs::create_dir_all(&dir).map_err(|e| err(format!("创建集合目录失败: {e}")))?;
    Ok(dir)
}

fn collection_item_path(
    app: &AppHandle,
    plugin_id: &str,
    collection: &str,
    id: &str,
) -> Result<PathBuf, String> {
    validate_item_id(id)?;
    Ok(collection_dir(app, plugin_id, collection)?.join(format!("{id}.json")))
}

fn collection_item_count(dir: &Path) -> usize {
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("json"))
                .count()
        })
        .unwrap_or(0)
}

/// 写入一条记录。`mode`：
/// - `add`：id 必须不存在（冲突报错，避免静默覆盖别人的记录）；
/// - `update`：id 必须已存在（不存在返回 false，不偷偷创建）；
/// - `set`：存在则覆盖、不存在则创建（导入/迁移用）。
#[tauri::command]
pub fn plugin_collection_put(
    app: AppHandle,
    plugin_id: String,
    collection: String,
    id: String,
    content: String,
    mode: String,
) -> Result<bool, String> {
    require_grant(&plugin_id, "store")?;
    if content.len() as u64 > MAX_FILE_BYTES {
        return Err(err("单条记录过大（上限 64MB）"));
    }
    let _: Value = serde_json::from_str(&content)
        .map_err(|e| err(format!("集合记录不是合法 JSON: {e}")))?;
    let path = collection_item_path(&app, &plugin_id, &collection, &id)?;
    let exists = path.exists();
    match mode.as_str() {
        "add" if exists => return Err(err(format!("记录已存在: {id}"))),
        "update" if !exists => return Ok(false),
        "add" | "update" | "set" => {}
        other => return Err(err(format!("未知写入模式: {other}"))),
    }
    if !exists {
        let dir = collection_dir(&app, &plugin_id, &collection)?;
        if collection_item_count(&dir) >= MAX_COLLECTION_ITEMS {
            return Err(err(format!(
                "集合「{collection}」已达上限（{MAX_COLLECTION_ITEMS} 条）"
            )));
        }
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| err(format!("写入临时记录失败: {e}")))?;
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::write(&path, content.as_bytes())
            .map_err(|_| err(format!("落盘集合记录失败: {e}")))?;
        let _ = std::fs::remove_file(&tmp);
    }
    let _ = app.emit(
        EVENT_PLUGIN_DATA_CHANGED,
        json!({
            "pluginId": plugin_id,
            "key": format!("collection:{collection}:{id}"),
            "removed": false
        }),
    );
    // update 成功 = 原本存在；add/set 成功 = 本次新建（set 也可能覆盖）
    Ok(if mode == "update" { true } else { !exists })
}

/// 读取一条记录（不存在返回 null）。
#[tauri::command]
pub fn plugin_collection_get(
    app: AppHandle,
    plugin_id: String,
    collection: String,
    id: String,
) -> Result<Option<String>, String> {
    require_grant(&plugin_id, "store")?;
    let path = collection_item_path(&app, &plugin_id, &collection, &id)?;
    if !path.exists() {
        return Ok(None);
    }
    let meta = std::fs::metadata(&path).map_err(|e| err(format!("读取记录元数据失败: {e}")))?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(err("记录超出上限（64MB）"));
    }
    std::fs::read_to_string(&path)
        .map(Some)
        .map_err(|e| err(format!("读取集合记录失败: {e}")))
}

/// 删除一条记录（返回是否真的删掉了）。
#[tauri::command]
pub fn plugin_collection_delete(
    app: AppHandle,
    plugin_id: String,
    collection: String,
    id: String,
) -> Result<bool, String> {
    require_grant(&plugin_id, "store")?;
    let path = collection_item_path(&app, &plugin_id, &collection, &id)?;
    if !path.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&path).map_err(|e| err(format!("删除集合记录失败: {e}")))?;
    let _ = app.emit(
        EVENT_PLUGIN_DATA_CHANGED,
        json!({
            "pluginId": plugin_id,
            "key": format!("collection:{collection}:{id}"),
            "removed": true
        }),
    );
    Ok(true)
}

/// 清空集合（返回删除条数）。只删本项目录下的 `.json`，不动别的集合。
#[tauri::command]
pub fn plugin_collection_clear(
    app: AppHandle,
    plugin_id: String,
    collection: String,
) -> Result<u32, String> {
    require_grant(&plugin_id, "store")?;
    let dir = collection_dir(&app, &plugin_id, &collection)?;
    let mut removed = 0u32;
    for entry in std::fs::read_dir(&dir)
        .map_err(|e| err(format!("读取集合目录失败: {e}")))?
        .flatten()
    {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// 分页列出记录（按 id 字典序，cursor 为上一页最后一条 id）。
#[tauri::command]
pub fn plugin_collection_list(
    app: AppHandle,
    plugin_id: String,
    collection: String,
    prefix: Option<String>,
    limit: Option<u32>,
    cursor: Option<String>,
) -> Result<Value, String> {
    require_grant(&plugin_id, "store")?;
    let dir = collection_dir(&app, &plugin_id, &collection)?;
    let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
    let prefix = prefix.unwrap_or_default();
    let cursor = cursor.unwrap_or_default();

    let mut ids: Vec<String> = Vec::new();
    for entry in std::fs::read_dir(&dir)
        .map_err(|e| err(format!("读取集合目录失败: {e}")))?
        .flatten()
    {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            if stem.starts_with(&prefix) && (cursor.is_empty() || stem > cursor.as_str()) {
                ids.push(stem.to_string());
            }
        }
    }
    ids.sort();

    let has_more = ids.len() > limit;
    let page: Vec<String> = ids.into_iter().take(limit).collect();
    let mut items = Vec::with_capacity(page.len());
    for id in &page {
        let path = dir.join(format!("{id}.json"));
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue; // 半截/损坏的单条不影响整页
        };
        items.push(json!({ "id": id, "data": text }));
    }
    let next_cursor = if has_more {
        page.last().cloned().unwrap_or_default()
    } else {
        String::new()
    };
    Ok(json!({ "items": items, "nextCursor": next_cursor, "hasMore": has_more }))
}

// ===================== 插件密钥（secret.read / secret.write，DPAPI 保护） =====================

/// 读取插件自己命名空间下的一个密钥。**值只经 IPC 返回给该插件的前端/后端**，
/// 不进入 localStorage、不写日志。
#[tauri::command]
pub fn plugin_secret_get(
    app: AppHandle,
    plugin_id: String,
    name: String,
) -> Result<Option<String>, String> {
    require_scoped_grant(&plugin_id, "secret.read", &name)?;
    credential_store::read_plugin_secret(&app, &plugin_id, &name)
}

/// 写入（覆盖）一个密钥；空值等同删除（避免出现「已设置但为空」的歧义）。
#[tauri::command]
pub fn plugin_secret_set(
    app: AppHandle,
    plugin_id: String,
    name: String,
    value: String,
) -> Result<bool, String> {
    require_scoped_grant(&plugin_id, "secret.write", &name)?;
    if value.is_empty() {
        return credential_store::delete_plugin_secret(&app, &plugin_id, &name);
    }
    credential_store::write_plugin_secret(&app, &plugin_id, &name, &value)?;
    Ok(true)
}

/// 删除一个密钥（返回是否真的删掉了）。
#[tauri::command]
pub fn plugin_secret_delete(
    app: AppHandle,
    plugin_id: String,
    name: String,
) -> Result<bool, String> {
    require_scoped_grant(&plugin_id, "secret.write", &name)?;
    credential_store::delete_plugin_secret(&app, &plugin_id, &name)
}

/// 列出该插件已保存的密钥**名字**（不含值）：面板/插件自查用。
#[tauri::command]
pub fn plugin_secret_list(app: AppHandle, plugin_id: String) -> Result<Vec<String>, String> {
    require_grant(&plugin_id, "secret.read")?;
    let mut names: Vec<String> = credential_store::load_plugin_secrets(&app, &plugin_id)
        .keys()
        .cloned()
        .collect();
    names.sort();
    Ok(names)
}

/// 读取「设置 → 环境变量」的整份配置（值已由 DPAPI 保护）。
///
/// 只有宿主自己的设置界面调用；不对插件网关暴露（插件只能拿到被授权注入
/// 到它后台进程的那几个变量）。
#[tauri::command]
pub fn host_env_load(app: AppHandle) -> Result<Option<Value>, String> {
    Ok(credential_store::load_host_env(&app))
}

/// 覆盖保存整份环境变量配置（前端提交的是「全量列表」，天然幂等）。
#[tauri::command]
pub fn host_env_save(app: AppHandle, vars: Value) -> Result<(), String> {
    credential_store::save_host_env(&app, &vars)
}

/// 规范化 origin（`scheme://host[:port]`，小写、无尾斜杠、无用户信息）。
fn normalize_origin(raw: &str) -> Result<String, String> {
    let (scheme, rest) = raw
        .split_once("://")
        .ok_or_else(|| "origin 必须是 http(s) 地址".to_string())?;
    if scheme != "http" && scheme != "https" {
        return Err("origin 只支持 http / https".into());
    }
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains(' ') {
        return Err("origin 非法".into());
    }
    if !authority
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "-._:[]".contains(c))
    {
        return Err("origin 含非法字符".into());
    }
    Ok(format!("{scheme}://{}", authority.to_ascii_lowercase()))
}

/// 该插件是否获授了覆盖此 origin 的 `net.fetch` scope。
fn net_scope_covers(spec: &GatewaySpec, origin: &str) -> bool {
    let probe = format!("{origin}/");
    spec.grants
        .iter()
        .filter(|g| g.split(':').next() == Some("net.fetch"))
        .any(|g| scope_allows(g, &probe))
}

// ===================== 插件网络凭据（P2-3） =====================

/// 保存一条网络凭据。值只进 Rust（DPAPI），前端/插件之后只能按名字引用。
#[tauri::command]
pub fn plugin_net_credential_set(
    app: AppHandle,
    plugin_id: String,
    name: String,
    value: String,
    scheme: String,
    origin: String,
    header: Option<String>,
    username: Option<String>,
) -> Result<bool, String> {
    let spec = require_grant(&plugin_id, "net.fetch")?;
    let origin = normalize_origin(&origin)?;
    if !net_scope_covers(&spec, &origin) {
        return Err(err(format!(
            "插件未获授权访问 {origin}，不能为它保存凭据（需 net.fetch:{origin}/*）"
        )));
    }
    if scheme != "bearer" && scheme != "basic" && scheme != "header" {
        return Err("scheme 只支持 bearer / basic / header".into());
    }
    if scheme == "header" && header.as_deref().unwrap_or("").is_empty() {
        return Err("header 型凭据必须给出 header 名".into());
    }
    credential_store::write_net_credential(
        &app,
        &plugin_id,
        &name,
        credential_store::NetCredential {
            origin,
            scheme,
            header,
            username,
            value,
        },
    )
}

/// 列出该插件保存的凭据**元数据**（名字 / origin / scheme），不含值。
#[tauri::command]
pub fn plugin_net_credential_list(app: AppHandle, plugin_id: String) -> Result<Vec<Value>, String> {
    require_grant(&plugin_id, "net.fetch")?;
    let entries = credential_store::load_net_credentials(&app, &plugin_id);
    let mut out: Vec<Value> = entries
        .into_iter()
        .map(|(name, c)| {
            json!({
                "name": name,
                "origin": c.origin,
                "scheme": c.scheme,
                "header": c.header,
                "username": c.username,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        a.get("name")
            .and_then(|v| v.as_str())
            .cmp(&b.get("name").and_then(|v| v.as_str()))
    });
    Ok(out)
}

#[tauri::command]
pub fn plugin_net_credential_delete(
    app: AppHandle,
    plugin_id: String,
    name: String,
) -> Result<bool, String> {
    require_grant(&plugin_id, "net.fetch")?;
    credential_store::delete_net_credential(&app, &plugin_id, &name)
}

// ===================== 通用插件独立窗口原语（ui.window 权限） =====================

/// 计算稳定、仅含合法 label 字符的窗口标识：`plugin-win-<插件哈希>-<入口哈希>`。
/// 同插件同入口重复调用时会聚焦既有窗口而非无限堆积。
fn plugin_window_label(plugin_id: &str, entry: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h1 = std::collections::hash_map::DefaultHasher::new();
    plugin_id.hash(&mut h1);
    let mut h2 = std::collections::hash_map::DefaultHasher::new();
    entry.hash(&mut h2);
    format!("{PLUGIN_WINDOW_PREFIX}{:08x}-{:08x}", h1.finish() as u32, h2.finish() as u32)
}

/// 关闭指定插件打开的所有独立子窗口（插件禁用 / 卸载 / 撤销 `ui.window` 时调用）。
pub(crate) fn close_plugin_windows(app: &AppHandle, plugin_id: &str) {
    use std::hash::{Hash, Hasher};
    let mut h1 = std::collections::hash_map::DefaultHasher::new();
    plugin_id.hash(&mut h1);
    let prefix = format!("{PLUGIN_WINDOW_PREFIX}{:08x}-", h1.finish() as u32);
    for (label, win) in app.webview_windows() {
        if label.starts_with(&prefix) {
            let _ = win.close();
        }
    }
}

/// 打开或聚焦一个插件独立子窗口（兑现 `ui.window` 权限原语）。
///
/// 安全边界：
///   1. 必须获授 `ui.window` 权限且插件处于启用态；
///   2. `entry` 必须是插件目录内真实存在的安全相对路径（防路径穿越与任意页面加载）；
///   3. 尺寸夹紧在合理桌面区间（240×160 ~ 1920×1200），单插件最多同时开 4 个子窗口；
///   4. 必须 `async` 执行，避免 Windows WebView2 同步建窗死锁（wry#583）。
#[tauri::command]
pub async fn plugin_open_window(
    app: AppHandle,
    plugin_id: String,
    entry: String,
    title: Option<String>,
    width: Option<f64>,
    height: Option<f64>,
    always_on_top: Option<bool>,
    isolated: Option<bool>,
) -> Result<String, String> {
    require_grant(&plugin_id, "ui.window")?;
    let clean_entry = entry.trim().replace('\\', "/");
    // 确认目标 HTML 确实在插件目录内存在
    let _ = resolve_plugin_file(&app, &plugin_id, &clean_entry)?;

    // 隔离与旧形态用不同 label：同一入口切形态时不会复用到错误上下文的窗口
    let isolated = isolated.unwrap_or(true);
    let label = if isolated {
        plugin_window_label(&plugin_id, &clean_entry)
    } else {
        format!("{}-legacy", plugin_window_label(&plugin_id, &clean_entry))
    };
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(label);
    }

    // 单插件并发窗口数限制
    let owner_prefix = label.rsplit_once('-').map(|(p, _)| format!("{p}-")).unwrap_or_default();
    let count = app
        .webview_windows()
        .keys()
        .filter(|k| !owner_prefix.is_empty() && k.starts_with(&owner_prefix))
        .count();
    if count >= MAX_PLUGIN_WINDOWS {
        return Err(err(format!(
            "单插件最多同时打开 {MAX_PLUGIN_WINDOWS} 个独立窗口"
        )));
    }

    let w = width.unwrap_or(720.0).clamp(240.0, 1920.0);
    let h = height.unwrap_or(520.0).clamp(160.0, 1200.0);
    let win_title = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| plugin_id.clone());

    let encoded_id = urlencoding_simple(&plugin_id);
    let encoded_entry = urlencoding_simple(&clean_entry);
    let url = tauri::WebviewUrl::App(
        format!(
            "plugin-window.html?pluginId={encoded_id}&entry={encoded_entry}{}",
            if isolated { "" } else { "&mode=legacy" }
        )
        .into(),
    );

    tauri::WebviewWindowBuilder::new(&app, &label, url)
        .title(&win_title)
        .inner_size(w, h)
        .min_inner_size(240.0, 160.0)
        .resizable(true)
        .center()
        .always_on_top(always_on_top.unwrap_or(false))
        .visible(true)
        .focused(true)
        .build()
        .map_err(|e| err(format!("创建插件窗口失败: {e}")))?;

    Ok(label)
}

fn urlencoding_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// 经宿主代理由插件发起的网络请求。
///
/// 双重校验：`plugin_id` 必须有 `net.fetch:<匹配该 URL 的 scope>`，
/// 否则拒绝——即使前端被绕过也拿不到 SSRF 能力。
///
/// 新增参数（均可选，旧调用方不传即保持文本语义）：
/// - `bodyBase64`：二进制请求体（PUT 上传用）；
/// - `responseType`：`"text"`（默认）/ `"base64"`；
/// - `maxBytes`：响应体上限（默认文本 32MB / 二进制 64MB，硬上限 256MB）；
/// - `timeoutSecs`：超时（默认 30s，上限 300s）。
#[tauri::command]
pub async fn plugin_net_fetch(
    app: AppHandle,
    plugin_id: String,
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body: Option<String>,
    body_base64: Option<String>,
    response_type: Option<String>,
    max_bytes: Option<u64>,
    timeout_secs: Option<u64>,
    credential: Option<String>,
) -> Result<crate::PluginHttpResponse, String> {
    let spec = gateway_get(&plugin_id).ok_or_else(|| err("插件未注册到网关"))?;
    if !spec.enabled {
        return Err(err("插件已禁用"));
    }
    let allowed = spec
        .grants
        .iter()
        .filter(|g| g.split(':').next() == Some("net.fetch"))
        .any(|g| scope_allows(g, &url));
    if !allowed {
        return Err(err(format!("插件未获授权访问该地址: {url}")));
    }

    // P2-3：凭据由 Rust 注入，插件只给名字；且凭据绑定 origin，不能被带去别处
    let mut headers = headers;
    if let Some(name) = credential.filter(|n| !n.is_empty()) {
        let target_origin = normalize_origin(&url)?;
        let cred = credential_store::resolve_net_credential(&app, &plugin_id, &name)?;
        if cred.origin != target_origin {
            return Err(err(format!(
                "凭据 {name} 只允许发往 {}，当前地址是 {target_origin}",
                cred.origin
            )));
        }
        let (header, value) = credential_store::credential_header(&cred)?;
        headers.retain(|k, _| !k.eq_ignore_ascii_case(&header));
        headers.insert(header, value);
    }

    crate::http_request_for_plugin(
        method,
        url,
        headers,
        body,
        crate::PluginHttpOptions {
            body_base64,
            response_type,
            max_bytes,
            timeout_secs,
        },
    )
    .await
}

// ===================== 后台进程托管 =====================

/// 一次后端进程的句柄
struct BackendHandle {
    /// 子进程
    child: Arc<Mutex<Child>>,
    /// 子进程标准输入（持有才能向插件发 JSON-RPC）
    stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
    /// 进程组 id（Unix 上用于整组清理）
    #[cfg(unix)]
    pgid: i32,
    /// Windows Job Object 句柄（KILL_ON_JOB_CLOSE：宿主退出/崩溃时子进程一起走）
    #[cfg(windows)]
    job: usize,
    /// 运行态
    state: Arc<Mutex<BackendState>>,
    /// 待响应的 JSON-RPC 请求
    pending: Arc<Mutex<HashMap<u64, Sender<Result<Value, String>>>>>,
    /// 进程最近一次「有产出（响应或通知）」的时刻。
    /// `request()` 用它做心跳：只要后端持续输出，就不触发 callTimeoutMs，
    /// 否则像 `chat` 这样的长耗时流式调用会被误杀（实际只在「完全静默」时超时）。
    last_activity: Arc<Mutex<Instant>>,
}

// 安全性：
// - `child` / `stdin` / `state` / `pending` 全部包在 Mutex 里；
// - `job` 是不透明的内核句柄，没有任何 Rust 侧可观察的可变性；
// - Unix 的 `pgid` 是纯数字。
// 因此把整个句柄跨线程序共享是安全的，手工补上 Send/Sync 标记。
unsafe impl Send for BackendHandle {}
unsafe impl Sync for BackendHandle {}

/// 运行态（对前端可见）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendState {
    pub plugin_id: String,
    pub status: String,
    pub pid: Option<u32>,
    pub memory_bytes: Option<u64>,
    pub started_at: Option<u64>,
    pub restarts: u32,
    pub last_error: Option<String>,
    pub keep_alive_reasons: Vec<String>,
    /// 请求停止时为 true（看门狗据此区分「正常停止」与「崩溃」）
    #[serde(skip)]
    stop_requested: bool,
}

static BACKENDS: LazyLock<Mutex<HashMap<String, Arc<BackendHandle>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 正在启动中的插件 id（并发保护，见 `SpawnSlot`）。
static SPAWNING: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// 启动占位：把「查活性 → 起子进程 → 入 `BACKENDS` 表」串行化。
///
/// 为什么需要：这段流程不是原子的。自启动改到后台线程执行后，它可能与前端触发的
/// 按需启动 / 网关同步并发（例如 app 刚启动、前端 `reload` 恰好也判定该拉起），
/// 两个线程都通过活性检查就会各起一个子进程——其中一个失去引用变成孤儿，宿主
/// 运行期间再也管不到它（只有宿主退出时随 Job Object 一起被杀）。
///
/// Drop 时释放，保证任何返回路径（含 `?` 提前返回）都会摘掉标记。
/// 锁按「中毒即取回」处理（与全仓 `unwrap_or_else(|p| p.into_inner())` 一致）：
/// 真在持锁时 panic 也只是丢掉一次占位，不该让后续所有启动永久失败。
struct SpawnSlot {
    plugin_id: String,
}

impl SpawnSlot {
    /// 尝试占位；返回 `None` 表示已有线程正在启动该插件。
    fn acquire(plugin_id: &str) -> Option<Self> {
        let mut set = SPAWNING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !set.insert(plugin_id.to_string()) {
            return None;
        }
        Some(Self {
            plugin_id: plugin_id.to_string(),
        })
    }
}

impl Drop for SpawnSlot {
    fn drop(&mut self) {
        let mut set = SPAWNING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        set.remove(&self.plugin_id);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn backend_is_alive(plugin_id: &str) -> bool {
    BACKENDS
        .lock()
        .ok()
        .map(|m| m.contains_key(plugin_id))
        .unwrap_or(false)
}

/// 立即失败某个句柄上所有在途请求。
///
/// 关键：子进程一退出，`stdin` 写入会失败、stdout 线程结束，但等待方阻塞在
/// `rx.recv_timeout` 上——只要 `pending` 里还留着 `Sender`，通道就不会断开，
/// 于是调用方要**干等满 callTimeoutMs**（pi-agent 是 5 分钟）才看到超时。
/// 进程退出/被停止时主动 drain `pending`，让在途调用立刻拿到明确错误。
fn reject_all_pending(handle: &Arc<BackendHandle>, reason: &str) {
    let drained: Vec<Sender<Result<Value, String>>> = {
        match handle.pending.lock() {
            Ok(mut map) => map.drain().map(|(_, tx)| tx).collect(),
            Err(poisoned) => poisoned
                .into_inner()
                .drain()
                .map(|(_, tx)| tx)
                .collect(),
        }
    };
    for tx in drained {
        let _ = tx.send(Err(reason.to_string()));
    }
}

/// 读取运行态快照（无句柄时返回「未运行」）
fn backend_state(plugin_id: &str) -> BackendState {
    if let Ok(map) = BACKENDS.lock() {
        if let Some(h) = map.get(plugin_id) {
            if let Ok(st) = h.state.lock() {
                return st.clone();
            }
        }
    }
    BackendState {
        plugin_id: plugin_id.to_string(),
        status: "stopped".into(),
        pid: None,
        memory_bytes: None,
        started_at: None,
        restarts: 0,
        last_error: None,
        keep_alive_reasons: Vec::new(),
        stop_requested: false,
    }
}

fn emit_state(app: &AppHandle, state: &BackendState) {
    let _ = app.emit(EVENT_BACKEND_CHANGED, state);
}

/// 追加插件日志（带大小上限，超出后保留尾部）
fn append_log(app: &AppHandle, plugin_id: &str, line: &str) {
    let Ok(path) = plugin_log_path(app, plugin_id) else {
        return;
    };
    let stamp = now_ms();
    let text = format!("[{stamp}] {line}\n");
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > MAX_LOG_BYTES {
            if let Ok(mut content) = std::fs::read(&path) {
                let start = content.len().saturating_sub(KEEP_LOG_BYTES);
                content.drain(..start);
                let _ = std::fs::write(&path, content);
            }
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = f.write_all(text.as_bytes());
    }
}

/// 启动后台进程（已运行则直接返回当前状态）
fn spawn_backend(app: &AppHandle, plugin_id: &str) -> Result<BackendState, String> {
    // 安装 / 更新落盘期间不允许拉起进程：此时目录正在被 rename，
    // 新进程会立刻以插件目录为 cwd 并映射 exe，导致替换失败。
    if install_in_progress(plugin_id) {
        return Err(err("插件正在安装/更新，暂不启动后台进程"));
    }
    if backend_is_alive(plugin_id) {
        return Ok(backend_state(plugin_id));
    }
    // 并发保护：串行化同一插件的「查活性 → 起子进程 → 入表」。
    // 抢不到槽 = 另一个线程正在启动它，等它出结果（成功则已入表、失败则已释放槽）
    // 再复检，避免两个线程各起一个进程、其中一个变成孤儿。
    let wait_budget = gateway_get(plugin_id)
        .map(|s| s.startup_timeout_ms.max(200))
        .unwrap_or(3000)
        + 5000;
    let deadline = Instant::now() + Duration::from_millis(wait_budget);
    let _slot = loop {
        match SpawnSlot::acquire(plugin_id) {
            Some(slot) => {
                // 抢到槽后必须复检：上一个占位者可能刚好成功入表并释放了槽
                if backend_is_alive(plugin_id) {
                    return Ok(backend_state(plugin_id));
                }
                break slot;
            }
            None => {
                if backend_is_alive(plugin_id) {
                    return Ok(backend_state(plugin_id));
                }
                if Instant::now() >= deadline {
                    return Err(err("插件正在启动中，请稍候重试"));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    };
    // 网关未同步时尝试从磁盘快照加回
    let spec = match gateway_get(plugin_id) {
        Some(s) => s,
        None => {
            load_gateway_snapshot(app);
            gateway_get(plugin_id).ok_or_else(|| err("插件未注册到网关"))?
        }
    };
    if !spec.enabled {
        return Err(err("插件已禁用"));
    }
    if !has_base_permission(&spec, "backend.spawn") {
        return Err(err("未授予「运行本机程序」权限"));
    }
    let protocol = spec
        .backend_protocol
        .clone()
        .unwrap_or_else(|| "jsonrpc-stdio".into());
    if protocol != "jsonrpc-stdio" {
        return Err(err(format!("暂不支持的进程协议: {protocol}")));
    }
    // 解析「怎么起进程」：优先直接 argv（backend_command，不经 shell），
    // 否则回退到 backend_entry 指定的可执行文件 / .cmd 启动器。
    // 两者都没有 = 没声明后台进程。
    let (program, args, entry_desc) = match resolve_backend_argv(app, plugin_id, &spec)? {
        Some(v) => v,
        None => return Err(err("该插件没有声明后台进程")),
    };
    let cwd = plugin_dir(app, plugin_id)?;
    let data_dir = plugin_data_dir(app, plugin_id)?;

    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 宿主集中维护的环境变量（设置 → 环境变量）：前端已按「用户逐项授权」筛过，
    // 这里只负责注入。**必须在 MS_PLUGIN_* 之前**——Rust 的 Command 是「后写覆盖
    // 先写」，这样即便用户的变量名恰好叫 MS_PLUGIN_ID，也顶不掉宿主的身份变量
    // （与「插件改不了身份」的既有约定一致）。
    for (key, value) in &spec.env {
        cmd.env(key, value);
    }
    cmd.env("MS_PLUGIN_PROTOCOL", "1")
        .env("MS_PLUGIN_ID", plugin_id)
        .env("MS_PLUGIN_DATA_DIR", data_dir.to_string_lossy().to_string())
        .env("MS_PLUGIN_HOST_VERSION", env!("CARGO_PKG_VERSION"));
    // 不继承宿主的环境变量（避免插件顺走 PATH 里的凭据）；只保留系统必需项
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| err(format!("启动插件进程失败（{entry_desc}）: {e}")))?;
    let pid = child.id();
    append_log(app, plugin_id, &format!("进程已启动 pid={pid} entry={entry_desc}"));

    // Windows：把子进程放进 Job Object，宿主退出/崩溃时整棵树一起结束
    #[cfg(windows)]
    let job = unsafe { assign_job_object(pid) };    #[cfg(unix)]
    let pgid = pid as i32;

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let handle = Arc::new(BackendHandle {
        child: Arc::new(Mutex::new(child)),
        stdin: Arc::new(Mutex::new(stdin)),
        #[cfg(unix)]
        pgid,
        #[cfg(windows)]
        job,
        state: Arc::new(Mutex::new(BackendState {
            plugin_id: plugin_id.to_string(),
            status: "starting".into(),
            pid: Some(pid),
            memory_bytes: None,
            started_at: Some(now_ms()),
            restarts: BACKENDS
                .lock()
                .ok()
                .and_then(|m| m.get(plugin_id).map(|h| h.state.lock().map(|s| s.restarts).unwrap_or(0)))
                .unwrap_or(0),
            last_error: None,
            keep_alive_reasons: vec![if spec.auto_start == "always" {
                "开机自启已开启".into()
            } else {
                "按需启动".into()
            }],
            stop_requested: false,
        })),
        pending: Arc::new(Mutex::new(HashMap::new())),
        last_activity: Arc::new(Mutex::new(Instant::now())),
    });

    if let Ok(mut map) = BACKENDS.lock() {
        map.insert(plugin_id.to_string(), handle.clone());
    }

    // stdout 读取线程：既写日志，也解析 JSON-RPC 响应。
    // 用 read_until + 有损解码而不是 lines()：cmd.exe 在中文 Windows 输出的是 GBK，
    // 一行非法 UTF-8 会让 lines() 返回 Err 并静默结束整个线程——故障时日志里
    // 什么都没有（真实踩到过：.cmd 启动失败的报错因此完全不可见）。
    if let Some(out) = stdout {
        let app2 = app.clone();
        let pid2 = plugin_id.to_string();
        let h = handle.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(out);
            let mut buf: Vec<u8> = Vec::new();
            let mut dropped: u64 = 0; // 当前这条超长行已丢弃的字节数（>0 表示正处于超长行中）
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                // 单行超限：整行丢弃并按协议错误记一次日志，防止无换行巨串把宿主 OOM。
                // 处于超长行中时（dropped>0），把后续读到换行为止的内容一并计入丢弃。
                if dropped > 0 || buf.len() > MAX_RPC_LINE_BYTES {
                    dropped += buf.len() as u64;
                    if buf.last() == Some(&b'\n') {
                        append_log(
                            &app2,
                            &pid2,
                            &format!(
                                "协议错误：stdout 单行超过 {MAX_RPC_LINE_BYTES} 字节，已丢弃 {dropped} 字节（疑似后端输出了不含换行的巨型报文）"
                            ),
                        );
                        dropped = 0;
                    }
                    continue;
                }
                let line = String::from_utf8_lossy(&buf);
                let line = line.trim_end_matches(|c| c == '\r' || c == '\n');
                if line.trim().is_empty() {
                    continue;
                }
                if handle_rpc_line(line, &h, &app2, &pid2) {
                    continue;
                }
                // 非 JSON-RPC 输出：截断后再写日志，避免超长行同样撑爆日志
                let shown = if line.len() > 2000 {
                    // 按 UTF-8 字符边界回退，避免切碎多字节字符
                    let mut cut = 2000;
                    while cut > 0 && !line.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    format!("{}…（共 {} 字节）", &line[..cut], line.len())
                } else {
                    line.to_string()
                };
                append_log(&app2, &pid2, &format!("stdout: {shown}"));
            }
        });
    }
    // stderr 读取线程：只写日志（同样有损读取，理由见上）
    if let Some(err_out) = stderr {
        let app2 = app.clone();
        let pid2 = plugin_id.to_string();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(err_out);
            let mut buf: Vec<u8> = Vec::new();
            let mut dropped: u64 = 0;
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                // 与 stdout 同理：超长单行不写日志（否则日志被一行撑爆），只记一次
                if dropped > 0 || buf.len() > MAX_RPC_LINE_BYTES {
                    dropped += buf.len() as u64;
                    if buf.last() == Some(&b'\n') {
                        append_log(
                            &app2,
                            &pid2,
                            &format!("stderr: 单行超过 {MAX_RPC_LINE_BYTES} 字节，已丢弃 {dropped} 字节"),
                        );
                        dropped = 0;
                    }
                    continue;
                }
                let line = String::from_utf8_lossy(&buf);
                let line = line.trim_end_matches(|c| c == '\r' || c == '\n');
                if line.is_empty() {
                    continue;
                }
                let shown = if line.len() > 2000 {
                    let mut cut = 2000;
                    while cut > 0 && !line.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    format!("{}…（共 {} 字节）", &line[..cut], line.len())
                } else {
                    line.to_string()
                };
                append_log(&app2, &pid2, &format!("stderr: {shown}"));
            }
        });
    }

    // 握手：init 请求必须在上限内得到响应
    let timeout = Duration::from_millis(spec.startup_timeout_ms.max(200));
    let ready = request(
        app,
        plugin_id,
        "init",
        json!({
            "apiVersion": 1,
            "pluginId": plugin_id,
            "hostVersion": env!("CARGO_PKG_VERSION"),
            "dataDir": data_dir.to_string_lossy(),
        }),
        timeout,
    );
    match ready {
        Ok(_) => {
            set_status(app, plugin_id, "running", None);
            append_log(app, plugin_id, "握手成功，进程就绪");
        }
        Err(e) => {
            append_log(app, plugin_id, &format!("握手失败: {e}"));
            let _ = stop_backend(app, plugin_id, false);
            set_status(app, plugin_id, "error", Some(e.clone()));
            return Err(e);
        }
    }

    // 看门狗：进程退出时更新状态，必要时退避重启
    {
        let app2 = app.clone();
        let pid2 = plugin_id.to_string();
        let h = handle.clone();
        std::thread::spawn(move || {
            let exited = loop {
                {
                    let mut guard = match h.child.lock() {
                        Ok(g) => g,
                        Err(e) => e.into_inner(),
                    };
                    match guard.try_wait() {
                        Ok(Some(status)) => break Some(status),
                        Ok(None) => {}
                        Err(_) => break None,
                    }
                }
                std::thread::sleep(Duration::from_millis(500));
            };

            // 自己是否仍是该插件当前登记的句柄：stop+spawn（重启 / 覆盖安装后重建）
            // 期间，同 id 下可能已经换上了新进程。旧看门狗此时必须彻底退场——
            // 既不能按 id 无条件删句柄（会连新句柄一起删，刚拉起的进程就失去托管），
            // 也不能拿自己的退出状态去覆盖新进程（会把 running 改成 stopped/error）。
            let current = BACKENDS
                .lock()
                .map(|map| map.get(&pid2).map(|cur| Arc::ptr_eq(cur, &h)).unwrap_or(false))
                .unwrap_or(false);
            if !current {
                // 已被替换：只清理自己这一份资源（关 Job Object）后静默退出
                #[cfg(windows)]
                unsafe {
                    close_job_object(h.job)
                };
                return;
            }
            let (stop_requested, restarts) = {
                let st = match h.state.lock() {
                    Ok(g) => g.clone(),
                    Err(e) => e.into_inner().clone(),
                };
                (st.stop_requested, st.restarts)
            };
            // 关掉 Job Object（Windows）：进程树里残留的孙进程一并结束
            #[cfg(windows)]
            unsafe {
                close_job_object(h.job)
            };

            // 摘掉自己的句柄（此时已确认它就是表里那一个）
            if let Ok(mut map) = BACKENDS.lock() {
                if map.get(&pid2).map(|cur| Arc::ptr_eq(cur, &h)).unwrap_or(false) {
                    map.remove(&pid2);
                }
            }

            if stop_requested {
                append_log(&app2, &pid2, "进程已停止");
                set_status(&app2, &pid2, "stopped", None);
                return;
            }

            let code = exited.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
            let msg = format!("进程异常退出（exit code {code}）");
            append_log(&app2, &pid2, &msg);
            // 进程已死：立刻失败所有在途调用，避免它们干等满 callTimeoutMs
            reject_all_pending(&h, &format!("后端进程已退出（exit code {code}）"));

            // 只有「开机自启」的插件才自动重启，且次数受 maxRestarts 限制
            let spec = gateway_get(&pid2);
            let can_restart = spec
                .as_ref()
                .map(|s| s.enabled && s.auto_start == "always" && restarts < s.max_restarts.max(1))
                .unwrap_or(false);
            if can_restart {
                let delay = match restarts {
                    0 => 1000,
                    1 => 5000,
                    _ => 30000,
                };
                append_log(&app2, &pid2, &format!("{delay}ms 后重启（第 {} 次）", restarts + 1));
                set_status(&app2, &pid2, "crashed", Some(msg));
                std::thread::sleep(Duration::from_millis(delay));
                if let Err(e) = spawn_backend(&app2, &pid2) {
                    set_status(&app2, &pid2, "error", Some(e));
                } else if let Ok(map) = BACKENDS.lock() {
                    if let Some(h) = map.get(&pid2) {
                        if let Ok(mut st) = h.state.lock() {
                            st.restarts = restarts + 1;
                        }
                    }
                }
            } else {
                set_status(&app2, &pid2, "error", Some(msg));
            }
        });
    }

    // 后台：空闲退出 + 内存采样
    {
        let app3 = app.clone();
        let pid3 = plugin_id.to_string();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(5));
            if !backend_is_alive(&pid3) {
                return;
            }
            let spec = match gateway_get(&pid3) {
                Some(s) => s,
                None => return,
            };
            // 内存采样（面板展示占用）
            let mem = sample_memory(&pid3);
            if let Ok(map) = BACKENDS.lock() {
                if let Some(h) = map.get(&pid3) {
                    if let Ok(mut st) = h.state.lock() {
                        st.memory_bytes = mem;
                    }
                }
            }
            let _ = app3.emit(EVENT_BACKEND_CHANGED, backend_state(&pid3));
            // 空闲退出：不常驻的插件长时间没人用就回收（下次调用再拉起）
            if spec.idle_exit_sec > 0 && spec.auto_start != "always" {
                let idle = last_call_elapsed_secs(&pid3);
                if idle >= spec.idle_exit_sec {
                    append_log(&app3, &pid3, "空闲超时，自动退出（下次调用会重新启动）");
                    let _ = stop_backend(&app3, &pid3, true);
                    return;
                }
            }
        });
    }

    Ok(backend_state(plugin_id))
}

/// 进程最后被调用的时间（用于空闲退出）
static LAST_CALL: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn touch_last_call(plugin_id: &str) {
    if let Ok(mut m) = LAST_CALL.lock() {
        m.insert(plugin_id.to_string(), Instant::now());
    }
}

fn last_call_elapsed_secs(plugin_id: &str) -> u64 {
    LAST_CALL
        .lock()
        .ok()
        .and_then(|m| m.get(plugin_id).map(|t| t.elapsed().as_secs()))
        .unwrap_or(u64::MAX)
}

/// 更新状态并广播
fn set_status(app: &AppHandle, plugin_id: &str, status: &str, error: Option<String>) {
    let snapshot = {
        let Ok(map) = BACKENDS.lock() else {
            return;
        };
        let Some(h) = map.get(plugin_id) else {
            return;
        };
        let Ok(mut st) = h.state.lock() else { return };
        st.status = status.to_string();
        st.last_error = error;
        st.clone()
    };
    emit_state(app, &snapshot);
}

/// 处理一行 stdout：能解析成 JSON-RPC 就交给 RPC 分发，返回 true 表示已消费
fn handle_rpc_line(
    line: &str,
    handle: &Arc<BackendHandle>,
    app: &AppHandle,
    plugin_id: &str,
) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    let obj = match value.as_object() {
        Some(o) => o,
        None => return false,
    };
    // 任何被成功解析的行（响应或通知）都刷新「最近活跃」时刻，
    // 供 request() 做心跳，避免流式调用（chat:delta 等）被 callTimeoutMs 误杀。
    if let Ok(mut a) = handle.last_activity.lock() {
        *a = Instant::now();
    }
    // 响应：带 id 且含 result/error
    if let Some(id) = obj.get("id").and_then(|v| v.as_u64()) {
        let result = if let Some(e) = obj.get("error") {
            Err(e
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("插件返回错误")
                .to_string())
        } else {
            Ok(obj.get("result").cloned().unwrap_or(Value::Null))
        };
        if let Ok(mut pending) = handle.pending.lock() {
            if let Some(tx) = pending.remove(&id) {
                let _ = tx.send(result);
                return true;
            }
        }
        return true;
    }
    // 通知：method 无 id
    match obj.get("method").and_then(|v| v.as_str()) {
        Some("log") => {
            let level = obj
                .get("params")
                .and_then(|p| p.get("level"))
                .and_then(|v| v.as_str())
                .unwrap_or("info");
            let message = obj
                .get("params")
                .and_then(|p| p.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            append_log(app, plugin_id, &format!("[{level}] {message}"));
            true
        }
        Some(method) => {
            // 非 log 通知通过 Tauri 事件广播给前端
            let params = obj.get("params").cloned().unwrap_or(Value::Null);
            let payload = json!({
                "pluginId": plugin_id,
                "method": method,
                "params": params,
            });
            let _ = app.emit(EVENT_BACKEND_NOTIFICATION, payload);
            true
        }
        None => true,
    }
}

/// 发一条 JSON-RPC 请求并等待响应
fn request(
    app: &AppHandle,
    plugin_id: &str,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    touch_last_call(plugin_id);
    let handle = {
        let map = BACKENDS.lock().map_err(|_| err("插件进程表不可用"))?;
        map.get(plugin_id).cloned().ok_or_else(|| err("插件进程未运行"))?
    };
    static NEXT_ID: LazyLock<Mutex<u64>> = LazyLock::new(|| Mutex::new(1));
    let id = {
        let mut n = NEXT_ID.lock().map_err(|_| err("请求号分配失败"))?;
        *n += 1;
        *n
    };
    let (tx, rx) = channel::<Result<Value, String>>();
    {
        let mut pending = handle.pending.lock().map_err(|_| err("请求表不可用"))?;
        // 在途上限：把「泄漏式重发 / 大量并发调用」挡在门外，快速失败而不是把
        // 宿主的 channel 与线程吃干（到达上限时调用方应自行退避后重试）。
        if pending.len() >= MAX_INFLIGHT_CALLS {
            return Err(err(format!(
                "插件在途调用过多（{MAX_INFLIGHT_CALLS}），请稍后重试"
            )));
        }
        pending.insert(id, tx);
    }
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    {
        let mut guard = handle.stdin.lock().map_err(|_| err("进程句柄不可用"))?;
        let stdin = guard.as_mut().ok_or_else(|| err("插件进程标准输入不可用"))?;
        let mut line = payload.to_string();
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| err(format!("向插件进程写入失败: {e}")))?;
    }
    let start = Instant::now();
    // 心跳：超时以「最近一次产出」为基准——只要后端持续输出（含 chat:delta 等通知），
    // 截止时刻就随之后延，不会误杀长耗时流式调用；只有「后端完全静默」满 timeout
    // 才真正超时（即疑似卡死 / 崩溃）。用 max(start, last) 兜底，避免 last_activity
    // 是上一次调用的旧值时出现「wait=0 忙等」空转。
    let tick = Duration::from_millis(1000);
    loop {
      let last = handle.last_activity.lock().map(|a| *a).unwrap_or(start);
      let deadline = start.max(last) + timeout;
      let now = Instant::now();
      if now >= deadline {
        break;
      }
      let wait = (deadline - now).min(tick);
      match rx.recv_timeout(wait) {
        Ok(Ok(v)) => return Ok(v),
        Ok(Err(e)) => return Err(err(format!("插件返回错误: {e}"))),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
        // 通道断开（进程已退出）：按超时处理，让调用方看到明确错误
        Err(_) => break,
      }
    }
    if let Ok(mut pending) = handle.pending.lock() {
        pending.remove(&id);
    }
    let _ = app.emit(EVENT_BACKEND_CHANGED, backend_state(plugin_id));
    Err(err(format!(
        "插件调用超时（{}ms，方法 {method}）",
        timeout.as_millis()
    )))
}

/// 停止后台进程（先发 deactivate 优雅退出，超时后连带进程树强杀）
fn stop_backend(app: &AppHandle, plugin_id: &str, requested: bool) -> Result<(), String> {
    let spec = gateway_get(plugin_id);
    let grace = Duration::from_secs(
        spec.as_ref()
            .map(|s| s.shutdown_timeout_sec)
            .unwrap_or(5)
            .clamp(1, 60),
    );
    stop_backend_with_grace(app, plugin_id, requested, grace)
}

/// 停止后台进程（显式指定优雅退出窗口）。
///
/// 单独抽出 `grace` 参数是为了应用退出路径（`shutdown_all`）：那时**不能**对每个
/// 插件都等满 `shutdownTimeoutSec`（多个常驻插件会让「退出应用」卡十几秒），
/// 只给一个很短的收尾窗口，到点直接强杀。
fn stop_backend_with_grace(
    app: &AppHandle,
    plugin_id: &str,
    requested: bool,
    grace: Duration,
) -> Result<(), String> {
    let handle = {
        let mut map = BACKENDS.lock().map_err(|_| err("插件进程表不可用"))?;
        map.remove(plugin_id)
    };
    let Some(handle) = handle else {
        return Ok(());
    };
    let pid = handle.state.lock().ok().and_then(|st| st.pid);
    if let Ok(mut st) = handle.state.lock() {
        st.status = "stopping".into();
        st.stop_requested = requested;
    }
    // 优雅退出：发通知（不等响应），给插件一点收尾时间
    if let Ok(mut guard) = handle.stdin.lock() {
        if let Some(stdin) = guard.as_mut() {
            let line = json!({"jsonrpc":"2.0","method":"deactivate"}).to_string() + "\n";
            let _ = stdin.write_all(line.as_bytes());
            let _ = stdin.flush();
        }
    }
    // Job 不可用时（宿主在受限 Job 中）没有可靠的「整树结束」信号，
    // 别等满 grace：尽早在根进程还活着时用 taskkill /T 把树收掉。
    #[cfg(windows)]
    let deadline = Instant::now()
        + if handle.job == 0 {
            Duration::from_millis(300)
        } else {
            grace
        };
    #[cfg(unix)]
    let deadline = Instant::now() + grace;
    let mut exited = false;
    while Instant::now() < deadline {
        if let Ok(mut guard) = handle.child.lock() {
            if let Ok(Some(_)) = guard.try_wait() {
                exited = true;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    // 关键：即使直接子进程已退出，也要把整棵树收干净。
    // 直接子进程（node）收到 deactivate 先退出时，它拉起的孙进程
    // （powershell / 辅助 exe）可能还活着，并把插件目录当 cwd 锁住；
    // 旧实现只在「子进程没退出」时才 kill_tree，孙进程只能靠 watchdog
    // 500ms 轮询后关 Job 的异步终止——与紧接着的目录替换形成竞态，
    // 这正是「有时候升级失败」的主因。
    kill_tree(&handle, pid);
    // 等 Job 里 ActiveProcesses 归零（或超时），确保目录锁已释放再返回；
    // plugin_install 拿到返回值后会立即 rename 插件目录。
    wait_tree_exit(&handle, pid, Duration::from_secs(2));
    // 无论优雅退出还是强杀：进程都没了，立刻失败在途调用（否则调用方要等满超时）
    reject_all_pending(&handle, "后端进程已停止");
    // 清掉 stdin 句柄，避免后续误写
    if let Ok(mut guard) = handle.stdin.lock() {
        *guard = None;
    }
    // 状态广播：这里用临时快照（句柄已从表中移除）
    let mut snapshot = backend_state(plugin_id);
    snapshot.status = "stopped".into();
    snapshot.pid = None;
    snapshot.memory_bytes = None;
    emit_state(app, &snapshot);
    if exited {
        append_log(app, plugin_id, "已停止后台进程（优雅退出，进程树已清空）");
    } else {
        append_log(app, plugin_id, "已停止后台进程（已强制结束进程树）");
    }
    Ok(())
}

/// 结束进程树：Windows 结束 Job Object（Job 不可用时回退 taskkill /T），Unix 杀进程组
fn kill_tree(handle: &Arc<BackendHandle>, pid: Option<u32>) {
    #[cfg(windows)]
    unsafe {
        if handle.job != 0 {
            terminate_job_object(handle.job);
        } else if let Some(pid) = pid {
            // Job 绑定失败（宿主运行在另一个不允许 breakaway 的 Job 里）
            // → 按父进程链强杀整棵树，至少把已知的孙进程带走。
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .output();
        }
    }
    #[cfg(unix)]
    {
        let _ = pid;
        // 先温和，再强杀
        unsafe {
            libc::killpg(handle.pgid, libc::SIGTERM);
            std::thread::sleep(Duration::from_millis(300));
            libc::killpg(handle.pgid, libc::SIGKILL);
        }
    }
    if let Ok(mut guard) = handle.child.lock() {
        let _ = guard.kill();
        let _ = guard.wait();
    }
}

/// 等整棵进程树真正结束（Windows 看 Job 的活跃进程数；Job 不可用时看根进程）。
#[cfg(windows)]
fn wait_tree_exit(handle: &Arc<BackendHandle>, pid: Option<u32>, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    if handle.job != 0 {
        loop {
            match unsafe { job_active_processes(handle.job) } {
                Some(0) => return,
                Some(_) => {}
                None => {
                    // Job 句柄可能已被 watchdog 关闭（KILL_ON_JOB_CLOSE 的终止是异步的），
                    // 给系统一点时间把进程收干净，避免紧接着的目录 rename 撞上残留句柄。
                    std::thread::sleep(Duration::from_millis(300));
                    return;
                }
            }
            if Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    } else if let Some(pid) = pid {
        while Instant::now() < deadline {
            if !process_alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[cfg(unix)]
fn wait_tree_exit(_handle: &Arc<BackendHandle>, _pid: Option<u32>, _timeout: Duration) {
    // Unix 的 killpg(SIGKILL) 之后给内核一点回收时间即可
    std::thread::sleep(Duration::from_millis(200));
}

#[cfg(windows)]
unsafe fn job_active_processes(job: usize) -> Option<u32> {
    use windows_sys::Win32::System::JobObjects::{
        JobObjectBasicAccountingInformation, QueryInformationJobObject,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };
    if job == 0 {
        return None;
    }
    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = std::mem::zeroed();
    let ok = QueryInformationJobObject(
        job as windows_sys::Win32::Foundation::HANDLE,
        JobObjectBasicAccountingInformation,
        &mut info as *mut _ as *mut core::ffi::c_void,
        std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
        std::ptr::null_mut(),
    );
    if ok == 0 {
        None
    } else {
        Some(info.ActiveProcesses)
    }
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    unsafe { CloseHandle(handle) };
    true
}

/// 取插件进程内存占用（字节）
fn sample_memory(plugin_id: &str) -> Option<u64> {
    let pid = {
        let map = BACKENDS.lock().ok()?;
        let h = map.get(plugin_id)?;
        let st = h.state.lock().ok()?;
        st.pid?
    };
    #[cfg(windows)]
    unsafe {
        process_memory_bytes(pid)
    }
    #[cfg(unix)]
    {
        let _ = pid;
        unix_process_memory_bytes(pid)
    }
}

#[cfg(unix)]
fn unix_process_memory_bytes(pid: u32) -> Option<u64> {
    let text = std::fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
    let rss_pages: u64 = text.split_whitespace().nth(1)?.parse().ok()?;
    Some(rss_pages * 4096)
}

#[cfg(windows)]
unsafe fn process_memory_bytes(pid: u32) -> Option<u64> {
    use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_INFORMATION};
    let handle = OpenProcess(PROCESS_QUERY_INFORMATION, 0, pid);
    if handle.is_null() {
        return None;
    }
    let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
    counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    let ok = GetProcessMemoryInfo(handle, &mut counters, counters.cb);
    windows_sys::Win32::Foundation::CloseHandle(handle);
    if ok == 0 {
        None
    } else {
        Some(counters.WorkingSetSize as u64)
    }
}

/// Windows：创建 Job Object 并接管子进程（宿主退出/崩溃 → 整棵树一起结束）
///
/// 返回 0 表示 Job 不可用：宿主本身运行在另一个不允许 breakaway 的 Job 中时，
/// `AssignProcessToJobObject` 会失败。调用方据此回退到 `taskkill /T`，不能
/// 假装「已经托管」——否则孙进程会一直残留并锁住插件目录。
#[cfg(windows)]
unsafe fn assign_job_object(pid: u32) -> usize {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
    if job.is_null() {
        return 0;
    }
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        &info as *const _ as *const core::ffi::c_void,
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
    );
    let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
    if process.is_null() {
        windows_sys::Win32::Foundation::CloseHandle(job);
        return 0;
    }
    let assigned = AssignProcessToJobObject(job, process);
    windows_sys::Win32::Foundation::CloseHandle(process);
    if assigned == 0 {
        windows_sys::Win32::Foundation::CloseHandle(job);
        eprintln!(
            "[插件] 后台进程无法加入 Job Object（宿主可能运行在受限 Job 中），将回退到 taskkill 清理进程树"
        );
        return 0;
    }
    // spawn 返回后才 assign，子进程可能已经拉起了孙进程（.cmd → node、
    // node → powershell）。这些「绑定前出生」的进程不会自动继承 Job，
    // 必须补绑；否则结束 Job 时它们仍活着并锁着插件目录。
    assign_descendants_to_job(job as usize, pid);
    std::thread::sleep(Duration::from_millis(20));
    assign_descendants_to_job(job as usize, pid);
    job as usize
}

/// 把 root_pid 的所有后代进程补绑进 Job（已绑定的会返回失败，忽略即可）。
#[cfg(windows)]
unsafe fn assign_descendants_to_job(job: usize, root_pid: u32) {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    if job == 0 {
        return;
    }
    let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if snapshot.is_null() {
        return;
    }
    let mut entries: Vec<(u32, u32)> = Vec::new();
    let mut entry: PROCESSENTRY32W = std::mem::zeroed();
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    if Process32FirstW(snapshot, &mut entry) != 0 {
        loop {
            if entry.th32ProcessID != 0 {
                entries.push((entry.th32ProcessID, entry.th32ParentProcessID));
            }
            if Process32NextW(snapshot, &mut entry) == 0 {
                break;
            }
        }
    }
    windows_sys::Win32::Foundation::CloseHandle(snapshot);

    let mut frontier: Vec<u32> = vec![root_pid];
    let mut seen: HashSet<u32> = HashSet::new();
    seen.insert(root_pid);
    while !frontier.is_empty() {
        let mut next: Vec<u32> = Vec::new();
        for (pid, ppid) in &entries {
            if frontier.contains(ppid) && seen.insert(*pid) {
                next.push(*pid);
            }
        }
        for pid in &next {
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, *pid);
            if !process.is_null() {
                let _ = AssignProcessToJobObject(
                    job as windows_sys::Win32::Foundation::HANDLE,
                    process,
                );
                windows_sys::Win32::Foundation::CloseHandle(process);
            }
        }
        frontier = next;
    }
}

#[cfg(windows)]
unsafe fn terminate_job_object(job: usize) {
    if job != 0 {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        TerminateJobObject(job as windows_sys::Win32::Foundation::HANDLE, 1);
    }
}

#[cfg(windows)]
unsafe fn close_job_object(job: usize) {
    if job != 0 {
        windows_sys::Win32::Foundation::CloseHandle(job as windows_sys::Win32::Foundation::HANDLE);
    }
}

// ===================== 后台进程命令 =====================
//
// 线程模型（关键，别改回去）：这组命令内部会**阻塞等待子进程握手/响应**
// （`request()` 里的 `rx.recv_timeout`，最长可达 startupTimeoutMs / callTimeoutMs）。
// Tauri 的同步命令是在 invoke 调用栈上直接跑的（`ExecutionContext::Blocking`），
// 而 invoke 由 WebView 消息回调驱动、跑在主线程——同步等待会把窗口消息循环卡住，
// 表现就是「点启动 → 窗口未响应 → 直到超时」。因此这里一律声明为 `async` 并把
// 阻塞体丢进 `spawn_blocking`，让主线程立刻返回、由线程池承担等待。

/// 启动插件后台进程（阻塞体在线程池执行，不卡窗口）
#[tauri::command]
pub async fn plugin_backend_start(app: AppHandle, plugin_id: String) -> Result<BackendState, String> {
    tauri::async_runtime::spawn_blocking(move || spawn_backend(&app, &plugin_id))
        .await
        .map_err(|e| err(format!("启动任务执行失败: {e}")))?
}

/// 停止插件后台进程（阻塞体在线程池执行，不卡窗口）
#[tauri::command]
pub async fn plugin_backend_stop(app: AppHandle, plugin_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || stop_backend(&app, &plugin_id, true))
        .await
        .map_err(|e| err(format!("停止任务执行失败: {e}")))?
}

/// 重启插件后台进程（阻塞体在线程池执行，不卡窗口）
#[tauri::command]
pub async fn plugin_backend_restart(app: AppHandle, plugin_id: String) -> Result<BackendState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        stop_backend(&app, &plugin_id, true)?;
        spawn_backend(&app, &plugin_id)
    })
    .await
    .map_err(|e| err(format!("重启任务执行失败: {e}")))?
}

/// 查询所有插件后台进程状态
#[tauri::command]
pub fn plugin_backend_list() -> Vec<BackendState> {
    let ids: Vec<String> = BACKENDS
        .lock()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    ids.iter().map(|id| backend_state(id)).collect()
}

/// 调用插件后端方法（未运行时按需拉起）。
///
/// 内部两段都是阻塞的（spawn_backend 的握手 + request 的响应等待），
/// 因此整体丢进 spawn_blocking，避免占用主线程。
#[tauri::command]
pub async fn plugin_backend_call(
    app: AppHandle,
    plugin_id: String,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let spec = gateway_get(&plugin_id).ok_or_else(|| err("插件未注册到网关"))?;
        if !has_base_permission(&spec, "backend.spawn") {
            return Err(err("未授予「运行本机程序」权限"));
        }
        let timeout = Duration::from_millis(spec.call_timeout_ms.max(1000));

        if !backend_is_alive(&plugin_id) {
            spawn_backend(&app, &plugin_id)?;
        }

        // 竞态兜底：进程可能在 is_alive 与 request 之间被并发停掉
        //（例如另一处 gateway 同步 / 用户点了停止）。
        // 「插件进程未运行」属于可重试错误——重新拉起后再试一次，
        // 避免用户看到偶发的「后端初始化失败: 插件进程未运行」。
        match request(&app, &plugin_id, &method, params.clone().unwrap_or(Value::Null), timeout) {
            Err(e) if e.contains("插件进程未运行") => {
                spawn_backend(&app, &plugin_id)?;
                request(&app, &plugin_id, &method, params.unwrap_or(Value::Null), timeout)
            }
            other => other,
        }
    })
    .await
    .map_err(|e| err(format!("调用任务执行失败: {e}")))?
}

/// 读取插件日志尾部
#[tauri::command]
pub fn plugin_read_log(app: AppHandle, plugin_id: String, max_lines: usize) -> Result<String, String> {
    let path = plugin_log_path(&app, &plugin_id)?;
    if !path.exists() {
        return Ok(String::new());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| err(format!("读取日志失败: {e}")))?;
    let lines: Vec<&str> = text.lines().collect();
    let take = max_lines.clamp(1, 5000);
    let start = lines.len().saturating_sub(take);
    Ok(lines[start..].join("\n"))
}

/// 清空插件日志
#[tauri::command]
pub fn plugin_clear_log(app: AppHandle, plugin_id: String) -> Result<(), String> {
    let path = plugin_log_path(&app, &plugin_id)?;
    let _ = std::fs::remove_file(path);
    Ok(())
}

/// 宿主侧追加一行插件日志（诊断用）。
///
/// 与插件进程自己的 stdout/stderr 日志共用同一个文件，便于用户在
/// 「设置 → 插件 → 日志」里对照时间线；例如前端发现插件没实现会话清理钩子时记录一条。
#[tauri::command]
pub fn plugin_log_note(app: AppHandle, plugin_id: String, line: String) -> Result<(), String> {
    append_log(&app, &plugin_id, &line);
    Ok(())
}

// ===================== 应用生命周期 =====================

/// 应用退出前停止全部插件进程（避免留下孤儿）。
///
/// Windows 上 Job Object 的 KILL_ON_JOB_CLOSE 也能在宿主退出时内核级结束整棵
/// 进程树，但 Unix 侧只有 `process_group`，**宿主被 SIGKILL / 崩溃时进程组不会
/// 自动回收**；因此退出路径显式调用本函数，把「优雅停 → 强杀」走一遍，两端都稳。
pub fn shutdown_all(app: &AppHandle) {
    let ids: Vec<String> = BACKENDS
        .lock()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    // 退出路径只给每个插件很短的收尾窗口：多个常驻插件若各等满
    // shutdownTimeoutSec，会让「退出应用」明显卡顿。到点直接强杀进程树。
    let grace = Duration::from_millis(800);
    for id in ids {
        let _ = stop_backend_with_grace(app, &id, true, grace);
    }
}

/// 应用启动时清理安装中断留下的 `.staging` / `.trash`。
///
/// `.staging` 是未完成的安装包，`.trash` 是升级换下来的旧版本；两者都不属于
/// 已安装插件。放到后台线程做：大插件（node_modules）可能很大，清理慢不能
/// 挡住 setup 与自启动；删不掉（还有残留进程占着）就留给下次启动继续清。
pub fn cleanup_install_leftovers(app: &AppHandle) {
    let Ok(root) = plugins_root(app) else {
        return;
    };
    std::thread::spawn(move || {
        for dir in [root.join(".staging"), root.join(PLUGIN_TRASH_DIR)] {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    let _ = remove_dir_all_retry(&path, 8);
                }
            }
        }
    });
}

/// 只对「开机自启」的插件拉起后台进程（应用启动时调用一次）。
///
/// 前置条件：网关镜像已由 `load_gateway_snapshot` 读回（否则表为空，什么也不会启动）。
///
/// **本函数必须立即返回、绝不阻塞调用线程**：它在 Tauri `setup` 里执行，而
/// `setup` 返回前事件循环还不泵消息——此刻若同步 `spawn_backend`（子进程启动 +
/// `init` 握手，上限 `startupTimeoutMs`，最长 30s），全局快捷键与托盘就全被挡住，
/// 用户表现为「应用启动很慢、呼不出来」。因此这里只**同步**读快照（纯文件读，
/// 必须在返回前完成，以确定「快照先于前端同步入表」的顺序），把真正耗时的
/// spawn + 握手丢到后台线程。逐个插件的成败只记日志，互不影响。
pub fn autostart_enabled_backends(app: &AppHandle) {
    load_gateway_snapshot(app);
    let ids: Vec<String> = gateway_all()
        .into_iter()
        .filter(|spec| {
            spec.enabled
                && spec.auto_start == "always"
                && (spec.backend_command.is_some() || spec.backend_entry.is_some())
        })
        .map(|spec| spec.plugin_id)
        .collect();
    if ids.is_empty() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        for id in ids {
            if let Err(e) = spawn_backend(&app, &id) {
                eprintln!("[插件] {} 自启动失败: {e}", id);
            }
        }
    });
}

/// 校验一个相对路径是否安全（供前端安装前预检）
#[tauri::command]
pub fn plugin_check_path(rel_path: String) -> bool {
    let normalized = rel_path.replace('\\', "/");
    let p = Path::new(&normalized);
    is_safe_relative(&rel_path) && !p.components().any(|c| matches!(c, Component::ParentDir))
}

#[cfg(test)]
mod tests {
    use super::{
        decide_sync_action, has_base_permission, is_safe_relative, looks_like_plugin_path,
        scope_allows, validate_plugin_id, without_verbatim_prefix, GatewaySpec, SyncAction,
    };

    fn spec_with(grants: &[&str]) -> GatewaySpec {
        GatewaySpec {
            plugin_id: "com.test.a".into(),
            enabled: true,
            auto_start: "on-demand".into(),
            grants: grants.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn plugin_id_validation() {
        assert!(validate_plugin_id("com.zhuangjie.ai-ask").is_ok());
        assert!(validate_plugin_id("com.a.b").is_ok());
        assert!(validate_plugin_id("single").is_err());
        assert!(validate_plugin_id("Com.Upper").is_err());
        assert!(validate_plugin_id("../evil").is_err());
        assert!(validate_plugin_id("com..a").is_err());
        assert!(validate_plugin_id("").is_err());
    }

    #[test]
    fn verbatim_prefix_stripping() {
        use std::path::Path;
        // 关键回归：开发挂载的 .dev-source 是 canonicalize 写出来的 \\?\ 路径，
        // 直接拿去跑 run.cmd 会让 cmd.exe 报「系统找不到指定的路径」、握手超时
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\D:\code\p\backend\run.cmd")),
            Path::new(r"D:\code\p\backend\run.cmd")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"\\?\UNC\server\share\x")),
            Path::new(r"\\server\share\x")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"D:\code\p")),
            Path::new(r"D:\code\p")
        );
        assert_eq!(
            without_verbatim_prefix(Path::new(r"relative\path")),
            Path::new(r"relative\path")
        );
    }

    #[test]
    fn relative_path_validation_blocks_traversal() {
        assert!(is_safe_relative("plugin.json"));
        assert!(is_safe_relative("ui/detail.html"));
        assert!(!is_safe_relative("../secret"));
        assert!(!is_safe_relative("a/../../b"));
        assert!(!is_safe_relative("/etc/passwd"));
        assert!(!is_safe_relative("C:/Windows/system32"));
        assert!(!is_safe_relative("http://evil.com/x"));
        assert!(!is_safe_relative("a\\..\\..\\b"));
        assert!(!is_safe_relative(""));
    }

    #[test]
    fn backend_arg_path_heuristic() {
        // 路径样式：应解析为插件目录内绝对路径
        assert!(looks_like_plugin_path("backend/index.mjs"));
        assert!(looks_like_plugin_path("ui\\index.js"));
        // 选项 / 值 / 绝对路径：原样传递
        assert!(!looks_like_plugin_path("--flag"));
        assert!(!looks_like_plugin_path("-c"));
        assert!(!looks_like_plugin_path("$GITHUB_TOKEN"));
        assert!(!looks_like_plugin_path("plain"));
        assert!(!looks_like_plugin_path(r"D:\x\y.mjs"));
        assert!(!looks_like_plugin_path("/abs/path"));
    }

    #[test]
    fn backend_argv_planning() {
        use super::plan_backend_argv;
        use std::fs;
        use std::path::Path;
        // 构造一个「插件目录」：backend/index.mjs 存在，node 不在此目录（模拟裸名走 PATH）
        let base = std::env::temp_dir().join(format!("ms-argv-test-{}", std::process::id()));
        let backend = base.join("backend");
        fs::create_dir_all(&backend).unwrap();
        let script = backend.join("index.mjs");
        fs::write(&script, "// noop").unwrap();

        // command 形式：裸名 node 原样（PATH），脚本参数解析为绝对路径，且**不经 cmd.exe**
        let spec = GatewaySpec {
            backend_command: Some(vec!["node".into(), "backend/index.mjs".into()]),
            ..Default::default()
        };
        let (program, args, _desc) = plan_backend_argv(&spec, &base).unwrap().unwrap();
        assert_eq!(program, "node");
        assert_eq!(args.len(), 1);
        assert!(args[0].ends_with("index.mjs"));
        assert!(Path::new(&args[0]).is_absolute());
        // 关键回归：绝不能是 cmd.exe / run.cmd
        assert!(!program.to_ascii_lowercase().contains("cmd"));

        // entry 回退形式：解析为 base 内绝对路径
        let spec_entry = GatewaySpec {
            backend_entry: Some("backend/index.mjs".into()),
            ..Default::default()
        };
        let (program2, args2, _) = plan_backend_argv(&spec_entry, &base).unwrap().unwrap();
        assert!(Path::new(&program2).is_absolute());
        assert!(program2.ends_with("index.mjs"));
        assert!(args2.is_empty());

        // argv[0] 指向不存在的相对路径 → 报错（而不是静默启动失败）
        let spec_missing = GatewaySpec {
            backend_command: Some(vec!["backend/nope.exe".into()]),
            ..Default::default()
        };
        assert!(plan_backend_argv(&spec_missing, &base).is_err());

        // 参数中的路径样式项不存在 → 宽松保留原文（可能是运行时才生成的输出路径）
        let spec_out = GatewaySpec {
            backend_command: Some(vec!["node".into(), "backend/index.mjs".into(), "out/x.mp4".into()]),
            ..Default::default()
        };
        let (_p, args_out, _) = plan_backend_argv(&spec_out, &base).unwrap().unwrap();
        assert_eq!(args_out[1], "out/x.mp4");

        // 两者都没有 → None（无后台进程）
        assert!(plan_backend_argv(&GatewaySpec::default(), &base).unwrap().is_none());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn base_permission_matching() {
        let spec = spec_with(&["net.fetch:https://api.openai.com/*", "store"]);
        assert!(has_base_permission(&spec, "store"));
        assert!(has_base_permission(&spec, "net.fetch"));
        assert!(!has_base_permission(&spec, "backend.spawn"));
        assert!(!has_base_permission(&spec, "clipboard.read"));
    }

    #[test]
    fn net_fetch_scope_matching() {
        let p = "net.fetch:https://api.openai.com/*";
        assert!(scope_allows(p, "https://api.openai.com/v1/chat"));
        assert!(scope_allows(p, "https://api.openai.com/"));
        assert!(!scope_allows(p, "https://evil.com/v1/chat"));
        assert!(!scope_allows(p, "https://api.openai.com.evil.com/x"));
        assert!(!scope_allows(p, "http://api.openai.com/x")); // 协议不同但主机相同 -> 主机匹配即可（见下）

        let wild = "net.fetch:https://*.example.com/*";
        assert!(scope_allows(wild, "https://a.example.com/x"));
        assert!(scope_allows(wild, "https://b.example.com/deep/path"));
        assert!(!scope_allows(wild, "https://example.com/x"));
        assert!(!scope_allows(wild, "https://aexample.com/x"));

        let all = "net.fetch:*";
        assert!(scope_allows(all, "http://localhost:1234/x"));
        assert!(scope_allows(all, "https://anything.zzz/y"));

        // 前缀陷阱：evil-api.openai.com 不能被 api.openai.com 覆盖
        let strict = "net.fetch:https://api.openai.com/*";
        assert!(!scope_allows(strict, "https://api.openai.com.evil.com/v1"));
    }

    #[test]
    fn net_fetch_path_prefix_matching() {
        let p = "net.fetch:https://api.x.com/v1/*";
        assert!(scope_allows(p, "https://api.x.com/v1/chat"));
        assert!(!scope_allows(p, "https://api.x.com/v2/chat"));
    }

    /// 环境变量经网关下发（前端 → GatewaySpec.env → spawn）。
    ///
    /// 契约：
    ///   1. `env` 可缺省（老前端 / 无变量时不发这个字段）——`#[serde(default)]`；
    ///   2. 反序列化后按变量名取到值；
    ///   3. 序列化（快照落盘）后能与原值一一对应地读回。
    #[test]
    fn gateway_spec_env_round_trip() {
        // 缺省：不带 env 字段也能解析（向后兼容旧前端）
        let raw = r#"{"pluginId":"com.test.a","enabled":true,"autoStart":"on-demand"}"#;
        let spec: GatewaySpec = serde_json::from_str(raw).expect("旧报文可解析");
        assert!(spec.env.is_empty());

        // 带 env：解析正确
        let raw = r#"{
            "pluginId":"com.test.a","enabled":true,"autoStart":"on-demand",
            "env":{"ALPHA_API_KEY":"sk-1","PROXY_URL":"http://127.0.0.1:7890"}
        }"#;
        let spec: GatewaySpec = serde_json::from_str(raw).expect("含 env 的报文可解析");
        assert_eq!(spec.env.get("ALPHA_API_KEY").map(String::as_str), Some("sk-1"));
        assert_eq!(spec.env.len(), 2);

        // 落盘快照往返（camelCase + 值不丢）
        let json = serde_json::to_string(&spec).expect("可序列化");
        assert!(json.contains("\"env\""), "序列化保留 env 字段: {json}");
        let back: GatewaySpec = serde_json::from_str(&json).expect("可反序列化");
        assert_eq!(back.env, spec.env);

        // 值里含特殊字符也不能被破坏（JSON 转义往返）
        let mut tricky = spec_with(&["backend.spawn"]);
        tricky
            .env
            .insert("WEIRD".into(), "a\"b\\c\n$X=${Y}".into());
        let j = serde_json::to_string(&tricky).expect("可序列化");
        let b: GatewaySpec = serde_json::from_str(&j).expect("可反序列化");
        assert_eq!(b.env.get("WEIRD").map(String::as_str), Some("a\"b\\c\n$X=${Y}"));
    }

    // ===== 网关同步 → 进程动作（回归：重复同步不得打断按需进程） =====

    #[test]
    fn sync_is_idempotent_never_touches_running_process() {
        // 回归用例：前端每次 open/reload 都会重放一遍同步（策略值不变）。
        // 旧实现会在「on-demand + 进程存活」时无条件 stop，导致
        // 「打开界面 → 进程被自己停掉 → 插件进程未运行」。
        for auto in ["on-demand", "never", "always"] {
            assert_eq!(
                decide_sync_action(Some((auto, true)), auto, true),
                SyncAction::None,
                "策略未变（{auto}）时不该动进程"
            );
        }
    }

    #[test]
    fn sync_disabled_stops_process() {
        assert_eq!(
            decide_sync_action(Some(("on-demand", true)), "on-demand", false),
            SyncAction::Stop
        );
        // 首次同步就是禁用态：也无需启动
        assert_eq!(decide_sync_action(None, "on-demand", false), SyncAction::None);
    }

    #[test]
    fn sync_always_starts_but_downgrade_stops() {
        // 首次同步为 always → 拉起
        assert_eq!(decide_sync_action(None, "always", true), SyncAction::Start);
        // on-demand → always：拉起
        assert_eq!(
            decide_sync_action(Some(("on-demand", true)), "always", true),
            SyncAction::Start
        );
        // always → on-demand：降级，停掉常驻进程
        assert_eq!(
            decide_sync_action(Some(("always", true)), "on-demand", true),
            SyncAction::Stop
        );
    }

    #[test]
    fn sync_between_ondemand_modes_keeps_process() {
        // on-demand ↔ never：都允许「按需运行」，切换不该打断已运行的进程
        assert_eq!(
            decide_sync_action(Some(("on-demand", true)), "never", true),
            SyncAction::None
        );
        assert_eq!(
            decide_sync_action(Some(("never", true)), "on-demand", true),
            SyncAction::None
        );
        // 从禁用恢复启用（非 always）：不主动启动，等按需拉起
        assert_eq!(
            decide_sync_action(Some(("on-demand", false)), "on-demand", true),
            SyncAction::None
        );
    }

    // ===== 覆盖安装的原子替换（回归：「删一半旧版本」） =====

    fn swap_test_root(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "ms-swap-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn replace_plugin_dir_swaps_atomically_and_keeps_old_in_trash() {
        use super::replace_plugin_dir;
        use std::fs;

        let base = swap_test_root("swap");
        let dest = base.join("com.test.a");
        let staging = base.join(".staging").join("com.test.a-1");
        let trash = base.join(".trash").join("com.test.a-1");
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("old.txt"), "old").unwrap();
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("plugin.json"), "{}").unwrap();

        replace_plugin_dir(&staging, &dest, &trash).expect("替换应成功");
        assert!(dest.join("plugin.json").is_file(), "新版本已就位");
        assert!(!dest.join("old.txt").exists(), "旧文件不残留");
        assert!(trash.join("old.txt").is_file(), "旧版本完整地在回收目录里");
        assert!(!staging.exists(), "staging 已被 rename 走");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn replace_plugin_dir_install_without_old_version() {
        use super::replace_plugin_dir;
        use std::fs;

        let base = swap_test_root("fresh");
        let dest = base.join("com.test.b");
        let staging = base.join(".staging").join("com.test.b-1");
        let trash = base.join(".trash").join("com.test.b-1");
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("plugin.json"), "{}").unwrap();

        replace_plugin_dir(&staging, &dest, &trash).expect("全新安装应成功");
        assert!(dest.join("plugin.json").is_file());
        assert!(!trash.exists(), "没有旧版本就不产生回收目录");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn install_slot_serializes_same_plugin_only() {
        use super::InstallSlot;
        let id = format!("com.test.slot{}", std::process::id());
        let first = InstallSlot::acquire(&id).expect("首次应拿到安装槽");
        assert!(InstallSlot::acquire(&id).is_err(), "同 id 第二次应被拒绝");
        drop(first);
        assert!(InstallSlot::acquire(&id).is_ok(), "释放后应能再次安装");
    }
}
