//! 我的搜索桌面版 - Tauri 后端
//!
//! 功能：
//! - 全局快捷键（默认 Ctrl+Alt+S，可在设置中自定义）呼出/隐藏悬浮搜索窗
//! - 悬浮窗：无边框、置顶、随鼠标位置弹出、跳过任务栏、失焦自动隐藏
//! - 系统托盘：显示/隐藏、设置、清理缓存、退出
//! - HTTP 代理（http_get）：订阅拉取绕开 CORS，内置多级回退
//!   jsDelivr CDN(优先，国内可达) → raw.githubusercontent.com(直连兜底) → GitHub API
//! - 通用 HTTP 代理（http_request）：供订阅管理窗口的 TisHub 市场使用
//!   （GET 搜索/列表，POST 提交 issues，可携带 GitHub Token）
//! - WebView 数据目录固定化：保证 localStorage（订阅/历史/权重）持久化
//! - 订阅/配置存储（JSON 文件，基于 tauri-plugin-store）

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_autostart::{AutoLaunchManager, ManagerExt as AutostartManagerExt};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_store::StoreExt;

// Alt+点击带入是 Windows 资源管理器专属功能（低级鼠标钩子 + UIA/COM 解析），
// 整个模块只依赖 Windows API，故按平台整体编入/剔除。
#[cfg(windows)]
mod alt_click;
/// 非 Windows：同名的空实现，让 lib.rs 的调用点保持平台无关。
/// 功能在 Windows 之外不存在，故 `is_enabled` 恒为 false。
#[cfg(not(windows))]
mod alt_click {
    /// Windows 之外没有该功能，恒为关闭。
    pub fn is_enabled() -> bool {
        false
    }
    /// 空实现（无可启用的钩子）。
    pub fn set_enabled(_enabled: bool) {}
    /// 空实现（无钩子可装）。
    pub fn install(_app: tauri::AppHandle) {}
}
mod attachments;
mod backup;
mod builtin;
mod clipboard_history;
mod cloud;
mod cloud_sync;
mod credential_store;
mod favicon;
mod file_assoc;
mod market;
mod mouse_gesture;
/// 「点窗口外就收起」的兜底：依赖全局低级鼠标钩子，只在 Windows 编译。
#[cfg(windows)]
mod outside_click;
/// 非 Windows：失焦事件足够可靠，无需兜底，保留同名空实现让调用点平台无关。
#[cfg(not(windows))]
mod outside_click {
    /// 空实现（没有低级鼠标钩子可消费）。
    pub fn spawn_watchdog(_app: tauri::AppHandle) {}
    /// 空实现（没有兜底线程可停）。
    pub fn stop_watchdog() {}
}
mod plugin_files;
mod plugin_host;
mod plugin_sync_store;
mod plugin_watch;
mod pin_image;
mod proxy_rules;
mod screenshot;
mod sync_service;
mod sync_state;
mod system_proxy;

/// 存储已下载的安装文件路径，供 open_installer 使用
struct DownloadedInstallerPath(Mutex<Option<String>>);

/// 全局快捷键组合：呼出/隐藏主窗口的**默认值**（用户可在「设置 → 快捷键设置」自定义，
/// 自定义值持久化在 settings.json，见 get_shortcut_bindings / set_shortcut_bindings）
const DEFAULT_TOGGLE_SHORTCUT: &str = "ctrl+alt+s";

/// 设置存储文件（tauri-plugin-store，位于应用数据目录）
const SETTINGS_STORE_FILE: &str = "settings.json";
/// 设置存储里「呼出/隐藏快捷键」的键名（**旧版单键格式**，仅用于迁移读取）
const SETTINGS_KEY_TOGGLE_SHORTCUT: &str = "toggle_shortcut";

/// 设置存储里「快捷键绑定列表」的键名（新版：每条 = 快捷键 + 作用类型 + 作用对象）
const SETTINGS_KEY_SHORTCUT_BINDINGS: &str = "shortcut_bindings";

/// 设置存储里「截图热键已被用户主动解绑」的键名。
///
/// 为什么要单独记一个标记：插件动作（截图 / 剪贴板历史）在**插件已安装**时
/// 会被宿主按清单声明自动注入一条默认热键（见 `reconcile_plugin_actions`）。
/// 但「列表里没有该动作的绑定」有两种含义——「从没配过」与「用户主动解绑了」。
/// 前者要注入，后者必须尊重，否则用户解绑后一重启它又回来，像个关不掉的开关。
const SETTINGS_KEY_SCREENSHOT_UNBOUND: &str = "screenshot_unbound";

/// 设置存储里「剪贴板历史热键已被用户主动解绑」的键名。
///
/// 与 `SETTINGS_KEY_SCREENSHOT_UNBOUND` 同理：自动注入必须能区分
/// 「从没配过」（要注入）与「用户主动解绑」（要尊重）。
const SETTINGS_KEY_CLIPBOARD_UNBOUND: &str = "clipboard_unbound";

/// 设置存储里「插件动作自动注入进列表」的记录键（JSON 对象：`action → bool`）。
///
/// 插件动作（截图 / 剪贴板历史这类宿主原生动作，以及 `plugin:<id>:<name>` 自定义
/// 动作）在对应插件**已安装**时会被宿主按清单声明自动注入一条默认热键。但
/// 「列表里没有该动作的绑定」有两种含义——「从没配过」与「用户主动解绑了」。
/// 前者要注入，后者必须尊重。本键用一个 map 统一记录所有插件动作的解绑意图，
/// 新增插件动作无需再加设置键（旧的 `screenshot_unbound` / `clipboard_unbound`
/// 仍读取兼容，见 `is_plugin_action_unbound`）。
const SETTINGS_KEY_PLUGIN_ACTION_UNBOUND: &str = "plugin_action_unbound";

/// 快捷键作用类型：呼出/隐藏搜索窗（默认，仅允许一条）
const SHORTCUT_ACTION_TOGGLE_WINDOW: &str = "toggle-window";
/// 快捷键作用类型：直接打开某个插件（作用对象 = 插件 id）
const SHORTCUT_ACTION_OPEN_PLUGIN: &str = "open-plugin";
/// 快捷键作用类型：快速过滤（作用对象 = 常用头文本，如「百度翻译」；
/// 前端呼出后填入「常用头 + 二次搜索分隔符」并立即进入子搜索）
const SHORTCUT_ACTION_QUICK_FILTER: &str = "quick-filter";
/// 快捷键作用类型：快捷打开项（作用对象 = 匹配文本，如「百度翻译」；
/// 前端按文本精确匹配数据项并直接打开，等价于点击结果项）
const SHORTCUT_ACTION_QUICK_OPEN: &str = "quick-open";
/// 快捷键作用类型：快捷搜索（作用对象 = 搜索词，如「周报模板」；
/// 前端把文本填入搜索框并立即搜索、列出结果，**不自动打开任何项**——
/// 与「快捷打开项」只差最后一步「不打开」）
const SHORTCUT_ACTION_QUICK_SEARCH: &str = "quick-search";
/// 快捷键作用类型：截图（抓屏 + 全屏框选，无需作用对象）。
///
/// 这是**插件动作**：由「截图」插件在清单里用 `contributes.shortcut` 声明，
/// 只有该插件已安装时才在设置里出现（可用性计算在前端，见 `shortcut-actions.ts`）。
/// 执行器仍在宿主侧——抓屏与遮罩必须是独立原生窗口，插件详情视图（inlay）办不到，
/// 见 screenshot.rs。
const SHORTCUT_ACTION_SCREENSHOT: &str = "screenshot";

/// 快捷键作用类型：剪贴板历史（无需作用对象）。
///
/// 同样是**插件动作**（由「剪贴板历史」插件声明）。与截图不同，它**走前端**：
/// Rust 只负责把主窗口带到前台 + 广播事件（`EVENT_SHORTCUT_CLIPBOARD`），
/// 由前端打开插件 `com.mysearch.clipboard` 的详情视图（inlay 能在主 WebView 里开，
/// 无需独立窗口）。
const SHORTCUT_ACTION_CLIPBOARD: &str = "clipboard";

/// 快捷键作用类型：贴图（无需作用对象）。
///
/// 同样是**插件动作**（由「截图」插件声明第二个快捷键，默认 `ctrl+alt+p`）。与截图一样
/// **在 Rust 里就地完成**：读系统剪贴板位图 → 在光标处开无边框置顶小窗口（见
/// `pin_image.rs`）。首次升级若曾跑过旧版临时键位（`pin=ctrl+alt+v`、`clipboard=ctrl+alt+b`），
/// 由 `migrate_pin_shortcut` 一次性平滑迁回 `pin=ctrl+alt+p`、`clipboard=ctrl+alt+v`。
const SHORTCUT_ACTION_PIN: &str = "pin";

/// 快捷键（open-plugin）触发时向主窗口广播的事件名，payload = { pluginId }
const EVENT_SHORTCUT_OPEN_PLUGIN: &str = "my-search://shortcut-open-plugin";
/// 快捷键（quick-filter）触发时向主窗口广播的事件名，payload = { filter }
const EVENT_SHORTCUT_QUICK_FILTER: &str = "my-search://shortcut-quick-filter";
/// 快捷键（quick-open）触发时向主窗口广播的事件名，payload = { text }
const EVENT_SHORTCUT_QUICK_OPEN: &str = "my-search://shortcut-quick-open";
/// 快捷键（quick-search）触发时向主窗口广播的事件名，payload = { text }
const EVENT_SHORTCUT_QUICK_SEARCH: &str = "my-search://shortcut-quick-search";
/// 快捷键（clipboard）触发时向主窗口广播的事件名，payload = { pluginId }
/// （前端据此打开剪贴板历史插件的详情视图）
const EVENT_SHORTCUT_CLIPBOARD: &str = "my-search://shortcut-clipboard";
/// 快捷键（**插件自定义动作**）触发时向主窗口广播的事件名，
/// payload = { pluginId, action }（前端据此打开该插件视图并把 action 派发给插件脚本）。
///
/// 与 screenshot / clipboard 这类「宿主原生执行」的动作不同，录屏这类动作的
/// 执行逻辑在**插件自己**（后台 ffmpeg + 插件界面）里，宿主只负责：把主窗口带到
/// 前台 → 打开该插件视图 → 把 `action` 交给插件脚本（见前端
/// `ms.onShortcutAction`）。因此这里只广播 event，具体做什么由插件决定。
const EVENT_SHORTCUT_PLUGIN_ACTION: &str = "my-search://shortcut-plugin-action";

/// 资源管理器「Alt+点击文件」触发时向主窗口广播的事件名，
/// payload = { paths: string[] }（前端并入附件，与粘贴/拖入同管线）。
/// 必须在 show_main_window 的「窗口已显示」事件**之后**发出（见 alt_click.rs）。
///
/// 仅 Windows 有产生方（alt_click 整体按平台裁剪），故非 Windows 下一并省去，
/// 否则会是一条「常量未使用」告警。前端监听端不受影响：事件名是两边约定的字符串。
#[cfg(windows)]
const EVENT_ATTACH_PATHS: &str = "my-search://attach-paths";

/// 双击 `.mspp` 插件包（或把路径作为参数传给本程序）时广播的事件名，无 payload。
///
/// 前端（设置窗口）收到后调 `take_pending_plugin_open` **拉取**路径——事件只负责「叫醒」，
/// 真正的数据在幂等的拉取命令里。这样 setup 阶段的广播即使早于前端挂监听
/// 也不会丢（前端挂载时会主动拉一次，见 config/App.vue 的 handleExternalPluginOpen）。
const EVENT_OPEN_PLUGIN_PACKAGE: &str = "my-search://open-plugin-package";

/// 待处理的「打开插件包」路径（双击 .mspp 或命令行传入）。
///
/// 为什么用全局槽而不是直接随事件带 payload：双击可能发生在**进程启动阶段**
/// （WebView 还没加载完，监听尚未注册），也可能发生在**已有实例**上（单实例
/// 插件回调里）。两条路径都往这里放，前端通过幂等的 `take_pending_plugin_open`
/// 取走（取出即清空），因此不会重复弹窗，也不会丢事件。
static PENDING_PLUGIN_OPEN: Mutex<Option<String>> = Mutex::new(None);

/// 放入一个待打开的插件包路径（覆盖旧的：连续双击多个包时只处理最后一个，
/// 与资源管理器「打开」的实际语义一致——用户最后一次操作才是意图）。
fn set_pending_plugin_open(path: String) {
    if let Ok(mut guard) = PENDING_PLUGIN_OPEN.lock() {
        *guard = Some(path);
    }
}

/// 取出并清空待处理路径（幂等：重复调用第二次返回 None）
fn take_pending_plugin_open_inner() -> Option<String> {
    PENDING_PLUGIN_OPEN
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
}

/// 处理「用插件包启动/呼出」：置入待处理槽 → 打开配置窗口（插件面板）→ 广播叫醒事件。
///
/// 顺序要紧：先放数据再广播，否则前端可能在事件到达后立刻拉取而拉空。
fn open_plugin_package(app: &tauri::AppHandle, path: String) {
    set_pending_plugin_open(path);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        open_config_window(handle).await;
    });
    if let Err(e) = app.emit(EVENT_OPEN_PLUGIN_PACKAGE, ()) {
        eprintln!("广播插件包打开事件失败: {e}");
    }
}

/// 设置存储里「开机自启动」用户偏好的键名
const SETTINGS_KEY_AUTOSTART_ENABLED: &str = "autostart_enabled";
/// 「开机自启动」默认值：安装后随系统登录自动启动，常驻托盘随叫随到，
/// 用户可在「设置 → 常规设置」里关闭。
const DEFAULT_AUTOSTART_ENABLED: bool = true;

/// 设置存储里「Alt+点击文件快速带入」的键名（资源管理器/桌面中
/// 按住 Alt 点击文件 → 呼出搜索框并自动附加该文件）
const SETTINGS_KEY_ALT_CLICK: &str = "alt_click_attach";
/// 「Alt+点击文件快速带入」默认值（可在「设置 → 常规设置」关闭）
const DEFAULT_ALT_CLICK_ENABLED: bool = true;

/// 设置存储里「关联 .mspp 插件包」的键名（写 HKCU 文件关联，双击即安装）
const SETTINGS_KEY_FILE_ASSOC: &str = "file_assoc_mspp";
/// 「关联 .mspp 插件包」默认值（可在「设置 → 常规设置」关闭）
const DEFAULT_FILE_ASSOC_ENABLED: bool = true;

/// 程序化呼出后的「失焦抑制」截止时刻（毫秒级 UNix 时间戳，0 = 不抑制）。
///
/// 为什么需要：主窗口规则是**失焦即隐藏**。但 Alt+点击发生在资源管理器里——
/// 点击本身让资源管理器成为前台窗口，而我们随后 `show()`+`set_focus()` 时，
/// Windows 的前台锁定（foreground lock）常常不允许后台进程夺焦，于是窗口刚
/// 显示就收到 `Focused(false)`，被失焦规则立刻隐藏 => 表现为「点了没反应」。
///
/// 处理：程序化呼出（show_main_window）时登记一个短暂抑制窗口，期间的失焦
/// 事件一律忽略——把「呼出后立即被点击残留的失焦吃掉」与「用户主动点到别的
/// 窗口」区分开。抑制窗口过后，正常的失焦隐藏规则照旧。
static SUPPRESS_BLUR_UNTIL_MS: AtomicU64 = AtomicU64::new(0);

/// 失焦抑制时长：足够覆盖 show → 前台锁定抖动 → 用户看到窗口这一小段时间，
/// 又短到不会误挡用户真正的切换动作。
const BLUR_SUPPRESS_MS: u64 = 600;

/// 当前 UNIX 毫秒时间戳（取不到则 0）
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 是否处于「呼出后的失焦抑制期」。
///
/// 失焦隐藏（`WindowEvent::Focused(false)`）与「点窗口外就收起」的兜底
/// （见 `outside_click.rs`）是两条独立路径，但抑制期必须共用同一口径：
/// 程序化呼出（Alt+点击 / 设置里打开插件界面）后的夺焦抖动不能被当成
/// 「用户点了外面」，否则表现为「点了没反应」。
pub(crate) fn blur_hide_suppressed() -> bool {
    let until = SUPPRESS_BLUR_UNTIL_MS.load(Ordering::Relaxed);
    until != 0 && now_ms() < until
}

/// 本次会话是否已经应用过「开机自启动」偏好。
/// 注册表等系统级写操作只在首次运行时做一次，之后启动不再重复写。
static AUTOSTART_APPLIED: AtomicBool = AtomicBool::new(false);

/// 主题变更事件名（通知所有 WebView 窗口同步主题样式）
const EVENT_THEME_CHANGED: &str = "my-search://theme-changed";

/// 设置存储里「主题」的键名（存主题**偏好**："light" / "dark" / "system"。
/// 老版本写的是已解析的 light/dark，值域兼容，按偏好解析即可）。
const SETTINGS_KEY_THEME: &str = "theme";

/// 主题偏好：用户在设置里的三档选择。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ThemePref {
    Light,
    Dark,
    /// 跟随系统：原生层**不钉主题**（`set_theme(None)`），实时随系统变化
    System,
}

/// 当前主题状态（单锁原子读写，避免「偏好」与「解析值」分别更新产生竞态）。
///
/// 主题偏好存于 WebView 的 localStorage，Rust 进程读不到，由前端
/// `apply_app_theme` 上报**（偏好, 已解析深浅色）**两值：
/// - **偏好**决定原生层钉不钉主题：强制 light/dark → `set_theme(Some(..))` 钉住；
///   system → `set_theme(None)` 恢复实时跟随。钉住会经 tao → ThemeChanged → wry
///   把 WebView2 的 `PreferredColorScheme` 一并锁死（钉住期间 tao 还会忽略系统
///   主题变化）——system 模式若也钉，前端 `matchMedia` 读回的永远是钉住值，
///   形成「切回跟随系统后停留在旧颜色」的自锁闭环。
/// - **已解析值**仅供窗口底色铺底（防首帧闪白）：来自前端 `matchMedia`，与
///   WebView2 渲染同源；system 模式下 Rust 只能读注册表（非 Windows 读不到），
///   以上报值更准。两者为 None = 尚未上报。
struct ThemeState {
    pref: Option<ThemePref>,
    resolved_dark: Option<bool>,
}

static APP_THEME: Mutex<ThemeState> = Mutex::new(ThemeState {
    pref: None,
    resolved_dark: None,
});

/// 把主题字符串解析为**偏好**（仅接受 light / dark / system）
fn parse_theme_pref(theme: &str) -> Option<ThemePref> {
    match theme {
        "light" => Some(ThemePref::Light),
        "dark" => Some(ThemePref::Dark),
        "system" => Some(ThemePref::System),
        _ => None,
    }
}

/// 把**已解析**的深浅色字符串解析为 bool（仅接受 light / dark，拒绝 system——
/// 解析值必须是二选一，不能把 system 透到这里当颜色用）
fn parse_resolved(resolved: &str) -> Option<bool> {
    match resolved {
        "dark" => Some(true),
        "light" => Some(false),
        _ => None,
    }
}

/// 读取已落盘的主题偏好（冷启动 / 创建设置窗口时用于铺底）
fn read_theme_pref(app: &tauri::AppHandle) -> Option<ThemePref> {
    settings_store(app)
        .and_then(|store| store.get(SETTINGS_KEY_THEME))
        .and_then(|v| v.as_str().and_then(parse_theme_pref))
}

/// 把主题**偏好**写入 settings store（store 不可用时静默跳过，与自启动设置同款降级）
fn write_theme_pref(app: &tauri::AppHandle, pref: ThemePref) {
    let value = match pref {
        ThemePref::Light => "light",
        ThemePref::Dark => "dark",
        ThemePref::System => "system",
    };
    if let Some(store) = settings_store(app) {
        store.set(SETTINGS_KEY_THEME, serde_json::Value::String(value.to_string()));
        if let Err(e) = store.save() {
            eprintln!("保存主题设置失败: {e}");
        }
    }
}

/// 系统当前是否为深色（读注册表 AppsUseLightTheme，与 WebView2 的
/// `prefers-color-scheme` 同源）。仅在尚未收到前端上报时用作兜底。
#[cfg(windows)]
fn system_is_dark() -> bool {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            KEY_READ,
        )
        .ok()
        .and_then(|key| key.get_value::<u32, _>("AppsUseLightTheme").ok())
        .map(|light| light == 0)
        .unwrap_or(false)
}

/// 非 Windows 平台没有该注册表项：默认浅色（前端上报后即以上报值为准）
#[cfg(not(windows))]
fn system_is_dark() -> bool {
    false
}

/// 当前主题状态：偏好优先内存中前端上报值，其次落盘偏好，最后 system；
/// 解析值优先上报值（与 WebView2 渲染同源），否则按偏好现算。
fn current_theme(app: &tauri::AppHandle) -> (ThemePref, bool) {
    let state = APP_THEME
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let pref = state
        .pref
        .or_else(|| read_theme_pref(app))
        .unwrap_or(ThemePref::System);
    let resolved_dark = state.resolved_dark.unwrap_or_else(|| resolve_is_dark(pref));
    (pref, resolved_dark)
}

/// 偏好 → 深浅色：强制档直接取值；system 读注册表 AppsUseLightTheme
/// （与 WebView2 的 `prefers-color-scheme` 默认值同源）。用于铺底背景色
/// 与尚未收到前端上报时的兜底。
fn resolve_is_dark(pref: ThemePref) -> bool {
    match pref {
        ThemePref::Dark => true,
        ThemePref::Light => false,
        ThemePref::System => system_is_dark(),
    }
}

/// 偏好 → 原生窗口主题：None = 清掉钉住、实时跟随系统（**system 档专用**）
fn native_theme(pref: ThemePref) -> Option<tauri::Theme> {
    match pref {
        ThemePref::System => None,
        ThemePref::Dark => Some(tauri::Theme::Dark),
        ThemePref::Light => Some(tauri::Theme::Light),
    }
}

/// 把主题应用到**所有窗口**的原生层：原生框架主题（Windows 标题栏 DWM 深/浅色、
/// macOS 外观）+ WebView 底色。
/// - 强制 light/dark：`set_theme(Some(..))` 显式钉住（不依赖 OS 自动跟踪），
///   保证标题栏与页面内容始终同色。
/// - system：`set_theme(None)` **恢复实时跟随系统**。钉住期间 tao 会忽略系统
///   主题变化、并经 ThemeChanged → wry 把 WebView2 的 PreferredColorScheme 一并
///   锁死（前端 matchMedia 失灵，无法感知系统变化），因此 system 档绝不能钉。
fn apply_theme_to_windows(app: &tauri::AppHandle, pref: ThemePref, resolved_dark: bool) {
    use tauri::window::Color;

    let native = native_theme(pref);
    for (label, win) in app.webview_windows() {
        let _ = win.set_theme(native);
        // 浅色下各窗口底色不同：主窗口底 = 外框色，设置窗口是 --surface #f5f6f8
        //
        // 主窗口为什么用外框色而不是白/面板色：非整数设备像素的缩放（120%/130%）
        // 下窗口物理宽高 ÷ 缩放系数是小数，WebView2 的视口只能取整数 DIP，贴右/
        // 下窗口缘就会剩下 < 1 设备像素的窗口底色；同时边框在贴缘一侧会被向内取整。
        // 这半像素若填白/面板色，视觉上就是「右边、下边比左边、上边细一截」。
        // 填成外框色（浅色 #cecece / 深色 #525760）后，它与边框连成一片，
        // 四边在任何缩放下看起来都是等厚的。
        let background = if label == "main" {
            if resolved_dark {
                Color(82, 87, 96, 255) // #525760 —— 深色外框色
            } else {
                Color(206, 206, 206, 255) // #cecece —— 浅色外框色
            }
        } else if resolved_dark {
            Color(31, 33, 37, 255) // #1f2125 —— 与深色主题 --surface 一致
        } else {
            Color(245, 246, 248, 255) // #f5f6f8 —— 与浅色主题 --surface 一致
        };
        let _ = win.set_background_color(Some(background));
    }
}

/// 应用主题（前端上报**（偏好, 已解析深浅色）**）到原生层，并广播 CSS 同步事件。
///
/// - `theme`：主题**偏好** "light" / "dark" / "system" —— 决定原生层钉不钉主题
///   （system → `set_theme(None)` 实时跟随，详见 `apply_theme_to_windows`）
/// - `resolved`：仅 "light" / "dark"（前端已按系统偏好解析）—— 只用于窗口底色铺底
/// - 记录到内存 + settings.json（供冷启动与创建设置窗口时铺底）
/// - 同步所有窗口的原生标题栏主题与 WebView 底色
/// - 广播 theme-changed 事件，让各窗口前端重新应用 CSS 类
///
/// 幂等保护：（偏好, 解析值）均未变时跳过 apply_theme_to_windows + emit
///（避免设置窗口初始化时 setThemeReporter → applyAppTheme 触发冗余的
/// set_background_color / set_theme / 事件广播，导致 WebView2 重绘闪烁）。
/// 仅偏好变化（如 light → system 而两档解析值相同）也必须执行——那正是
/// 「解钉」的时刻，漏掉便会停留在强制主题上。
#[tauri::command]
fn apply_app_theme(app: tauri::AppHandle, theme: String, resolved: String) -> Result<(), String> {
    let Some(pref) = parse_theme_pref(&theme) else {
        return Err(format!("无效主题: {theme}（仅接受 light / dark / system）"));
    };
    let Some(resolved_dark) = parse_resolved(&resolved) else {
        return Err(format!("无效解析主题: {resolved}（仅接受已解析的 light / dark）"));
    };
    // 在同一锁作用域下完成读旧值与写新值，避免并发竞态
    let unchanged = {
        let mut guard = APP_THEME
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let unchanged =
            guard.pref == Some(pref) && guard.resolved_dark == Some(resolved_dark);
        guard.pref = Some(pref);
        guard.resolved_dark = Some(resolved_dark);
        unchanged
    };
    write_theme_pref(&app, pref);
    // 主题未变：只更新持久化值，跳过重绘与广播（避免首帧闪烁/重绘循环）
    if unchanged {
        return Ok(());
    }
    apply_theme_to_windows(&app, pref, resolved_dark);
    app.emit(EVENT_THEME_CHANGED, ()).map_err(|e| e.to_string())?;
    Ok(())
}

/// 主窗口每次显示时向前端广播的事件名（前端据此清理残留状态）
const EVENT_MAIN_WINDOW_SHOWN: &str = "my-search://main-window-shown";

/// 主窗口**隐藏完成后**向前端广播的事件名。
///
/// 前端收到后在窗口不可见的状态下完成「下次呼出本来就要做」的复位（清输入、
/// 结果、附件、条带）。必须放在 `hide()` 之后发：提前发会让用户在窗口还看得见
/// 时看到内容被清空的一帧；放在呼出后做则会出现「先显示上一轮内容、再复位」。
const EVENT_MAIN_WINDOW_HIDDEN: &str = "my-search://main-window-hidden";

/// 搜索框（含边框）高度，与前端 BOX_HEIGHT 保持一致。
/// 隐藏窗口时把窗口收回到这个高度，避免下次呼出时残留上一次的高窗口（下面空一大块）。
/// 48 = 2(上边框)+44(#searchBox)+2(下边框)，缩放下取整对称、上下灰边等厚。
const COLLAPSED_WINDOW_HEIGHT: f64 = 48.0;

/// 「插件视图自定义窗口尺寸」的待应用值（逻辑像素：宽、高）。
///
/// ## 为什么需要它（消除「窗口先放大、内容再放大」）
///
/// 插件页允许用户拖右下角改整个主窗口的尺寸，并**按插件记忆**。隐藏时
/// `on_window_event` 会把窗口物理收回到 [`COLLAPSED_WINDOW_HEIGHT`]（48px），
/// 于是再次呼出必须把尺寸补回记忆值。旧实现是「先把窗口显示成 48px/屏幕分档宽，
/// 再由前端发一次 90ms 的窗口尺寸动画补回」——窗口（原生 set_size）先长满，
/// 内容（`height:100%` 的 WebView 视口）滞后到最后一帧才跟上，用户看到两次放大。
///
/// 修法：前端在**隐藏前**把该插件的尺寸登记到这里，`show_main_window` 在
/// `show()` **之前**就按它建好窗口（尺寸 + 完全居中定位）。呼出时窗口已是最终
/// 尺寸，前端不再产生任何 resize，也就不存在两条时间线。
///
/// 与 [`PENDING_PLUGIN_OPEN`] 同款「全局槽」模式：跨 WebView / 跨线程只靠这一个
/// 幂等登记点，前端负责在进入/退出插件视图、拖拽结束、双击还原时同步（见
/// 前端 `setMainWindowViewSize`）。
///
/// `None` 表示当前不处于「有自定义尺寸的插件视图」——呼出走常态路径
/// （屏幕分档宽 + 48px 高 + 顶部 22% 定位）。
static PENDING_PLUGIN_VIEW_SIZE: Mutex<Option<(f64, f64)>> = Mutex::new(None);

/// 校验并规整「插件视图自定义尺寸」：宽高都必须有限且为正，否则整体判为无效（None）。
///
/// 抽成纯函数便于单测（不触碰全局槽）：宁可退回常态呼出，也不给窗口喂非法尺寸。
fn sanitize_view_size(size: Option<(f64, f64)>) -> Option<(f64, f64)> {
    size.filter(|(w, h)| w.is_finite() && h.is_finite() && *w > 0.0 && *h > 0.0)
}

/// 登记 / 清除插件视图自定义尺寸（宽、高，逻辑像素）。
///
/// 宽高任一非有限或非正即整体清除：宁可退回常态呼出，也不给窗口喂非法尺寸。
fn set_pending_plugin_view_size(size: Option<(f64, f64)>) {
    if let Ok(mut guard) = PENDING_PLUGIN_VIEW_SIZE.lock() {
        *guard = sanitize_view_size(size);
    }
}

/// 读取当前登记的插件视图自定义尺寸（不取出，呼出可重复读）
fn pending_plugin_view_size() -> Option<(f64, f64)> {
    PENDING_PLUGIN_VIEW_SIZE
        .lock()
        .ok()
        .and_then(|guard| *guard)
}

// ===================== 窗口定位 =====================
/// 选择目标显示器：优先取鼠标所在屏幕（多显示器下更符合直觉），
/// 取不到时回退到窗口当前所在屏幕。
fn target_monitor(window: &tauri::WebviewWindow) -> Option<tauri::Monitor> {
    if let Ok(cursor) = window.cursor_position() {
        if let Ok(Some(monitor)) = window.monitor_from_point(cursor.x, cursor.y) {
            return Some(monitor);
        }
    }
    window.current_monitor().ok().flatten()
}

/// 将窗口移动到目标显示器的顶部居中位置（y 约为屏幕高度的 22%），
/// 与原版一致：呼出时显示在屏幕偏上的居中位置，而不是跟随鼠标。
///
/// `monitor`：由调用方选定并显式传入，避免此处再次查询（多显示器下鼠标可能
/// 已移动）导致「按 A 屏定宽、却按 B 屏居中」。
/// `logical_width`：即将设置的窗口逻辑宽度。显式传入而不用 `outer_size()` 回读，
/// 因为 Windows 上刚 `set_size` 后回读可能仍是旧尺寸（本项目曾因此出现首帧错位），
/// 会导致居中偏左/偏右。传入目标宽度后按显示器缩放换算成物理像素参与居中。
fn position_window_top_center(
    window: &tauri::WebviewWindow,
    monitor: &tauri::Monitor,
    logical_width: f64,
) {
    let screen = monitor.size();
    let origin = monitor.position();
    let scale = monitor.scale_factor();
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let win_w = (logical_width * scale).round().max(0.0) as u32;
    // 宽度未知时退回回读值，保证仍能居中
    let win_w = if win_w == 0 {
        window.outer_size().map(|s| s.width).unwrap_or(screen.width)
    } else {
        win_w
    };
    let win_h = window.outer_size().map(|s| s.height).unwrap_or(0);
    // 考虑显示器自身偏移，保证多显示器下也居中于所在屏幕
    let x = origin.x + ((screen.width.saturating_sub(win_w)) / 2) as i32;
    let y = origin.y
        + ((screen.height as f64 * 0.22) as u32).min(screen.height.saturating_sub(win_h)) as i32;
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

/// 计算「完全居中」时窗口相对显示器左上角的偏移（物理像素）。
///
/// 与 [`position_window_top_center`] 的差异只在**垂直方向**：
///   - top_center：`y = 屏高 × 0.22`（原版搜索窗口径：偏上），窗口高于屏幕时贴顶；
///   - full_center：`y = max(0, 屏高 − 窗高) / 2`（上下边距相等，真居中）。
///
/// 水平方向两者一致（严格居中）。窗口高于屏幕时余量为负，取 0 贴顶，
/// 避免把窗口推到屏幕上方之外（与 top_center 的 min 分支同款保护）。
///
/// 抽成纯函数（输入输出都是整数物理像素）便于单测覆盖边界，不依赖真实窗口。
fn full_center_offsets(screen_w: u32, screen_h: u32, win_w: u32, win_h: u32) -> (u32, u32) {
    let x = screen_w.saturating_sub(win_w) / 2;
    let y = screen_h.saturating_sub(win_h) / 2;
    (x, y)
}

/// 把窗口「完全居中」（上下左右都居中）于指定显示器。
///
/// 用途：插件视图呼出时，尺寸来自 [`PENDING_PLUGIN_VIEW_SIZE`]（用户拖出来的
/// 记忆尺寸），定位口径必须与前端 `centeredPosition(..., FULL_CENTER_RATIO)`
/// 一致——即**完全居中**，而不是常态搜索窗的「顶部 22%」。前端在打开插件后的
/// 重定位用的就是完全居中，若这里沿用 top_center 公式，呼出与打开会落在两个
/// 不同位置（`FULL_CENTER_RATIO = 0.5` 的「剩余空间×0.5」等价于真居中，
/// 但 `TOP_RATIO` 那套「屏高×0.22」不是）。
///
/// `logical_w` / `logical_h`：即将设置的窗口逻辑尺寸（高 DPI 下需按缩放换算成
/// 物理像素再参与居中，与 top_center 同款处理）。
fn position_window_full_center(
    window: &tauri::WebviewWindow,
    monitor: &tauri::Monitor,
    logical_w: f64,
    logical_h: f64,
) {
    let screen = monitor.size();
    let origin = monitor.position();
    let scale = monitor.scale_factor();
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let win_w = (logical_w * scale).round().max(0.0) as u32;
    let win_h = (logical_h * scale).round().max(0.0) as u32;
    let (dx, dy) = full_center_offsets(screen.width, screen.height, win_w, win_h);
    let _ = window.set_position(tauri::PhysicalPosition::new(
        origin.x + dx as i32,
        origin.y + dy as i32,
    ));
}

/// 显示主窗口（呼出）：先选定目标屏幕（鼠标所在屏，回退窗口当前屏），
/// 按该屏宽度比例定宽，再居中定位，最后显示并聚焦，最后广播「窗口已显示」事件。
///
/// 宽度与居中必须用同一块屏幕、且先定宽再定位，否则会按旧宽度居中而偏左/偏右
/// （多显示器下更明显）。
///
/// ## 插件视图：按登记尺寸建窗（消除「窗口先放大、内容再放大」）
///
/// 若前端登记过插件视图自定义尺寸（[`PENDING_PLUGIN_VIEW_SIZE`]，见其注释），
/// 这里就在 `show()` **之前**把窗口设成该尺寸并**完全居中**：呼出瞬间窗口已是
/// 最终尺寸，前端不再需要发尺寸动画去补，窗口与内容天然同帧，不会出现两次放大。
///
/// 未登记（常态搜索窗 / 插件未调过大小）时维持原逻辑：屏幕分档宽 + 48px 高 +
/// 顶部 22% 定位。尺寸合法性由登记侧 [`set_pending_plugin_view_size`] 保证。
fn show_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let pending = pending_plugin_view_size();
    if let Some(monitor) = target_monitor(&window) {
        match pending {
            Some((w, h)) => {
                // 插件自定义尺寸：直接建好 + 完全居中（与前端打开插件时的口径一致）
                let _ = window.set_size(tauri::LogicalSize::new(w, h));
                position_window_full_center(&window, &monitor, w, h);
            }
            None => {
                let width = target_window_width(&monitor);
                let height = snap_height_to_physical(COLLAPSED_WINDOW_HEIGHT, monitor.scale_factor());
                let _ = window.set_size(tauri::LogicalSize::new(width, height));
                position_window_top_center(&window, &monitor, width);
            }
        }
    } else if let Some((w, h)) = pending {
        // 取不到显示器也要用登记尺寸：宁可定位交给系统兜底，也别把高度丢掉
        let _ = window.set_size(tauri::LogicalSize::new(w, h));
        let _ = window.center();
    } else {
        collapse_main_window(&window);
        let _ = window.center();
    }
    let _ = window.show();
    let _ = window.set_focus();
    // 呼出后短时间内抑制「失焦即隐藏」：见 SUPPRESS_BLUR_UNTIL_MS 的说明。
    SUPPRESS_BLUR_UNTIL_MS.store(now_ms() + BLUR_SUPPRESS_MS, Ordering::Relaxed);
    // 强行带到前台：Alt+点击场景下点击已让资源管理器取得前台，单纯的
    // show()+set_focus() 会被 Windows 前台锁定拒绝（见 force_foreground 注释）。
    // 该绕过依赖 Win32（AttachThreadInput/SetForegroundWindow），仅 Windows 需要：
    // 其它平台没有前台锁定这套机制，show()+set_focus() 已经足够。
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        alt_click::force_foreground(windows::Win32::Foundation::HWND(hwnd.0 as *mut _));
    }
    // 通知前端：窗口重新显示。常态（非详情视图）的复位已在隐藏完成时做过
    //（见 EVENT_MAIN_WINDOW_HIDDEN），这里只是兜底：隐藏事件没赶上时前端才复位。
    // 详情视图仍在此刻「原样还原」（高度重新贴回内容）。
    let _ = app.emit(EVENT_MAIN_WINDOW_SHOWN, ());
}

/// 悬浮窗呼出/隐藏切换
fn toggle_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            // 与失焦隐藏共用一份实现：收起高度 + 隐藏 + 广播「已隐藏」（前端提前复位）
            collapse_and_hide(&window);
        } else {
            show_main_window(app);
        }
    }
}

/// 「打开插件」快捷键的落地：确保主窗口可见，然后广播插件 id 由前端打开插件视图。
///
/// 为什么由前端开：插件视图是 WebView 里的 DOM（详情视图容器），
/// Rust 侧只负责把窗口带到前台与投递事件；插件是否存在、是否启用、
/// 权限是否足够这些判断都在前端注册表侧完成（Rust 不持有注册表）。
fn open_plugin_by_shortcut(app: &tauri::AppHandle, plugin_id: &str) {
    if plugin_id.trim().is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            // 隐藏状态下按插件快捷键：先按呼出逻辑显示窗口（含窗口已显示事件的复位）
            show_main_window(app);
        } else {
            let _ = window.set_focus();
        }
    }
    let _ = app.emit(
        EVENT_SHORTCUT_OPEN_PLUGIN,
        serde_json::json!({ "pluginId": plugin_id }),
    );
}

/// 从设置窗口打开某插件的界面（插件面板的「从插件市场安装」按钮）。
///
/// 插件详情视图只存在于主搜索窗口的 WebView 里，因此这里：收起设置窗口 →
/// 走与全局快捷键**完全相同**的 `open_plugin_by_shortcut`（呼出主窗口 + 广播
/// open-plugin 事件）。插件是否存在 / 是否启用 / 有没有界面这些判断都在前端
/// 注册表侧完成（Rust 不持有注册表），这里只负责窗口编排。
///
/// 复用 `open_plugin_by_shortcut` 而不是自己 show+emit：它内部的 `show_main_window`
/// 会先广播「窗口已显示」（前端据此复位残留视图），之后才发 open-plugin 事件，
/// 顺序反了会被复位清掉。
#[tauri::command]
fn open_plugin_view(app: tauri::AppHandle, plugin_id: String) {
    if let Some(cfg) = app.get_webview_window("config") {
        if cfg.is_visible().unwrap_or(false) {
            let _ = cfg.hide();
        }
    }
    open_plugin_by_shortcut(&app, &plugin_id);
}

/// 「剪贴板历史」快捷键的落地：确保主窗口可见，然后广播事件由前端打开对应插件详情视图。
///
/// 解耦要点：Rust 不硬编码任何剪贴板插件 ID，而是从 `PLUGIN_SHORTCUT_OWNERS` /
/// 网关能力快照动态解析出当前声明了 `clipboard` 热键的启用插件；未安装或未启用时静默跳过。
fn clipboard_by_shortcut(app: &tauri::AppHandle) {
    let Some(plugin_id) = resolve_plugin_shortcut_owner(SHORTCUT_ACTION_CLIPBOARD) else {
        return;
    };
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            show_main_window(app);
        } else {
            let _ = window.set_focus();
        }
    }
    let _ = app.emit(
        EVENT_SHORTCUT_CLIPBOARD,
        serde_json::json!({ "pluginId": plugin_id }),
    );
}

/// 「插件自定义动作」快捷键的落地（`plugin:<id>:<name>`）。
///
/// 与 `open_plugin_by_shortcut` / `clipboard_by_shortcut` 同构：Rust 只把主窗口
/// 带到前台 + 广播事件；真正的动作由**插件自己**处理——前端收到事件后打开该插件
/// 视图并把 `action` 派发给插件脚本（`ms.shortcuts.onAction`）。插件是否存在 /
/// 启用 / 有权限都在前端注册表侧判定（Rust 不持有注册表）。
fn plugin_action_by_shortcut(app: &tauri::AppHandle, plugin_id: &str, action: &str) {
    if plugin_id.trim().is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            show_main_window(app);
        } else {
            let _ = window.set_focus();
        }
    }
    let _ = app.emit(
        EVENT_SHORTCUT_PLUGIN_ACTION,
        serde_json::json!({ "pluginId": plugin_id, "action": action }),
    );
}

/// 「快速过滤」快捷键的落地：确保主窗口可见，然后广播常用头由前端填入搜索框并立即搜索。
///
/// 与 `open_plugin_by_shortcut` 同构：Rust 侧只负责把窗口带到前台与投递事件；
/// 拼接二次搜索分隔符、光标定位、触发搜索都在前端（那里才持有输入框与搜索状态）。
/// 事件必须在 `show_main_window` 的内部广播（窗口已显示）**之后**发出：前端收到后
/// 复位视图再填入内容，顺序反了会被复位清掉。
fn quick_filter_by_shortcut(app: &tauri::AppHandle, filter: &str) {
    let filter = filter.trim();
    if filter.is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            // 隐藏状态下按快速过滤快捷键：先按呼出逻辑显示窗口（含窗口已显示事件的复位）
            show_main_window(app);
        } else {
            let _ = window.set_focus();
        }
    }
    let _ = app.emit(
        EVENT_SHORTCUT_QUICK_FILTER,
        serde_json::json!({ "filter": filter }),
    );
}

/// 「快捷打开项」快捷键的落地：确保主窗口可见，然后广播匹配文本由前端精确匹配并打开。
///
/// 与 `quick_filter_by_shortcut` 同构：Rust 侧只负责把窗口带到前台与投递事件；
/// 匹配、打开、多项时列结果都在前端（那里才持有引擎与结果视图）。
fn quick_open_by_shortcut(app: &tauri::AppHandle, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            // 隐藏状态下按快捷打开快捷键：先按呼出逻辑显示窗口（含窗口已显示事件的复位）
            show_main_window(app);
        } else {
            let _ = window.set_focus();
        }
    }
    let _ = app.emit(
        EVENT_SHORTCUT_QUICK_OPEN,
        serde_json::json!({ "text": text }),
    );
}

/// 「快捷搜索」快捷键的落地：确保主窗口可见，然后广播搜索词由前端填入搜索框并立即搜索。
///
/// 与 `quick_open_by_shortcut` 同构，只是前端**不会**自动打开匹配到的项——
/// 只展示搜索结果列表，由用户自己挑。Rust 侧同样只管带窗口到前台 + 投递事件。
fn quick_search_by_shortcut(app: &tauri::AppHandle, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        if !window.is_visible().unwrap_or(false) {
            // 隐藏状态下按快捷搜索快捷键：先按呼出逻辑显示窗口（含窗口已显示事件的复位）
            show_main_window(app);
        } else {
            let _ = window.set_focus();
        }
    }
    let _ = app.emit(
        EVENT_SHORTCUT_QUICK_SEARCH,
        serde_json::json!({ "text": text }),
    );
}

/// 持有当前已注册的全部快捷键绑定，便于重新设置时先 unregister。
struct ActiveShortcutState(Mutex<Vec<ShortcutBinding>>);

/// 获取 settings store（tauri-plugin-store），已加载则复用。
/// 失败（文件锁 / 路径问题）时降级为禁用自定义快捷键——不会让应用启动失败。
pub(crate) fn settings_store(app: &tauri::AppHandle) -> Option<std::sync::Arc<tauri_plugin_store::Store<tauri::Wry>>> {
    match app.store(SETTINGS_STORE_FILE) {
        Ok(store) => Some(store),
        Err(e) => {
            eprintln!("打开设置存储失败（settings.json），自定义快捷键不可用: {e}");
            None
        }
    }
}

/// 从 settings store 中读取「开机自启动」用户偏好。
/// 返回 None 表示从未写入过（首次运行，此时按默认值处理，见 `DEFAULT_AUTOSTART_ENABLED`）。
fn read_autostart_pref(app: &tauri::AppHandle) -> Option<bool> {
    settings_store(app)
        .and_then(|store| store.get(SETTINGS_KEY_AUTOSTART_ENABLED))
        .and_then(|v| v.as_bool())
}

/// 把「开机自启动」偏好写入 settings store（store 不可用时静默跳过：
/// 本次已生效，只是重启后回落到默认值，与快捷键设置的降级策略一致）。
fn write_autostart_pref(app: &tauri::AppHandle, enabled: bool) {
    if let Some(store) = settings_store(app) {
        store.set(
            SETTINGS_KEY_AUTOSTART_ENABLED,
            serde_json::Value::Bool(enabled),
        );
        if let Err(e) = store.save() {
            eprintln!("保存自启动设置失败: {e}");
        }
    }
}

/// 从 settings store 中读取「Alt+点击文件快速带入」偏好。
/// 返回 None 表示从未写入过（首次运行，按 `DEFAULT_ALT_CLICK_ENABLED` 处理）。
fn read_alt_click_pref(app: &tauri::AppHandle) -> Option<bool> {
    settings_store(app)
        .and_then(|store| store.get(SETTINGS_KEY_ALT_CLICK))
        .and_then(|v| v.as_bool())
}

/// 把「Alt+点击文件快速带入」偏好写入 settings store（store 不可用时静默跳过：
/// 本次已生效，重启后回落到默认值，与其它设置项的降级策略一致）。
fn write_alt_click_pref(app: &tauri::AppHandle, enabled: bool) {
    if let Some(store) = settings_store(app) {
        store.set(SETTINGS_KEY_ALT_CLICK, serde_json::Value::Bool(enabled));
        if let Err(e) = store.save() {
            eprintln!("保存 Alt+点击设置失败: {e}");
        }
    }
}

/// 读取「关联 .mspp 插件包」偏好（None = 从未写过，按默认值处理）。
fn read_file_assoc_pref(app: &tauri::AppHandle) -> Option<bool> {
    settings_store(app)
        .and_then(|store| store.get(SETTINGS_KEY_FILE_ASSOC))
        .and_then(|v| v.as_bool())
}

/// 写入「关联 .mspp 插件包」偏好。
fn write_file_assoc_pref(app: &tauri::AppHandle, enabled: bool) {
    if let Some(store) = settings_store(app) {
        store.set(SETTINGS_KEY_FILE_ASSOC, serde_json::Value::Bool(enabled));
        if let Err(e) = store.save() {
            eprintln!("保存文件关联设置失败: {e}");
        }
    }
}

/// 按偏好把 `.mspp` 文件关联登记/注销到系统（幂等）。
///
/// dev 与正式构建**同样**登记：开发期也需要「双击 .mspp → 安装确认」的完整体验，
/// 因此不再对 dev 构建设限（早期版本曾默认禁止 dev 写注册表以免把关联指向
/// `target/debug/...exe`、顶掉已安装正式版，但那会逼着开发时只能手动配环境变量，
/// 与「开发环境也要能关联」的需求相悖）。
/// 注销不受限制：任何构建下关掉开关都应能清干净（dev 下若之前注册过，关开关即清除）。
///
/// **注意方向不对称**：开启可能失败，关闭不会。失败必须**如实向上报错**，
/// 不能静默吞掉——否则前端会误以为生效并把偏好写成 `true`，与注册表实际状态
/// 长期矛盾（见 `set_file_assoc_enabled_cmd` 的写入时机）。
fn apply_file_assoc_preference(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    if enabled {
        file_assoc::register(app)
    } else {
        file_assoc::unregister()
    }
}

/// 取出自启动插件提供的管理器（需要 `ManagerExt` 在作用域内）。
fn autolaunch_manager(app: &tauri::AppHandle) -> tauri::State<'_, AutoLaunchManager> {
    AutostartManagerExt::autolaunch(app)
}

/// 注册表里「开机自启动」所在的键（Windows）
#[cfg(windows)]
const AUTOSTART_RUN_KEY: &str = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run";

/// 从自启动项的值里解析出 exe 路径。
///
/// 值由 `auto-launch` 写成 `"{exe} {args...}"`（本应用无参数，故通常就是裸路径，
/// 可能带结尾空格）。两种形态都要认：
///   - 带引号：`"C:\Program Files\MySearch\MySearch.exe" --flag`
///   - 不带引号：`C:\MySearch\MySearch.exe ` / `C:\MySearch\MySearch.exe --flag`
///
/// 解析策略：先按引号切（有引号时取引号内）；否则截到最后一个 `.exe` 为止
/// （参数只会出现在 exe 之后，而路径里的目录名极少含 `.exe`）。
#[cfg(any(windows, test))]
fn parse_autostart_exe(value: &str) -> String {
    let v = value.trim();
    if let Some(rest) = v.strip_prefix('"') {
        // 带引号：取到配对引号为止
        return rest.split('"').next().unwrap_or(rest).trim().to_string();
    }
    // 不带引号：截到 `.exe`（大小写不敏感）
    let lower = v.to_ascii_lowercase();
    match lower.rfind(".exe") {
        Some(i) => v[..i + 4].trim().to_string(),
        None => v.to_string(),
    }
}

/// 判断自启动项记录的路径与当前 exe 是否指向同一个文件。
/// Windows 路径大小写不敏感，`/` 与 `\` 等价，比较前统一归一化。
#[cfg(any(windows, test))]
fn autostart_path_matches(registered: &str, current: &str) -> bool {
    let norm = |s: &str| {
        parse_autostart_exe(s)
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase()
    };
    !registered.trim().is_empty() && !current.trim().is_empty() && norm(registered) == norm(current)
}

/// 读出自启动项里当前记录的 exe 路径（Windows；读不到返回 None）。
#[cfg(windows)]
fn registered_autostart_path(app: &tauri::AppHandle) -> Option<String> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(AUTOSTART_RUN_KEY, KEY_READ)
        .ok()?;
    key.get_value::<String, _>(app.package_info().name.as_str())
        .ok()
}

/// 自启动项路径自愈：登录时拉起的是「注册表里记的那个 exe」，而不是「正在
/// 运行的这个 exe」。开发期先跑过 debug 版、之后再安装到别处的 release 版时，
/// 老路径会一直留着（`is_enabled()` 只看值在不在，不看路径对不对）——表现为
/// 「开机自启拉起来的是旧位置/开发目录的版本」，旧文件删掉后更是静默失效，
/// 老版本还可能正是会弹控制台窗口的那种构建。这里在启动时发现不一致就把
/// 启动项重写为当前 exe（`enable()` 即重写 Run 值）。
///
/// 两道闸门：
/// - **只在正式构建里生效**（`!tauri::is_dev()`，即带 `custom-protocol` 的
///   `tauri build` 产物）。`npm run tauri dev` / 裸 `cargo build` 绝不改注册表，
///   否则本地调试会把「已安装版本」的启动项顶掉，登录改成拉起开发目录里的构建。
/// - 只在 Run 值已存在（即自启动开着）时执行，不会凭空创建启动项。
///
/// **仅 Windows**：Linux 上 AppImage 的 `current_exe()` 返回的是挂载点内的
/// 临时路径，而插件写入的是 `.AppImage` 文件路径，两者天然不同——照搬这套
/// 比较会把启动项改写成一次性的挂载路径（崩溃式误伤）。macOS 的 LaunchAgent
/// 同理不适用（.app 包路径由插件自己处理）。
#[cfg(windows)]
fn refresh_autostart_exe_path(app: &tauri::AppHandle) {
    if tauri::is_dev() {
        return;
    }
    let Some(registered) = registered_autostart_path(app) else {
        return;
    };
    let Ok(current) = std::env::current_exe() else {
        return;
    };
    let current = current.display().to_string();
    if !autostart_path_matches(&registered, &current) {
        if let Err(e) = autolaunch_manager(app).enable() {
            eprintln!("更新开机自启动路径失败（不影响启动）: {e}");
        }
    }
}

#[cfg(not(windows))]
fn refresh_autostart_exe_path(_app: &tauri::AppHandle) {}

/// 查询系统里「开机自启动」当前是否真的生效。
/// 直接以系统状态为准：用户在「任务管理器 → 启动」里手动禁用后，这里立刻反映真实结果。
fn is_autostart_enabled(app: &tauri::AppHandle) -> Result<bool, String> {
    autolaunch_manager(app)
        .is_enabled()
        .map_err(|e| format!("读取开机自启动状态失败: {e}"))
}

/// 写入/清除系统自启动项（Windows 上是 HKCU Run 注册表值）。
/// 幂等：状态已经正确时不重复写系统注册表。
fn set_autostart_enabled(app: &tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let manager = autolaunch_manager(app);
    if let Ok(current) = manager.is_enabled() {
        if current == enabled {
            return Ok(());
        }
    }
    if enabled {
        manager
            .enable()
            .map_err(|e| format!("开启开机自启动失败: {e}"))?;
    } else {
        manager
            .disable()
            .map_err(|e| format!("关闭开机自启动失败: {e}"))?;
    }
    Ok(())
}

/// 首次运行时应用「开机自启动」偏好（启动阶段调用，绝不让应用启动失败）。
///
/// - 首次运行（settings.json 里没有该键）：按默认值开启（`DEFAULT_AUTOSTART_ENABLED`）
///   并把偏好落盘，此后不再重复写系统启动项。
/// - 之后每次启动：只在系统状态与用户偏好不一致时纠正一次。
/// - 偏好为「开启」时，额外纠正启动项里记录的 exe 路径（见
///   `refresh_autostart_exe_path`）：换了安装位置 / 开发期的 debug 路径
///   残留在注册表里时，登录会拉起错误的那份。
fn apply_autostart_preference(app: &tauri::AppHandle) {
    if AUTOSTART_APPLIED.swap(true, Ordering::SeqCst) {
        return;
    }
    let saved = read_autostart_pref(app);
    let want = saved.unwrap_or(DEFAULT_AUTOSTART_ENABLED);
    if saved.is_none() {
        write_autostart_pref(app, want);
    }
    if let Err(e) = set_autostart_enabled(app, want) {
        eprintln!("应用开机自启动设置失败（不影响启动）: {e}");
    }
    // 仅在「用户开着自启动」时校正路径：关着的时候不该动注册表
    if want {
        refresh_autostart_exe_path(app);
    }
}

/// 设置存储里「快捷键绑定」的一条记录：**快捷键 / 作用类型 / 作用对象**。
///
/// 序列化形态与前端 `src/lib/shortcut-bindings.ts` 的 ShortcutBinding 一致，
/// 落在 settings.json 的 `shortcut_bindings` 键下：
/// ```json
/// { "shortcut": "ctrl+alt+s", "action": "toggle-window", "target": null }
/// { "shortcut": "ctrl+alt+1", "action": "open-plugin",   "target": "com.x.y" }
/// { "shortcut": "alt+f",      "action": "quick-filter",  "target": "百度翻译" }
/// { "shortcut": "alt+o",      "action": "quick-open",    "target": "百度翻译" }
/// { "shortcut": "alt+s",      "action": "quick-search",  "target": "周报模板" }
/// ```
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ShortcutBinding {
    /// 组合键字符串（小写、+ 连接、修饰键在前，如 "ctrl+alt+s"）
    pub(crate) shortcut: String,
    /// 作用类型：toggle-window / open-plugin / quick-filter / quick-open / quick-search
    pub(crate) action: String,
    /// 作用对象：open-plugin 时为插件 id，quick-filter 时为常用头文本，
    /// quick-open / quick-search 时为匹配文本，toggle-window 时为 None
    pub(crate) target: Option<String>,
}

/// 该作用类型是否**需要**作用对象（缺了就不可执行）。
fn action_requires_target(action: &str) -> bool {
    action == SHORTCUT_ACTION_OPEN_PLUGIN
        || action == SHORTCUT_ACTION_QUICK_FILTER
        || action == SHORTCUT_ACTION_QUICK_OPEN
        || action == SHORTCUT_ACTION_QUICK_SEARCH
}
impl ShortcutBinding {
    /// 反序列化一条记录；字段缺失 / 作用类型未知时返回 None（跳过该条）。
    fn from_value(v: &serde_json::Value) -> Option<Self> {
        let shortcut = v.get("shortcut")?.as_str()?.trim().to_string();
        if shortcut.is_empty() {
            return None;
        }
        let action = v.get("action")?.as_str()?.trim().to_string();
        if !is_known_shortcut_action(&action) {
            return None;
        }
        let target = v
            .get("target")
            .and_then(|t| t.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if action_requires_target(&action) && target.is_none() {
            // 缺少作用对象（插件 id / 常用头）的绑定无法执行，直接丢弃
            return None;
        }
        Some(Self {
            shortcut,
            action,
            target,
        })
    }

    /// 序列化为 JSON（写 settings.json 用）
    pub(crate) fn to_value(&self) -> serde_json::Value {
        serde_json::json!({
            "shortcut": self.shortcut,
            "action": self.action,
            "target": self.target,
        })
    }
}

/// 插件**自定义动作**的 id 前缀：`plugin:<插件id>:<动作名>`。
///
/// 与宿主原生的插件动作（`screenshot` / `clipboard`）不同，这类动作的执行逻辑
/// 在**插件自己**（后台进程 + 插件界面）。宿主只负责把主窗口带到前台、打开该
/// 插件视图，并把动作名派发给插件脚本（见 `EVENT_SHORTCUT_PLUGIN_ACTION`）。
const PLUGIN_ACTION_PREFIX: &str = "plugin:";

/// 是否是**插件自定义动作**（`plugin:<插件id>:<动作名>`，两段都非空）
fn is_plugin_defined_action(action: &str) -> bool {
    let Some(rest) = action.strip_prefix(PLUGIN_ACTION_PREFIX) else {
        return false;
    };
    match rest.split_once(':') {
        Some((owner, name)) => !owner.is_empty() && !name.is_empty(),
        None => false,
    }
}

/// 取插件自定义动作的所属插件 id（不是插件自定义动作时返回 None）
fn plugin_defined_action_owner(action: &str) -> Option<&str> {
    let rest = action.strip_prefix(PLUGIN_ACTION_PREFIX)?;
    let (owner, name) = rest.split_once(':')?;
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    Some(owner)
}

/// 是否是已知的快捷键作用类型
fn is_known_shortcut_action(action: &str) -> bool {
    action == SHORTCUT_ACTION_TOGGLE_WINDOW
        || action == SHORTCUT_ACTION_OPEN_PLUGIN
        || action == SHORTCUT_ACTION_QUICK_FILTER
        || action == SHORTCUT_ACTION_QUICK_OPEN
        || action == SHORTCUT_ACTION_QUICK_SEARCH
        || action == SHORTCUT_ACTION_SCREENSHOT
        || action == SHORTCUT_ACTION_CLIPBOARD
        || action == SHORTCUT_ACTION_PIN
        || is_plugin_defined_action(action)
}

/// 是否是**插件动作**（可用性取决于对应插件是否已安装）。
///
/// 两类都算：
///   - 宿主原生：`screenshot` / `clipboard`（执行器在宿主侧）；
///   - 插件自定义：`plugin:<插件id>:<动作名>`（执行器在插件侧）。
/// 只有对应插件**已安装**时才可用，由前端算出后经 `sync_plugin_shortcut_actions`
/// 下发（见 `reconcile_plugin_actions`）。
fn is_plugin_shortcut_action(action: &str) -> bool {
    action == SHORTCUT_ACTION_SCREENSHOT
        || action == SHORTCUT_ACTION_CLIPBOARD
        || action == SHORTCUT_ACTION_PIN
        || is_plugin_defined_action(action)
}

/// 绑定列表长度上限（防止设置文件被写爆 / 注册过多全局热键）
const MAX_SHORTCUT_BINDINGS: usize = 50;

/// 严格解析前端提交的绑定列表：任何一条不合法都返回错误（**不静默丢条目**）。
///
/// 与宽容版 `parse_shortcut_bindings` 的区别：那个用于读历史文件（脏数据跳过），
/// 这个用于写入前校验（用户当前的设置不能被悄悄改掉）。
fn parse_shortcut_bindings_strict(value: &serde_json::Value) -> Result<Vec<ShortcutBinding>, String> {
    let arr = value
        .as_array()
        .ok_or_else(|| "快捷键设置格式错误（应为数组）".to_string())?;
    if arr.is_empty() {
        return Err("快捷键设置不能为空（至少保留一条「呼出 / 隐藏搜索框」）".into());
    }
    if arr.len() > MAX_SHORTCUT_BINDINGS {
        return Err(format!("快捷键数量不能超过 {MAX_SHORTCUT_BINDINGS} 条"));
    }

    let mut out: Vec<ShortcutBinding> = Vec::new();
    for (i, item) in arr.iter().enumerate() {
        let no = i + 1;
        let binding = ShortcutBinding::from_value(item).ok_or_else(|| {
            format!("第 {no} 条快捷键不完整（需要「快捷键 + 作用类型」，打开插件需选择插件，快速过滤 / 快捷打开项需填写文本）")
        })?;
        if out.iter().any(|b| b.shortcut == binding.shortcut) {
            return Err(format!("快捷键「{}」重复了，请换一个", binding.shortcut));
        }
        if binding.action == SHORTCUT_ACTION_TOGGLE_WINDOW
            && out.iter().any(|b| b.action == binding.action)
        {
            return Err("「呼出 / 隐藏搜索框」只能设置一条快捷键".into());
        }
        out.push(binding);
    }
    Ok(out)
}

/// 解析设置里存的「快捷键绑定数组」原文 → 绑定列表（未知项跳过，不报错）。
fn parse_shortcut_bindings(value: &serde_json::Value) -> Vec<ShortcutBinding> {
    let arr = match value.as_array() {
        Some(a) => a,
        None => return Vec::new(),
    };
    let mut out: Vec<ShortcutBinding> = Vec::new();
    for item in arr {
        let Some(binding) = ShortcutBinding::from_value(item) else {
            continue;
        };
        // 同一个组合键只保留第一条（后面重复的丢弃，避免注册时互相顶掉）
        if out.iter().any(|b| b.shortcut == binding.shortcut) {
            continue;
        }
        // 呼出/隐藏是必需能力：只允许一条，重复的丢弃
        if binding.action == SHORTCUT_ACTION_TOGGLE_WINDOW
            && out
                .iter()
                .any(|b| b.action == SHORTCUT_ACTION_TOGGLE_WINDOW)
        {
            continue;
        }
        out.push(binding);
    }
    out
}

/// 记录/清除「用户主动解绑截图热键」标记。
///
/// 由插件前台的「解绑」按钮与重新绑定走（`screenshot_set_shortcut`）。
/// 同时写统一的 `plugin_action_unbound` map（权威）与历史遗留的
/// `screenshot_unbound` 单键（向前兼容：用户回退到老版本时仍能读到）。
pub(crate) fn set_screenshot_unbound(app: &tauri::AppHandle, unbound: bool) {
    set_plugin_action_unbound_flag(app, SHORTCUT_ACTION_SCREENSHOT, unbound);
    if let Some(store) = settings_store(app) {
        store.set(SETTINGS_KEY_SCREENSHOT_UNBOUND, serde_json::Value::Bool(unbound));
        if let Err(e) = store.save() {
            eprintln!("保存截图快捷键解绑标记失败: {e}");
        }
    }
}

/// 读取某个插件动作是否被用户主动解绑过。
///
/// 先查统一的 `plugin_action_unbound` map；没有时回落到历史遗留的单键
/// （`screenshot_unbound` / `clipboard_unbound`），保证老用户升级后解绑意图不丢。
fn is_plugin_action_unbound(app: &tauri::AppHandle, action: &str) -> bool {
    let Some(store) = settings_store(app) else {
        return false;
    };
    if let Some(v) = store
        .get(SETTINGS_KEY_PLUGIN_ACTION_UNBOUND)
        .and_then(|v| v.get(action).and_then(|b| b.as_bool()))
    {
        return v;
    }
    // 历史遗留键兜底（老版本只针对截图 / 剪贴板历史各写了一个 bool）
    let legacy_key = match action {
        SHORTCUT_ACTION_SCREENSHOT => Some(SETTINGS_KEY_SCREENSHOT_UNBOUND),
        SHORTCUT_ACTION_CLIPBOARD => Some(SETTINGS_KEY_CLIPBOARD_UNBOUND),
        _ => None,
    };
    legacy_key
        .and_then(|k| store.get(k).and_then(|v| v.as_bool()))
        .unwrap_or(false)
}

/// 写入某个插件动作的「用户主动解绑」标记（统一 map；失败只记日志）。
fn set_plugin_action_unbound_flag(app: &tauri::AppHandle, action: &str, unbound: bool) {
    let Some(store) = settings_store(app) else {
        return;
    };
    let mut map = store
        .get(SETTINGS_KEY_PLUGIN_ACTION_UNBOUND)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    map.insert(action.to_string(), serde_json::Value::Bool(unbound));
    store.set(
        SETTINGS_KEY_PLUGIN_ACTION_UNBOUND,
        serde_json::Value::Object(map),
    );
    if let Err(e) = store.save() {
        eprintln!("保存快捷键解绑标记失败: {e}");
    }
}

/// 记录/清除「用户主动解绑剪贴板历史热键」标记（与截图版同构）。
pub(crate) fn set_clipboard_unbound(app: &tauri::AppHandle, unbound: bool) {
    set_plugin_action_unbound_flag(app, SHORTCUT_ACTION_CLIPBOARD, unbound);
    if let Some(store) = settings_store(app) {
        store.set(SETTINGS_KEY_CLIPBOARD_UNBOUND, serde_json::Value::Bool(unbound));
        if let Err(e) = store.save() {
            eprintln!("保存剪贴板历史快捷键解绑标记失败: {e}");
        }
    }
}

/// 「贴图 / 剪贴板默认热键对齐迁移」已完成的一次性标记（settings.json 里的布尔）。
///
/// 背景：贴图（`pin`）默认键现定为 `ctrl+alt+p`，剪贴板历史（`clipboard`）恢复并保持
/// `ctrl+alt+v`。对于曾经跑过过渡版本（`pin=ctrl+alt+v`、`clipboard=ctrl+alt+b`）的
/// 配置，需要一次性把两者平滑迁回最新默认键；对于全新安装或更早版本用户，则保持原状不动。
const SETTINGS_KEY_PIN_MIGRATED: &str = "pin_shortcut_migrated_v2";

/// 一次性迁移：贴图 `ctrl+alt+v` → `ctrl+alt+p`，剪贴板历史 `ctrl+alt+b` → `ctrl+alt+v`。
///
/// 规则（保守优先，用户意图永远最高）：
///   - 贴图仅当仍绑在旧默认 `ctrl+alt+v` 且 `ctrl+alt+p` 空闲时迁到 `ctrl+alt+p`；
///   - 剪贴板历史仅当仍绑在过渡默认 `ctrl+alt+b` 且 `ctrl+alt+v` 空闲时迁回 `ctrl+alt+v`；
///   - 用户主动自定义过键位、主动解绑过、或目标键已被其它动作占用 → 一律不动；
///   - 只跑一次（`SETTINGS_KEY_PIN_MIGRATED` 标记），之后完全尊重用户改动。
///
/// 在 `setup` 里、注册快捷键**之前**调用（迁移结果要参与本次注册）。
fn migrate_pin_shortcut(app: &tauri::AppHandle) {
    let Some(store) = settings_store(app) else {
        return;
    };
    if store
        .get(SETTINGS_KEY_PIN_MIGRATED)
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return;
    }
    // 标记先行：迁移失败也不重试（避免每次启动反复改写用户配置）
    store.set(SETTINGS_KEY_PIN_MIGRATED, serde_json::Value::Bool(true));
    if let Err(e) = store.save() {
        eprintln!("保存贴图热键迁移标记失败: {e}");
    }
    let bindings = read_shortcut_bindings(app);
    if let Some(next) = migrate_pin_bindings(&bindings) {
        write_shortcut_bindings(app, &next);
        eprintln!("贴图热键迁移：pin → ctrl+alt+p，clipboard → ctrl+alt+v");
    }
}

/// `migrate_pin_shortcut` 的纯函数核心（单测友好）：
/// 1) `pin` 仍绑在 `ctrl+alt+v` 且 `ctrl+alt+p` 空闲 → 迁到 `ctrl+alt+p`；
/// 2) `clipboard` 仍绑在 `ctrl+alt+b` 且 `ctrl+alt+v` 空闲 → 迁回 `ctrl+alt+v`；
/// 任一条发生变更则返回新列表，否则返回 `None`。
fn migrate_pin_bindings(bindings: &[ShortcutBinding]) -> Option<Vec<ShortcutBinding>> {
    const OLD_PIN_KEY: &str = "ctrl+alt+v";
    const NEW_PIN_KEY: &str = "ctrl+alt+p";
    const OLD_CLIPBOARD_KEY: &str = "ctrl+alt+b";
    const NEW_CLIPBOARD_KEY: &str = "ctrl+alt+v";

    let mut next = bindings.to_vec();
    let mut changed = false;

    let p_taken = next.iter().any(|b| b.shortcut == NEW_PIN_KEY);
    if !p_taken {
        if let Some(pin) = next
            .iter_mut()
            .find(|b| b.action == SHORTCUT_ACTION_PIN && b.shortcut == OLD_PIN_KEY)
        {
            pin.shortcut = NEW_PIN_KEY.to_string();
            changed = true;
        }
    }

    let v_taken = next.iter().any(|b| b.shortcut == NEW_CLIPBOARD_KEY);
    if !v_taken {
        if let Some(clip) = next
            .iter_mut()
            .find(|b| b.action == SHORTCUT_ACTION_CLIPBOARD && b.shortcut == OLD_CLIPBOARD_KEY)
        {
            clip.shortcut = NEW_CLIPBOARD_KEY.to_string();
            changed = true;
        }
    }

    changed.then_some(next)
}


/// 前端下发的「某插件动作可用」声明（`sync_plugin_shortcut_actions` 的载荷）。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginShortcutAction {
    /// 动作 id：宿主原生为 `screenshot` / `clipboard` / `pin`；插件自定义为 `plugin:<id>:<name>`
    pub(crate) action: String,
    /// 声明该动作的插件 id（宿主用于权限归属校验与事件派发，不再硬编码内置插件 id）
    #[serde(default)]
    pub(crate) plugin_id: String,
    /// 首次注入用的默认组合键（空串 = 不自动注入）
    #[serde(default)]
    pub(crate) default_shortcut: String,
}

/// 动作 id → 所属插件 id 的运行时映射（由前端 `sync_plugin_shortcut_actions` 同步更新）
static PLUGIN_SHORTCUT_OWNERS: std::sync::LazyLock<
    Mutex<std::collections::HashMap<String, String>>,
> = std::sync::LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

/// 动态解析某个插件快捷键动作当前归属的插件 ID（零硬编码）。
///
/// 优先查前端同步的 `PLUGIN_SHORTCUT_OWNERS`；若应用刚冷启动、WebView 尚未完成首次同步，
/// 则回落到网关快照（`load_gateway_snapshot` 已在 `setup` 中加载）按能力定位启用插件。
fn resolve_plugin_shortcut_owner(action: &str) -> Option<String> {
    if let Some(owner) = plugin_defined_action_owner(action) {
        return Some(owner.to_string());
    }
    if let Ok(guard) = PLUGIN_SHORTCUT_OWNERS.lock() {
        if let Some(pid) = guard.get(action).filter(|s| !s.is_empty()) {
            return Some(pid.clone());
        }
    }
    match action {
        SHORTCUT_ACTION_CLIPBOARD => plugin_host::clipboard_capture_plugin_ids()
            .into_iter()
            .next(),
        SHORTCUT_ACTION_SCREENSHOT => plugin_host::active_plugin_ids_with_grant("screenshot.overlay")
            .into_iter()
            .next(),
        SHORTCUT_ACTION_PIN => plugin_host::active_plugin_ids_with_grant("clipboard.read")
            .into_iter()
            .next(),
        _ => None,
    }
}

/// 归一化并校验插件对某快捷键动作的归属权（纯归属规则，供 `plugin_shortcut_get/set` 调用）。
///
/// 支持三种入参形态：
///   1. 宿主原生插件动作（`screenshot` / `clipboard` / `pin`）——校验归属或对应权限；
///   2. 完整插件自定义动作（`plugin:<plugin_id>:<name>`）——要求 `<plugin_id>` 与调用方一致；
///   3. 简写动作名（如 `"record-toggle"`）——自动补全为 `plugin:<plugin_id>:<name>`。
fn normalize_plugin_shortcut_action_pure(
    plugin_id: &str,
    raw_action: &str,
    known_owner: Option<&str>,
) -> Result<String, String> {
    let pid = plugin_id.trim();
    if pid.is_empty() {
        return Err("缺少插件标识（pluginId）".into());
    }
    let trimmed = raw_action.trim();
    if trimmed.is_empty() {
        return Err("快捷键动作名不能为空".into());
    }
    if trimmed == SHORTCUT_ACTION_SCREENSHOT
        || trimmed == SHORTCUT_ACTION_CLIPBOARD
        || trimmed == SHORTCUT_ACTION_PIN
    {
        if let Some(owner) = known_owner.filter(|s| !s.is_empty()) {
            if owner != pid {
                return Err(format!("无权操作其它插件（{owner}）的快捷键动作「{trimmed}」"));
            }
        }
        return Ok(trimmed.to_string());
    }
    if let Some(owner) = plugin_defined_action_owner(trimmed) {
        if owner != pid {
            return Err(format!("无权操作其它插件（{owner}）的快捷键动作"));
        }
        return Ok(trimmed.to_string());
    }
    if trimmed.starts_with(PLUGIN_ACTION_PREFIX) || trimmed.contains(':') {
        return Err(format!("非法的插件快捷键动作名：{trimmed}"));
    }
    let full = format!("{PLUGIN_ACTION_PREFIX}{pid}:{trimmed}");
    if !is_plugin_defined_action(&full) {
        return Err(format!("非法的插件快捷键动作名：{trimmed}"));
    }
    Ok(full)
}

fn authorize_plugin_shortcut_action(plugin_id: &str, raw_action: &str) -> Result<String, String> {
    plugin_host::require_enabled(plugin_id)?;
    let known_owner = PLUGIN_SHORTCUT_OWNERS
        .lock()
        .ok()
        .and_then(|g| g.get(raw_action.trim()).cloned());
    let canonical =
        normalize_plugin_shortcut_action_pure(plugin_id, raw_action, known_owner.as_deref())?;
    // 对宿主原生动作，若尚未同步 owner 映射，再按能力做一道兜底校验
    if known_owner.is_none() {
        match canonical.as_str() {
            SHORTCUT_ACTION_SCREENSHOT => {
                plugin_host::require_grant(plugin_id, "screenshot.overlay")?;
            }
            SHORTCUT_ACTION_CLIPBOARD | SHORTCUT_ACTION_PIN => {
                plugin_host::require_grant(plugin_id, "clipboard.read")?;
            }
            _ => {}
        }
    }
    Ok(canonical)
}

/// 按「当前可用的插件动作」调和绑定列表（纯函数，便于单测）。
///
/// 规则（顺序即结果，不做重复注册）：
///   1. 内置动作（toggle / open-plugin / quick-*）的绑定**原样保留**；
///   2. 插件动作：action 仍在 `available` 里的保留；**已不可用（插件被卸载）的移除**；
///   3. 对每个可用、当前没有绑定、未被用户主动解绑、且默认键没被占用的动作，
///      按 `default` 注入一条 —— 这就是「装了插件才会出现这个快捷键」的落点；
///   4. 默认键为空 / 已被别的绑定占用时跳过注入（不静默抢键）。
///
/// `available` = (action, default_shortcut) 列表；`unbound` 判定某动作是否被用户主动解绑。
fn reconcile_plugin_actions(
    bindings: Vec<ShortcutBinding>,
    available: &[PluginShortcutAction],
    unbound: &dyn Fn(&str) -> bool,
) -> Vec<ShortcutBinding> {
    let available_actions: Vec<&str> = available.iter().map(|a| a.action.as_str()).collect();

    // 1+2) 过滤：内置动作全留；插件动作只留 action 仍可用的
    let mut out: Vec<ShortcutBinding> = bindings
        .into_iter()
        .filter(|b| {
            if !is_plugin_shortcut_action(&b.action) {
                true
            } else {
                available_actions.contains(&b.action.as_str())
            }
        })
        .collect();

    // 3) 注入缺失的插件动作（用户主动解绑过的、默认键被占用的、无默认键的跳过）
    for a in available {
        let default = a.default_shortcut.trim();
        if default.is_empty() {
            continue;
        }
        if unbound(&a.action) {
            continue;
        }
        if out.iter().any(|b| b.action == a.action) {
            continue;
        }
        if out.iter().any(|b| b.shortcut == default) {
            continue;
        }
        out.push(ShortcutBinding {
            shortcut: default.to_string(),
            action: a.action.clone(),
            target: None,
        });
    }
    out
}

/// 读「呼出/隐藏」快捷键（从绑定列表里找；列表里没有时回落到默认值）。
///
/// 兼容旧版：列表键不存在时读旧的单键 `toggle_shortcut`（用户升级后不丢配置）。
fn read_toggle_shortcut(app: &tauri::AppHandle) -> String {
    for b in read_shortcut_bindings(app) {
        if b.action == SHORTCUT_ACTION_TOGGLE_WINDOW {
            return b.shortcut;
        }
    }
    DEFAULT_TOGGLE_SHORTCUT.to_string()
}

/// 从 settings store 读取全部快捷键绑定（**纯解析**，不做任何动作注入）。
///
/// 三种情况：
///   1. 存了绑定列表 → 宽容解析（脏数据跳过）；
///   2. 没存过绑定列表、但存过旧版单键 → 迁移成一条 toggle-window（只读，不写回）；
///   3. 什么都没存（首次运行）→ 一条默认的 toggle-window。
///
/// **插件动作的注入不在这里**：截图 / 剪贴板历史这类动作是否可用取决于插件是否安装，
/// 而插件注册表在前端（Rust 不持有）。因此由前端算出可用动作后经
/// `sync_plugin_shortcut_actions` 下发、在 `apply_shortcut_bindings` 前调和注入
/// （见 `reconcile_plugin_actions`）。
fn read_shortcut_bindings(app: &tauri::AppHandle) -> Vec<ShortcutBinding> {
    let Some(store) = settings_store(app) else {
        return vec![ShortcutBinding {
            shortcut: DEFAULT_TOGGLE_SHORTCUT.to_string(),
            action: SHORTCUT_ACTION_TOGGLE_WINDOW.to_string(),
            target: None,
        }];
    };
    if let Some(value) = store.get(SETTINGS_KEY_SHORTCUT_BINDINGS) {
        return parse_shortcut_bindings(&value);
    }
    // 旧版单键迁移：把「呼出/隐藏」变成一条绑定
    let legacy = store
        .get(SETTINGS_KEY_TOGGLE_SHORTCUT)
        .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty());
    vec![ShortcutBinding {
        shortcut: legacy.unwrap_or_else(|| DEFAULT_TOGGLE_SHORTCUT.to_string()),
        action: SHORTCUT_ACTION_TOGGLE_WINDOW.to_string(),
        target: None,
    }]
}

/// 写入绑定列表到 settings store（写失败只记日志：本次已生效，重启后回落旧值）。
fn write_shortcut_bindings(app: &tauri::AppHandle, bindings: &[ShortcutBinding]) {
    if let Some(store) = settings_store(app) {
        let arr: Vec<serde_json::Value> = bindings.iter().map(|b| b.to_value()).collect();
        store.set(SETTINGS_KEY_SHORTCUT_BINDINGS, serde_json::Value::Array(arr));
        if let Err(e) = store.save() {
            eprintln!("保存快捷键设置失败: {e}");
        }
    }
}

/// 把快捷键字符串（"ctrl+alt+s"）转为展示形式（"Ctrl+Alt+S"）。
/// 仅用于托盘 tooltip 等只读展示，逐段首字母大写即可。
fn shortcut_to_caps(shortcut: &str) -> String {
    shortcut
        .split('+')
        .filter(|s| !s.is_empty())
        .map(|token| {
            let mut chars = token.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// 注册策略：决定「某一条键注册失败（被占用 / 无法解析）」时的行为。
///
/// - [`RegisterMode::Atomic`]：用户在设置 / 插件面板里主动改动时用——任一条
///   失败即整体回滚并报错，保证「改动失败 = 一切保持原样」，错误原样回给 UI。
/// - [`RegisterMode::BestEffort`]：冷启动、还原备份这类「无人盯着」的场景用——
///   失败的键只记日志、跳过，继续注册其余的键。若这些场景也走严格模式，一个被
///   其它程序**临时**占用的键就会让整套快捷键（含呼出键）全军覆没，且错误只进
///   看不见的 stderr，表现为「按 Ctrl+Alt+S 完全没反应」（真实踩到过的故障）。
#[derive(Clone, Copy, PartialEq, Eq)]
enum RegisterMode {
    Atomic,
    BestEffort,
}

/// 按 action 把一次「快捷键按下」分发到对应落地函数：呼出/隐藏窗口、直接打开
/// 某个插件、呼出并填入常用头进入快速过滤、按文本精确匹配打开、按文本直接搜索、
/// 截图、剪贴板历史、插件自定义动作。注册闭包与「默认呼出键兜底」（[`ensure_toggle_registered`]）
/// 共用这一处，避免两份分发逻辑漂移。
fn dispatch_shortcut_action(app: &tauri::AppHandle, action: &str, target: Option<&str>) {
    if action == SHORTCUT_ACTION_OPEN_PLUGIN {
        if let Some(plugin_id) = target {
            open_plugin_by_shortcut(app, plugin_id);
        }
    } else if action == SHORTCUT_ACTION_QUICK_FILTER {
        if let Some(filter) = target {
            quick_filter_by_shortcut(app, filter);
        }
    } else if action == SHORTCUT_ACTION_QUICK_OPEN {
        if let Some(text) = target {
            quick_open_by_shortcut(app, text);
        }
    } else if action == SHORTCUT_ACTION_QUICK_SEARCH {
        if let Some(text) = target {
            quick_search_by_shortcut(app, text);
        }
    } else if action == SHORTCUT_ACTION_SCREENSHOT {
        // 截图是唯一在 Rust 里就地完成的动作：遮罩必须是独立全屏窗口，
        // 而插件详情视图（inlay）开不了窗口。内部自己 spawn，不阻塞事件循环。
        let owner = resolve_plugin_shortcut_owner(SHORTCUT_ACTION_SCREENSHOT);
        screenshot::start_overlay_from_shortcut(app, owner);
    } else if action == SHORTCUT_ACTION_CLIPBOARD {
        // 剪贴板历史**走前端**（inlay 详情视图能开在主 WebView 里）：
        // 这里只把主窗口带到前台并广播事件，由前端打开内置插件详情视图。
        clipboard_by_shortcut(app);
    } else if action == SHORTCUT_ACTION_PIN {
        // 贴图：读系统剪贴板位图 → 光标处开无边框置顶小窗口。
        // 与截图一样在 Rust 里就地完成（贴图是独立窗口，inlay 开不了）；
        // 内部自己 spawn，不阻塞事件循环。
        pin_image::start_pin_from_shortcut(app);
    } else if is_plugin_defined_action(action) {
        // 插件自定义动作（`plugin:<id>:<name>`）：执行逻辑在插件自己，
        // 宿主把窗口带到前台 + 广播事件，由前端打开该插件视图并把动作派发给它。
        if let Some(plugin_id) = plugin_defined_action_owner(action) {
            plugin_action_by_shortcut(app, plugin_id, action);
        }
    } else {
        toggle_window(app);
    }
}

/// 尝试把一组绑定注册到系统，返回**实际注册成功**的绑定列表。
///
/// 失败行为由 [`RegisterMode`] 决定：Atomic 全部回滚并报错；BestEffort 跳过
/// 失败的键继续（收尾还会用 [`ensure_toggle_registered`] 尽量保住呼出键）。
fn register_binding_handlers(
    app: &tauri::AppHandle,
    bindings: &[ShortcutBinding],
    mode: RegisterMode,
) -> Result<Vec<ShortcutBinding>, String> {
    let gs = app.global_shortcut();
    let mut registered: Vec<ShortcutBinding> = Vec::new();

    for binding in bindings {
        let shortcut = binding.shortcut.as_str();
        // 同一条快捷键重复出现（理论上调用方已去重）：跳过，避免注册冲突
        if registered.iter().any(|b| b.shortcut == binding.shortcut) {
            continue;
        }
        // 插件 API 只接受 &str（TryFrom<&str>），先校验字符串可解析。
        // 解析失败与「被占用」走同一套失败语义——否则一条存坏的脏数据在启动时
        // 同样会拖垮整套快捷键。
        if let Err(e) = tauri_plugin_global_shortcut::Shortcut::try_from(shortcut) {
            let msg = format!("无法识别的快捷键「{shortcut}」: {e}");
            match mode {
                RegisterMode::Atomic => {
                    rollback_registered(app, &registered);
                    return Err(msg);
                }
                RegisterMode::BestEffort => {
                    eprintln!("{}（已跳过，其余快捷键继续注册）", msg);
                    continue;
                }
            }
        }

        let action = binding.action.clone();
        let target = binding.target.clone();
        let result = gs.on_shortcut(shortcut, move |app, _s, event| {
            if event.state() != ShortcutState::Pressed {
                return;
            }
            dispatch_shortcut_action(app, &action, target.as_deref());
        });
        match result {
            Ok(()) => registered.push(binding.clone()),
            Err(e) => {
                let msg = format!(
                    "快捷键「{}」注册失败（可能已被其它程序占用）: {e}",
                    binding.shortcut
                );
                match mode {
                    RegisterMode::Atomic => {
                        rollback_registered(app, &registered);
                        return Err(msg);
                    }
                    RegisterMode::BestEffort => {
                        eprintln!("{}（已跳过，其余快捷键继续注册）", msg);
                    }
                }
            }
        }
    }
    if mode == RegisterMode::BestEffort {
        ensure_toggle_registered(app, bindings, &mut registered);
    }
    Ok(registered)
}

/// [`RegisterMode::BestEffort`] 的收尾兜底：尽量保证「呼出/隐藏」键可用。
///
/// 触发条件：绑定列表里**有** toggle-window、但它没注册成功（自定义呼出键被
/// 临时占用）。此时改试默认呼出键（`ctrl+alt+s`）——仅当默认键没在本轮尝试过
/// 时才试（同一个键刚失败，立刻重试也不会成功）。仍失败只记日志：此时多半是
/// 默认键也被占用，托盘唤出仍可用。
///
/// 不越过用户意愿：列表里本就没有 toggle-window（用户主动删掉）时不注入。
fn ensure_toggle_registered(
    app: &tauri::AppHandle,
    bindings: &[ShortcutBinding],
    registered: &mut Vec<ShortcutBinding>,
) {
    let wants_toggle = bindings
        .iter()
        .any(|b| b.action == SHORTCUT_ACTION_TOGGLE_WINDOW);
    let toggle_shortcut = bindings
        .iter()
        .find(|b| b.action == SHORTCUT_ACTION_TOGGLE_WINDOW)
        .map(|b| b.shortcut.as_str());
    if !wants_toggle
        || registered
            .iter()
            .any(|b| b.action == SHORTCUT_ACTION_TOGGLE_WINDOW)
        || bindings.iter().any(|b| b.shortcut == DEFAULT_TOGGLE_SHORTCUT)
    {
        return;
    }
    let result = app
        .global_shortcut()
        .on_shortcut(DEFAULT_TOGGLE_SHORTCUT, |app, _s, event| {
            if event.state() == ShortcutState::Pressed {
                dispatch_shortcut_action(app, SHORTCUT_ACTION_TOGGLE_WINDOW, None);
            }
        });
    match result {
        Ok(()) => {
            eprintln!(
                "自定义呼出键「{}」被占用，已兜底注册默认呼出键 {DEFAULT_TOGGLE_SHORTCUT}",
                toggle_shortcut.unwrap_or("")
            );
            registered.push(ShortcutBinding {
                shortcut: DEFAULT_TOGGLE_SHORTCUT.to_string(),
                action: SHORTCUT_ACTION_TOGGLE_WINDOW.to_string(),
                target: None,
            });
        }
        Err(e) => eprintln!("默认呼出键 {DEFAULT_TOGGLE_SHORTCUT} 兜底注册失败: {e}"),
    }
}

/// 撤销一组已注册的快捷键（注册失败回滚用；失败只记日志，不中断后续清理）。
fn rollback_registered(app: &tauri::AppHandle, bindings: &[ShortcutBinding]) {
    let gs = app.global_shortcut();
    for b in bindings {
        if let Err(e) = gs.unregister(b.shortcut.as_str()) {
            eprintln!("回滚快捷键「{}」失败: {e}", b.shortcut);
        }
    }
}

/// 注册（或重新注册）整套快捷键绑定。
///
/// - 先 unregister 当前已注册的全部键；
/// - 再逐条注册新键（呼出/隐藏、打开插件……），失败行为由 [`RegisterMode`] 决定
///   （Atomic 全部回滚报错；BestEffort 跳过失败项，见该枚举注释）；
/// - Atomic 模式任一条注册失败时**回滚**：优先整体恢复旧绑定
///   （保证「改动失败 = 一切保持原样」）；旧绑定恢复不了**或旧绑定本来就是空的**
///   （冷启动首装即失败——此时「恢复空列表」会恒成功、绕过兜底，曾经导致一个键
///   冲突就让整套热键全灭）时，兜底只注册默认呼出键，保证呼出功能始终可用。
fn register_shortcut_bindings(
    app: &tauri::AppHandle,
    bindings: &[ShortcutBinding],
    mode: RegisterMode,
) -> Result<(), String> {
    let state = app.state::<ActiveShortcutState>();

    // 先 unregister 旧键（记录下来，注册失败时用于回滚）
    let old = match state.0.lock() {
        Ok(mut guard) => std::mem::take(&mut *guard),
        Err(_) => Vec::new(),
    };
    rollback_registered(app, &old);

    match register_binding_handlers(app, bindings, mode) {
        Ok(registered) => {
            if let Ok(mut guard) = state.0.lock() {
                *guard = registered;
            }
            Ok(())
        }
        Err(e) => {
            // 回滚：优先恢复旧绑定；旧绑定为空或恢复失败 → 兜底注册默认呼出键。
            // 不能把「恢复空列表成功」当成恢复成功：那正是导致「一个键冲突 ⇒
            // 整套热键全灭、兜底分支永远不执行」的空洞。
            let mut applied: Vec<ShortcutBinding> = Vec::new();
            let mut restored = false;
            if !old.is_empty() {
                if let Ok(reg) = register_binding_handlers(app, &old, RegisterMode::Atomic) {
                    restored = true;
                    applied = reg;
                }
            }
            if !restored {
                let fallback = vec![ShortcutBinding {
                    shortcut: DEFAULT_TOGGLE_SHORTCUT.to_string(),
                    action: SHORTCUT_ACTION_TOGGLE_WINDOW.to_string(),
                    target: None,
                }];
                if let Ok(reg) = register_binding_handlers(app, &fallback, RegisterMode::Atomic) {
                    applied = reg;
                }
            }
            if let Ok(mut guard) = state.0.lock() {
                *guard = applied;
            }
            Err(e)
        }
    }
}

// ===================== HTTP 代理（多级回退） =====================
/// 构建 HTTP 客户端。**按规则走代理**（见 `proxy_rules` 模块）：每次构建时现场
/// 读规则与系统代理，只有目标主机命中规则（默认 github.com 等）且总开关开启时
/// 才走系统代理，其余一律直连；开关 / 规则 / 系统代理的改动都无需重启应用。
pub(crate) fn build_client(timeout_secs: u64, ua: &str) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .user_agent(ua)
        .timeout(std::time::Duration::from_secs(timeout_secs));
    crate::proxy_rules::apply_proxy(builder)
        .build()
        .map_err(|e| e.to_string())
}

/// 通用 User-Agent。末尾的 `MySearchDesktop/<版本>` 用 `env!("CARGO_PKG_VERSION")`
/// 在编译期拼接，避免像以前那样写死（曾长期停留在 7.9.12，与真实版本脱节）。
/// `concat!` + `env!` 都是编译期求值，故 UA 仍是 `&'static str` 常量，
/// 各调用点（market.rs / cloud.rs 等）无需改动。
pub(crate) const UA: &str = concat!(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 MySearchDesktop/",
    env!("CARGO_PKG_VERSION")
);

/// 插件 HTTP 请求的响应（与前端 `ms.net.fetch` 的返回契约一致）。
///
/// `text` 始终存在（二进制响应的错误片段也放这里）；`base64` 仅在
/// `responseType = "base64"` 时填充。`headers` 一律小写键，便于插件读取
/// `content-type` / `etag` / `last-modified` / `dav` 等。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginHttpResponse {
    pub status: u16,
    pub ok: bool,
    pub text: String,
    pub headers: std::collections::HashMap<String, String>,
    pub base64: Option<String>,
    pub content_type: Option<String>,
}

/// 插件 HTTP 请求的可选参数（从 `plugin_net_fetch` 透传）。
pub(crate) struct PluginHttpOptions {
    pub body_base64: Option<String>,
    pub response_type: Option<String>,
    pub max_bytes: Option<u64>,
    pub timeout_secs: Option<u64>,
}

/// 读取响应体并限制大小（用于二进制 / base64 响应）。
async fn read_body_limited(resp: &mut reqwest::Response, max: u64) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?
    {
        if out.len() as u64 + chunk.len() as u64 > max {
            return Err(format!(
                "响应过大（上限 {} MB）",
                (max / (1024 * 1024)).max(1)
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// 供插件网关复用的通用请求实现（插件已在前端与网关双重校验过目标地址）。
///
/// 与 `http_request` 的差别：
/// - 不默认塞 GitHub 的 Accept 头；
/// - 支持 base64 请求体（二进制上传）与 base64 响应（图片/PDF/音视频预览）；
/// - 支持读取响应头、自定义超时与响应大小上限；
/// - 非 2xx **不在这里报错**（返回 `ok=false` + 状态码 + 响应片段），
///   由前端按 `throwOnHttpError` 决定是否抛错——这样插件能区分 401/404/409。
pub(crate) async fn http_request_for_plugin(
    method: String,
    url: String,
    headers: std::collections::HashMap<String, String>,
    body: Option<String>,
    options: PluginHttpOptions,
) -> Result<PluginHttpResponse, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持 http/https 地址".into());
    }
    let timeout = options.timeout_secs.unwrap_or(30).clamp(1, 300);
    let client = build_client(timeout, UA)?;
    let parsed_method = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
        .map_err(|e| format!("非法请求方法: {e}"))?;
    let mut req = client.request(parsed_method, &url);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    if let Some(b) = options.body_base64 {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b)
            .map_err(|e| format!("请求体 base64 解码失败: {e}"))?;
        req = req.body(bytes);
    } else if let Some(b) = body {
        req = req.body(b);
    }
    let mut resp = req.send().await.map_err(|e| format!("请求失败: {e}"))?;
    let status = resp.status();
    let ok = status.is_success();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let mut headers_out = std::collections::HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(s) = v.to_str() {
            headers_out.insert(k.as_str().to_ascii_lowercase(), s.to_string());
        }
    }
    let is_base64 = options.response_type.as_deref() == Some("base64");
    let default_max = if is_base64 {
        64 * 1024 * 1024
    } else {
        32 * 1024 * 1024
    };
    let max = options
        .max_bytes
        .unwrap_or(default_max)
        .clamp(1, 256 * 1024 * 1024);
    let (text, base64) = if is_base64 {
        let bytes = read_body_limited(&mut resp, max).await?;
        let snippet = if ok {
            String::new()
        } else {
            String::from_utf8_lossy(&bytes[..bytes.len().min(400)]).to_string()
        };
        use base64::Engine as _;
        (
            snippet,
            Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
        )
    } else {
        if let Some(len) = resp.content_length() {
            if len > max {
                return Err(format!(
                    "响应过大（上限 {} MB）",
                    (max / (1024 * 1024)).max(1)
                ));
            }
        }
        let text = resp
            .text()
            .await
            .map_err(|e| format!("读取响应失败: {e}"))?;
        if text.len() as u64 > max {
            return Err(format!(
                "响应过大（上限 {} MB）",
                (max / (1024 * 1024)).max(1)
            ));
        }
        (text, None)
    };
    Ok(PluginHttpResponse {
        status: status.as_u16(),
        ok,
        text,
        headers: headers_out,
        base64,
        content_type,
    })
}

/// HTTP GET 代理：供前端拉取订阅内容（绕开 CORS）
///
/// 回退顺序（CDN 优先）：
///   1. raw.githubusercontent.com → jsDelivr CDN（国内可访问，8s 超时）
///   2. 原始地址直连（2.5s 短超时，快速失败兜底）
///   3. raw.githubusercontent.com → GitHub API（前两级都失败时）
///
/// 为什么 jsDelivr 在前：raw.githubusercontent.com 在国内经常被墙/丢包，
/// 「先直连再回退」会让每个订阅都要先吃一次超时（或 TCP 重传）才开始真正加载，
/// 数十个内容源叠加后表现为整体加载缓慢。jsDelivr 是全球 CDN、国内可达且快，
/// 直连仅作为 jsDelivr 未覆盖或 CDN 故障时的兜底。
#[tauri::command]
async fn http_get(url: String) -> Result<String, String> {
    let mut errors: Vec<String> = Vec::new();
    let is_raw_github = url.contains("raw.githubusercontent.com/");

    // 1. jsDelivr CDN（8s 超时）——仅对 raw.githubusercontent.com 地址可用
    if is_raw_github {
        if let Some(cdn_url) = convert_raw_to_jsdelivr(&url) {
            if let Ok(client) = build_client(8, UA) {
                match client.get(&cdn_url).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(text) = resp.text().await {
                            if !text.is_empty() {
                                return Ok(text);
                            }
                        }
                    }
                    Ok(resp) => errors.push(format!("jsDelivr HTTP {}", resp.status())),
                    Err(e) => errors.push(format!("jsDelivr 失败: {e}")),
                }
            }
        }
    }

    // 2. 原始地址直连（2.5s 短超时，快速失败）
    match build_client(3, UA) {
        Ok(client) => match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(text) = resp.text().await {
                    if !text.is_empty() {
                        return Ok(text);
                    }
                }
            }
            Ok(resp) => errors.push(format!("直连 HTTP {}", resp.status())),
            Err(e) => errors.push(format!("直连失败: {e}")),
        },
        Err(e) => errors.push(e),
    }

    // 3. GitHub API（base64 解码）
    if is_raw_github {
        if let Some(api_url) = convert_raw_to_api(&url) {
            if let Ok(client) = build_client(15, UA) {
                match client
                    .get(&api_url)
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => match resp.json::<serde_json::Value>().await {
                        Ok(json) => {
                            if let Some(content) = json["content"].as_str() {
                                let cleaned: String =
                                    content.chars().filter(|c| !c.is_whitespace()).collect();
                                use base64::Engine;
                                match base64::engine::general_purpose::STANDARD.decode(cleaned) {
                                    Ok(bytes) => match String::from_utf8(bytes) {
                                        Ok(text) if !text.is_empty() => return Ok(text),
                                        Ok(_) => errors.push("GitHub API 内容为空".into()),
                                        Err(e) => errors.push(format!("UTF-8 解码失败: {e}")),
                                    },
                                    Err(e) => errors.push(format!("base64 解码失败: {e}")),
                                }
                            } else {
                                errors.push("GitHub API 无 content 字段".into());
                            }
                        }
                        Err(e) => errors.push(format!("GitHub API 解析失败: {e}")),
                    },
                    Ok(resp) => errors.push(format!("GitHub API HTTP {}", resp.status())),
                    Err(e) => errors.push(format!("GitHub API 失败: {e}")),
                }
            }
        }
    }

    Err(format!("请求失败（{}）", errors.join("；")))
}

/// 通用 HTTP 请求代理：供前端访问 GitHub API（TisHub 订阅市场）
///
/// - 绕开 WebView 的 CORS 限制
/// - 支持自定义请求头（如 `Authorization: Bearer <token>`）
/// - 支持请求体（JSON 字符串）
/// - 非 2xx 时返回带状态码与响应片段的可读错误
#[tauri::command]
async fn http_request(
    method: String,
    url: String,
    headers: Option<std::collections::HashMap<String, String>>,
    body: Option<String>,
) -> Result<String, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持 http/https 地址".into());
    }

    let client = build_client(20, UA)?;
    let parsed_method = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
        .map_err(|e| format!("非法请求方法: {e}"))?;

    let mut req = client
        .request(parsed_method, &url)
        .header("Accept", "application/vnd.github+json");

    if let Some(h) = headers {
        for (k, v) in h {
            if k.eq_ignore_ascii_case("accept") {
                continue;
            }
            req = req.header(k, v);
        }
    }

    if let Some(b) = body {
        req = req
            .header("Content-Type", "application/json")
            .body(b);
    }

    let resp = req.send().await.map_err(|e| format!("请求失败: {e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?;

    if status.is_success() {
        Ok(text)
    } else {
        let snippet: String = text.chars().take(400).collect();
        Err(format!("HTTP {}: {}", status.as_u16(), snippet))
    }
}

/// 拉取结果列表 favicon（按候选源顺序回退）。
///
/// 为什么走 Rust 而不是前端 `<img>`：WebView2 会**无条件跟随操作系统代理**，
/// 不受应用内规则代理约束——开着代理软件时图标会被代理拦掉，且用户关掉
/// 「代理总开关」也无济于事。改由 Rust 拉取后，图标请求与其它后端请求共用
/// 同一套规则代理（命中规则才走系统代理，否则直连），返回 `data:` URL 供
/// 前端 `<img>` 直接显示。前端随后不再发任何网络请求。
#[tauri::command]
async fn fetch_favicon(candidates: Vec<String>) -> Option<String> {
    favicon::fetch(&candidates).await
}

/// 解析 raw.githubusercontent.com URL 为 (owner, repo, ref, path)。
///
/// 支持两种常见写法：
///   - `https://raw.githubusercontent.com/{owner}/{repo}/{branch}/{path...}`
///   - `https://raw.githubusercontent.com/{owner}/{repo}/refs/{heads|tags}/{ref}/{path...}`
///
/// `{path...}` 至少要有一段（URL 指向仓库里的文件）。缺少文件名
/// （如 `owner/repo/branch`、`owner/repo/refs/heads/branch`）时返回 None，
/// 让上层明确地「回退失败」，而不是拼出 `@refs/heads/branch` 这类非法 URL。
fn parse_raw_github_url(url: &str) -> Option<(&str, &str, &str, String)> {
    let rest = url.strip_prefix("https://raw.githubusercontent.com/")?;
    let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() < 4 {
        return None;
    }
    let (owner, repo) = (parts[0], parts[1]);
    let (branch, path_start) = if parts[2] == "refs" {
        // refs/{heads|tags}/{ref}/{path} 至少 6 段
        if parts.len() < 6 || !matches!(parts[3], "heads" | "tags") {
            return None;
        }
        (parts[4], 5)
    } else {
        // {branch}/{path} 至少 4 段
        (parts[2], 3)
    };
    Some((owner, repo, branch, parts[path_start..].join("/")))
}

/// 将 raw.githubusercontent.com URL 转换为 jsDelivr CDN URL
pub(crate) fn convert_raw_to_jsdelivr(url: &str) -> Option<String> {
    let (owner, repo, branch, path) = parse_raw_github_url(url)?;
    Some(format!("https://cdn.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"))
}

/// 将 raw.githubusercontent.com URL 转换为 GitHub API URL
fn convert_raw_to_api(url: &str) -> Option<String> {
    let (owner, repo, branch, path) = parse_raw_github_url(url)?;
    Some(format!(
        "https://api.github.com/repos/{owner}/{repo}/contents/{path}?ref={branch}"
    ))
}

// ===================== 窗口尺寸 =====================
/// 窗口宽度（还原油猴版 `#my_search_box` 的媒体查询分档，见 `我的搜索-7.9.5.js`）：
/// 原脚本用 `position: fixed` + `left/right` 等值百分比让搜索框居中，
/// 并按视口宽度分档取屏幕占比——`>1400px` 取 52%、`>1200px` 取 60%、
/// `>800px` 取 70%、更窄取 80%。桌面版窗口即视口，故以所在显示器宽度作为
/// 分档依据，直接算出目标宽度（不再是固定像素）。
/// 额外用屏幕宽度的 90% 兜底（原脚本无此限制，桌面版避免超宽屏/多显示器下过宽）。
const MIN_WINDOW_WIDTH: f64 = 320.0;
const MAX_SCREEN_WIDTH_RATIO: f64 = 0.9;

/// 原脚本媒体查询分档：屏幕宽度 → 搜索框占屏幕宽度的比例
fn box_width_ratio(screen_w: f64) -> f64 {
    if screen_w > 1400.0 {
        0.52
    } else if screen_w > 1200.0 {
        0.60
    } else if screen_w > 800.0 {
        0.70
    } else {
        0.80
    }
}

/// 把逻辑尺寸吸附到**缩放网格**（k 的整数倍，k = 使 k×scale 为整数的最小整数）。
///
/// 为什么不能只吸附「整数物理像素」（旧实现）：150% 下 1498 物理是整数，但
/// 1498÷1.5=998.667 CSS 是小数——CSS 布局里 `#my_search_box` 边框矩形的边缘
/// 本身就是小数，Chromium 光栅化时对四条边**逐边取整**：贴 x=0/y=0 的左、上边
/// 向外取整变厚，贴视口右/下缘的右、下边向内取整变薄——表现为「右边框比上下
/// 边框细」。无头 Edge 150% 矩阵实测：CSS 整数宽（998/1000/886，即 k=2 的倍数）
/// 四边全 3 设备像素等厚；CSS 小数宽（999/887）右边框 2、其余 3。
///
/// 网格吸附同时保证 **CSS 整数**与**物理整数**：k×n×scale 为整数（k 由缩放的
/// 最简分数分母给出：1.5→2、1.25→4、1.75→4、整数缩放→1）。前端 TS 侧同口径
/// 实现（`src/lib/window-snap.ts`），两侧保证同一数值。
///
/// `mode = Round` 取最近格点（宽度用，偏差对称）；`Ceil` 向上取格点（保留给
/// 宽度类场景与单测）。**高度已不走网格吸附**：改为按设备像素取整，见
/// [`snap_height_to_physical`]（网格吸附会把 48 在 120% 缩放下抬到 50、露出白底）。
#[derive(Clone, Copy, PartialEq)]
enum SnapMode {
    Round,
    /// 仅单测保留：生产代码已无向上吸附网格的高度路径（见 `snap_height_to_physical`）。
    #[cfg_attr(not(test), allow(dead_code))]
    Ceil,
}

fn snap_to_scale_grid(logical: f64, scale: f64, mode: SnapMode) -> f64 {
    if !logical.is_finite() {
        return logical;
    }
    // 网格步长 k：使 k×scale 为整数的最小整数（常见缩放直接查表）
    let k: f64 = scale_grid_step(scale);
    let cells = logical / k;
    let snapped = match mode {
        SnapMode::Round => cells.round(),
        SnapMode::Ceil => cells.ceil(),
    };
    snapped * k
}

/// 缩放网格步长：使 k×scale 为整数的最小整数 k（1.5→2、1.25/1.75→2.25→4、整数缩放→1）。
/// 自定义缩放试 1..=8 的小步长，试不出退化为 1（普通取整，尽力对齐）。
fn scale_grid_step(scale: f64) -> f64 {
    match scale {
        s if (s - 1.0).abs() < 1e-9 || (s - 2.0).abs() < 1e-9 || (s - 3.0).abs() < 1e-9 => 1.0,
        s if (s - 1.5).abs() < 1e-9 || (s - 2.5).abs() < 1e-9 => 2.0,
        s if (s - 1.25).abs() < 1e-9 || (s - 1.75).abs() < 1e-9 || (s - 2.25).abs() < 1e-9 => 4.0,
        s => {
            let mut found = 1.0;
            for i in 1..=8 {
                let kf = i as f64;
                if (kf * s - (kf * s).round()).abs() < 1e-9 {
                    found = kf;
                    break;
                }
            }
            found
        }
    }
}

/// 宽度吸附（round 模式）：保持旧名兼容调用点。
fn snap_to_physical_pixels(logical: f64, scale: f64) -> f64 {
    snap_to_scale_grid(logical, scale, SnapMode::Round)
}

/// 高度取整到「整数设备像素」（向上），**不**吸附 CSS 网格。
///
/// 高度与宽度的诉求不同：宽度吸附网格是为了让 `#my_search_box` 贴视口右缘的
/// 右边框不被逐边取整吃薄；高度这边窗口只要 **≥** 盒子高度，下边框就不会被裁。
/// 若高度也吸附网格，120% 缩放（k=5）下 48 会被抬到 50 —— 多出的 2 逻辑像素
/// 让 `html/body` 的白底从盒子的下边框下面露出来（用户反馈的「搜索框下巴」），
/// 自定义缩放（110%/115% 等，k 更大）还会更严重。
///
/// 取整到设备像素后多出的部分 < 1 设备像素（120% 下约 0.33 CSS px），配合前端
/// `#my_search_box { min-height: 100% }` 落在盒子内部，任何缩放下都不露白。
/// 与前端 `snapHeightToPhysicalPixels` 同口径。
fn snap_height_to_physical(logical: f64, scale: f64) -> f64 {
    if !logical.is_finite() || logical <= 0.0 {
        return logical;
    }
    let s = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    (logical * s).ceil() / s
}

/// 计算主窗口目标宽度（逻辑像素）：按原脚本分档取屏幕占比，
/// 并限制在 [320px, 屏幕宽度 90%] 内。
///
/// `monitor`：由调用方选定并显式传入，与本函数配套的居中定位共用同一块屏幕，
/// 避免多显示器下「按 A 屏定宽、却按 B 屏居中」。
/// 注意 `monitor.size()` 是物理像素，而窗口用 `LogicalSize` 设置，
/// 高 DPI（如 150% 缩放）下必须换算成逻辑宽度，否则分档与 90% 限制都会失真。
/// 最终结果吸附到缩放网格（见 [`snap_to_scale_grid`]：右边框等厚）。
fn target_window_width(monitor: &tauri::Monitor) -> f64 {
    let scale = monitor.scale_factor();
    let screen_w = monitor.size().width as f64 / if scale > 0.0 { scale } else { 1.0 };
    let target = screen_w * box_width_ratio(screen_w);
    let max = (screen_w * MAX_SCREEN_WIDTH_RATIO).max(MIN_WINDOW_WIDTH);
    // 先 clamp 再吸附：吸附后的值可能越过 max 边界，顺序不能反
    snap_to_physical_pixels(target.clamp(MIN_WINDOW_WIDTH, max), scale)
}

/// 按窗口当前所在屏幕计算目标宽度（不重新定位时使用）
fn window_width_for(window: &tauri::WebviewWindow) -> f64 {
    window
        .current_monitor()
        .unwrap_or(None)
        .map(|m| target_window_width(&m))
        .unwrap_or(MIN_WINDOW_WIDTH)
}

/// 调整主窗口尺寸（前端根据结果数量动态展开/收起，高度可变、宽度按屏幕分档）
#[tauri::command]
fn set_window_height(app: tauri::AppHandle, height: f64) {
    if let Some(window) = app.get_webview_window("main") {
        let width = window_width_for(&window);
        // 高度取整到整数设备像素（不吸附缩放网格）：保证窗口 ≥ 内容即可，
        // 网格吸附会在 120% 缩放下把 48 抬到 50、露出白底（见 snap_height_to_physical）。
        let scale = window.scale_factor().unwrap_or(1.0);
        let height = snap_height_to_physical(height, scale);
        let _ = window.set_size(tauri::LogicalSize::new(width, height));
    }
}

/// 获取当前显示器下的屏幕分档宽度（逻辑像素），供前端过渡动画计算目标宽度。
#[tauri::command]
fn get_default_window_width(app: tauri::AppHandle) -> f64 {
    if let Some(window) = app.get_webview_window("main") {
        window_width_for(&window)
    } else {
        MIN_WINDOW_WIDTH
    }
}

/// 登记 / 清除「插件视图自定义窗口尺寸」（逻辑像素；传 null 或非法值即清除）。
///
/// 前端在**进入插件视图**（有记忆尺寸）、**拖拽结束**、以及**退出插件视图**时调用，
/// 把当前该应用的尺寸同步给 Rust。之后每次呼出，`show_main_window` 会在
/// `show()` 之前按它建好窗口并完全居中——呼出瞬间即最终尺寸，不再产生会「窗口先
/// 放大、内容再放大」的尺寸动画。详见 [`PENDING_PLUGIN_VIEW_SIZE`] 的说明。
///
/// 两个参数都可为 null：任一为空/非法即视为「退出插件自定义尺寸」，整体清除。
#[tauri::command]
fn set_main_window_view_size(app: tauri::AppHandle, width: Option<f64>, height: Option<f64>) {
    // 登记/清除都要取整：show_main_window 会按这里的值原样建窗，不取整则呼出
    // 瞬间右边框就被逐边取整吃薄。宽吸附缩放网格（round，见 snap_to_scale_grid）、
    // 高只取整到设备像素（≥ 内容即可，见 snap_height_to_physical）；
    // 与前端 setMainWindowViewSize 同口径。
    let size = match (width, height) {
        (Some(w), Some(h)) if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 => {
            let scale = app
                .get_webview_window("main")
                .and_then(|w| w.scale_factor().ok())
                .filter(|s| *s > 0.0)
                .unwrap_or(1.0);
            Some((
                snap_to_scale_grid(w, scale, SnapMode::Round),
                snap_height_to_physical(h, scale),
            ))
        }
        _ => None,
    };
    set_pending_plugin_view_size(size);
}

/// 当前生效的窗口尺寸动画令牌（0 = 无动画）。
///
/// 每次 `animate_window_size` 递增它并把新值交给自己的线程；线程每帧比对
/// 「自己的令牌 == 全局当前令牌」，不等则说明已有更新的动画抢占了它，线程立即
/// 退出（不碰窗口），从而避免多个动画同时改尺寸互相打架。语义与前端
/// `cancelWindowResizeAnimation` 对齐：新动画天然取消旧动画。
static WINDOW_ANIM_TOKEN: AtomicU64 = AtomicU64::new(0);
/// 递增该令牌即可取消当前动画（前端 cancelWindowResizeAnimation 调用）。
#[tauri::command]
fn cancel_window_resize_animation() {
    WINDOW_ANIM_TOKEN.fetch_add(1, Ordering::SeqCst);
}

/// 以动画方式把主窗口从 (w0,h0) 过渡到 (w1,h1)，时长 duration_ms。
///
/// ## 为什么放在 Rust 而不是前端 rAF
///
/// 早期前端实现每帧 fire-and-forget 调 `getCurrentWindow().setSize()`：60fps 的
/// 跨进程 IPC（JS→wry→tao→Win32）不等返回就连发，原生端缩放指令堆积，表现为
/// 明显卡顿。这里把逐帧循环搬到**原生线程**：前端只发一次 IPC，此后由 Rust 按帧
/// 直接 `set_size`，无往返、无堆积。
///
/// ## 为什么能「严格内容跟随」
///
/// 每帧改的是**窗口**尺寸，内容（`#my_search_box` 等）靠 CSS `height:100%` 解析
/// WebView 视口自然铺满——窗口与内容同帧变化，不会出现「窗口先放大、内容再放大」
/// 的二次观感（那正是「窗口一次性到位 + 内容 transform 补间」方案的问题）。
///
/// 令牌机制见 `WINDOW_ANIM_TOKEN`：新动画抢占旧动画。
#[tauri::command]
fn animate_window_size(
    app: tauri::AppHandle,
    from_width: f64,
    from_height: f64,
    to_width: f64,
    to_height: f64,
    duration_ms: f64,
) {
    // 目标非法直接忽略（与前端守卫一致）。目标值由前端取整后下发（tauri-bridge
    // 的 animateWindowSize），这里再兜底取整一次：前端可能缺取整逻辑（旧版本页面），
    // 中间帧不做取整（逐帧小步本来就在半像素上游走），但**终点帧必须落在设备像素上**，
    // 否则动画结束瞬间右边框被逐边取整吃薄、高度余量露白（见 snap_height_to_physical）。
    if !to_width.is_finite() || !to_height.is_finite() || to_width <= 0.0 || to_height <= 0.0 {
        return;
    }
    let scale = app
        .get_webview_window("main")
        .and_then(|w| w.scale_factor().ok())
        .filter(|s| *s > 0.0)
        .unwrap_or(1.0);
    let to_width = snap_to_scale_grid(to_width, scale, SnapMode::Round);
    let to_height = snap_height_to_physical(to_height, scale);
    // 领取新令牌：旧动画线程会在下一帧发现令牌不匹配而自行退出
    let token = WINDOW_ANIM_TOKEN.fetch_add(1, Ordering::SeqCst) + 1;
    let start_w = if from_width.is_finite() && from_width > 0.0 {
        from_width
    } else {
        to_width
    };
    let start_h = if from_height.is_finite() && from_height > 0.0 {
        from_height
    } else {
        to_height
    };
    let duration = duration_ms.max(1.0);
    std::thread::spawn(move || {
        let step = std::time::Duration::from_millis(16);
        let begin = std::time::Instant::now();
        loop {
            // 被更新的动画抢占 → 立即退出，不再碰窗口
            if WINDOW_ANIM_TOKEN.load(Ordering::SeqCst) != token {
                return;
            }
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            let elapsed = begin.elapsed().as_secs_f64() * 1000.0;
            let t = (elapsed / duration).min(1.0);
            // ease-out cubic：快起慢收，与前端既有体感一致
            let ease = 1.0 - (1.0 - t).powi(3);
            let w = start_w + (to_width - start_w) * ease;
            let h = start_h + (to_height - start_h) * ease;
            let _ = window.set_size(tauri::LogicalSize::new(w, h));
            if t >= 1.0 {
                return;
            }
            std::thread::sleep(step);
        }
    });
}

/// 收起主窗口：先收回搜索框高度（避免下次呼出残留高窗口），再隐藏。
///
/// 失焦隐藏与「点窗口外就收起」的兜底共用这一份实现——两处若各写一套，
/// 很容易一边改了高度、另一边忘了，出现「有时收起后还是高窗口」。
pub(crate) fn collapse_and_hide(window: &tauri::WebviewWindow) {
    collapse_main_window(window);
    let _ = window.hide();
    // 通知前端：窗口已不可见，把「下次呼出本就要复位」的状态提前清掉
    //（详情视图/安装弹窗由前端判定跳过，保持原样还原）。
    let _ = window.app_handle().emit(EVENT_MAIN_WINDOW_HIDDEN, ());
}

/// 把主窗口收回到搜索框高度（隐藏时调用，避免下次呼出残留上次的高窗口）
fn collapse_main_window(window: &tauri::WebviewWindow) {
    let width = window_width_for(window);
    // 高度取整到整数设备像素：48 CSS 在 130% 下是 62.4 设备像素，系统若向下取整
    // 成 62，盒子的最后 0.4 设备像素（正是下边框）会被窗口底边裁掉，四条边就不等厚了。
    let scale = window.scale_factor().unwrap_or(1.0);
    let height = snap_height_to_physical(COLLAPSED_WINDOW_HEIGHT, scale);
    let _ = window.set_size(tauri::LogicalSize::new(width, height));
}

/// 把主窗口位置复位到常态（水平居中 + 顶部约屏高 22%），并把宽度复位成屏幕分档。
///
/// 用途：退出**插件视图**时调用。插件页允许用户拖拽改窗口大小并会按自己的
/// 规则把窗口移到自定义位置（见前端 App.vue 的 applyPluginWindowSize），退出后
/// 必须回到普通搜索窗的位置——否则窗口会停在插件页那次居中/拖拽留下的位置。
///
/// 为什么放在 Rust 而不是前端复刻公式：常态定位口径（含多显示器 origin 偏移、
/// 高 DPI 缩放换算、y = min(屏高×0.22, 屏高−窗高)）已经在 `position_window_top_center`
/// 里实现且被 `show_main_window` 使用；复用它能保证「退出插件」与「呼出窗口」
/// 落点完全一致。前端 centeredPosition 的 y 用的是「剩余空间×0.22」，两者不同，
/// 不能互相替代。
///
/// 只改宽度与位置，**不改高度**——高度仍由前端随后按内容下发（保持既有节奏）。
/// y 的计算需要当前窗口高度参与（min 的那一项），这里先用当前实际高度参与定位，
/// 前端紧接着的 set_window_height 只改尺寸不改位置，最终落点即为常态位置。
#[tauri::command]
fn reset_main_window_position(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let logical_width = window_width_for(&window);
        // 用当前实际高度参与居中（只影响 y 的 min 分支，退出瞬间高度通常已由前端
        // 定好；即便略有偏差也只是几像素，下一次 set_window_height 不再动位置）。
        let scale = window.scale_factor().unwrap_or(1.0);
        let scale = if scale > 0.0 { scale } else { 1.0 };
        let logical_height = window
            .outer_size()
            .map(|s| s.height as f64 / scale)
            .unwrap_or(COLLAPSED_WINDOW_HEIGHT);
        let _ = window.set_size(tauri::LogicalSize::new(logical_width, logical_height));
        if let Some(monitor) = target_monitor(&window) {
            position_window_top_center(&window, &monitor, logical_width);
        } else {
            // 取不到显示器时退回系统居中（与 show_main_window 的兜底一致）
            let _ = window.center();
        }
    }
}


// ===================== 命令 =====================
/// 打开外部链接（默认浏览器）
#[tauri::command]
async fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 应用退出
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// 打开独立设置窗口
///
/// 桌面版的设置是独立窗口，而主窗口是置顶悬浮窗（alwaysOnTop），
/// 若不先收起，主窗口会盖在设置窗口上（油猴版是同一页面内的面板，不存在此问题）。
/// 所以打开设置前先把主窗口收起，观感与旧版「失焦即隐藏」一致。
///
/// **必须是 async 命令**：Tauri 官方文档（WebviewWindowBuilder 的 Known issues）明确说明：
/// 在 Windows 上，同步命令中创建 webview 窗口会发生**死锁**（WebView2 已知问题，wry#583）。
/// 同步命令运行在事件循环线程上，而 `builder.build()` 创建 WebView2 需要事件循环
/// 继续运转来派发窗口创建/导航消息，两者互相等待 → 窗口停留在 about:blank、
/// 永不导航、页面永久空白且 Esc 无法关闭（用户反馈的「设置页空白卡死」）。
/// 改成 async 后命令体在异步运行时线程执行，事件循环保持自由，窗口正常创建。
#[tauri::command]
async fn open_config_window(app: tauri::AppHandle) {
    use tauri::window::Color;
    use tauri::WebviewWindowBuilder;

    if let Some(main) = app.get_webview_window("main") {
        if main.is_visible().unwrap_or(false) {
            // 与失焦隐藏同一条路径：收起高度 + 隐藏 + 广播「已隐藏」，
            // 让搜索窗在设置窗口打开期间就完成提前复位（下次呼出是干净搜索框）。
            // 详情视图/安装弹窗由前端判定跳过，不会被这里清掉。
            collapse_and_hide(&main);
        }
    }

    let (pref, is_dark) = current_theme(&app);
    let native = native_theme(pref);

    if let Some(win) = app.get_webview_window("config") {
        // 先设置原生主题与底色再 show：WebView2 的 prefers-color-scheme 跟随窗口主题，
        // 如果 show 后再 set_theme，页面内联脚本读到的 matchMedia 值与实际不匹配，
        // 导致 initTheme 时发生 class 切换 + 事件派发 = 频闪。
        // （system 档 native=None：跟随系统，与页面内联脚本读到的 matchMedia 同源）
        let _ = win.set_theme(native);
        let _ = win.set_background_color(Some(if is_dark {
            Color(31, 33, 37, 255) // #1f2125 —— 与深色主题 --surface 一致
        } else {
            Color(245, 246, 248, 255) // #f5f6f8 —— 与浅色主题 --surface 一致
        }));
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    // 按当前主题给 WebView 铺一层同色底：页面首帧渲染前（HTML/JS 尚未执行）
    // 露出的是 WebView 自身的背景色，默认是白色，会在深色下造成「先白一下
    // 再变深色」的闪白。取自前端上报值 / 落盘偏好 / 系统兜底（见 current_theme）。
    let background = if is_dark {
        Color(31, 33, 37, 255) // #1f2125 —— 与深色主题 --surface 一致
    } else {
        Color(245, 246, 248, 255) // #f5f6f8 —— 与浅色主题 --surface 一致
    };

    let config_url = tauri::WebviewUrl::App("config.html".into());
    // 注意：不要为配置窗口设置自定义 data_directory。
    // Tauri 默认以 app identifier 作为 WebView 数据目录，两个窗口共享同一份
    // localStorage（Windows/macOS 会自动同步），订阅列表才能互通。
    //
    // .disable_drag_drop_handler()：在 Windows 上必须禁用 Tauri 的原生文件拖放
    // 处理器，否则它会拦截「订阅总览」条块的 HTML5 拖拽（dragstart/drop 等），
    // 导致用户无法通过鼠标拖拽调整订阅顺序。
    // 详见 Tauri 文档 dragDropEnabled：Disabling it is required to use
    // HTML5 drag and drop on the frontend on Windows.
    //
    // 不设 .visible(true)：先 build 并在 show 前设好 set_theme，确保页面内联脚本
    // 读到与 background_color 一致的 prefers-color-scheme，避免首帧类不匹配。
    let win = WebviewWindowBuilder::new(&app, "config", config_url)
        .disable_drag_drop_handler()
        .title("我的搜索 - 设置")
        // 设置窗口：横向布局（左菜单 + 右内容），宽度明显大于高度
        .inner_size(880.0, 600.0)
        .min_inner_size(600.0, 420.0)
        .resizable(true)
        .center()
        .decorations(true)
        .background_color(background)
        .build();
    let win = match win {
        Ok(win) => win,
        Err(e) => {
            eprintln!("创建配置窗口失败: {e}");
            return;
        }
    };
    // 在显示窗口前设置原生主题：使 WebView2 的 prefers-color-scheme 与 background
    // 从一开始就一致，页面内联脚本不会读到错误的值。
    let _ = win.set_theme(native);
    let _ = win.show();
    let _ = win.set_focus();
}

// ===================== 版本更新 =====================

/// 版本更新信息
#[derive(serde::Serialize, serde::Deserialize)]
struct UpdateInfo {
    /// 是否有新版本
    has_update: bool,
    /// 最新版本号（无更新时为空）
    latest_version: String,
    /// 当前版本号
    current_version: String,
    /// 下载地址（无更新时为空）
    download_url: String,
    /// 发布页地址
    release_url: String,
    /// 检查是否失败（网络异常 / 三个数据源全部不可用时为 true）。
    ///
    /// 必须与「确实已是最新」区分：`has_update=false, check_failed=true` 表示
    /// 「没查到」，前端要提示失败而不是谎报「已是最新」。
    #[serde(default)]
    check_failed: bool,
}

/// 下载进度（实时推送到前端）
#[derive(serde::Serialize, Clone)]
struct DownloadProgress {
    /// 已下载字节
    downloaded: u64,
    /// 总字节（0 表示未知）
    total: u64,
    /// 百分比（0-100，总字节未知时为 0）
    percent: u8,
    /// 状态：downloading / done / error
    status: String,
    /// 错误信息（status=error 时）
    error: Option<String>,
}

/// 一个 Release 资产（文件名 + 下载直链）。
#[derive(Debug, Clone, PartialEq)]
struct ReleaseAsset {
    name: String,
    url: String,
}

/// 版本数据源解析结果：最新版本号 + 发布页 + （可能为空的）资产清单。
type ReleaseInfo = (String, String, Vec<ReleaseAsset>);

/// 检查 GitHub Releases 是否有新版本。
///
/// **多源回退**（任一源成功即返回，全部失败则如实返回 `check_failed=true`）：
///   1. GitHub API `GET /repos/{owner}/{repo}/releases/latest`
///      —— 唯一带 `assets` 的源，但未认证限额只有 60 次/小时/IP，且国内常被重置；
///   2. `https://github.com/{owner}/{repo}/releases.atom`
///      —— 无速率限制的 Atom 订阅，取首个 entry 即最新正式版；
///   3. jsDelivr data API `GET https://data.jsdelivr.com/v1/packages/gh/{owner}/{repo}/resolved`
///      —— 国内可达的 CDN（与本项目订阅链路回退策略一致）。
///
/// 之所以要回退：旧实现只看源 1，一旦它被限流/超时/被墙就静默返回
/// `has_update=false`，前端因此谎报「已是最新」——这正是「GitHub 已发 v7.9.17、
/// 客户端却检测为最新」的根因。现在失败会显式上报（`check_failed`），
/// 且只要 Atom / jsDelivr 任一可达仍能发现新版本。
#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    // 当前版本取 tauri.conf.json 的版本（app.package_info()），而**不是**
    // CARGO_PKG_VERSION：两者可能漂移（发版只升 package.json + tauri.conf.json、
    // 忘了 Cargo.toml 时，更新检查会拿旧版本去比 → 永远提示「有新版本」，
    // 且更新后也不消失）。tauri.conf.json 才是安装包与关于页展示的权威版本。
    let current = app.package_info().version.to_string();
    let owner = "My-Search";
    let repo = "my-search-desktop";
    let mut errors: Vec<String> = Vec::new();

    // 依次尝试三个数据源，任一成功即停止。
    let mut found: Option<ReleaseInfo> = None;

    // 1) GitHub API（唯一带 assets 的源，优先）
    match fetch_api_release(owner, repo).await {
        Ok(info) => found = Some(info),
        Err(e) => errors.push(format!("GitHub API: {e}")),
    }

    // 2) releases.atom（无速率限制）
    if found.is_none() {
        match fetch_atom_release(owner, repo).await {
            Ok(info) => found = Some(info),
            Err(e) => errors.push(format!("Atom: {e}")),
        }
    }

    // 3) jsDelivr data API（国内 CDN）
    if found.is_none() {
        match fetch_jsdelivr_release(owner, repo).await {
            Ok(info) => found = Some(info),
            Err(e) => errors.push(format!("jsDelivr: {e}")),
        }
    }

    let Some((latest, release_url, mut assets)) = found else {
        // 三个源全部失败：如实上报「检查失败」，绝不谎报「已是最新」。
        eprintln!("[check_update] 所有数据源均失败: {}", errors.join("；"));
        return Ok(UpdateInfo {
            has_update: false,
            latest_version: String::new(),
            current_version: current,
            download_url: String::new(),
            release_url: String::new(),
            check_failed: true,
        });
    };

    let has_update = compare_versions(&latest, &current) > 0;

    if !has_update {
        return Ok(UpdateInfo {
            has_update: false,
            latest_version: latest,
            current_version: current,
            download_url: String::new(),
            release_url,
            check_failed: false,
        });
    }

    // 走 Atom / jsDelivr 时拿不到资产清单，按当前 tag 补拉一次 expanded_assets 页面。
    if assets.is_empty() {
        match fetch_assets_from_html(owner, repo, &latest).await {
            Ok(a) => assets = a,
            Err(e) => errors.push(format!("资产清单: {e}")),
        }
    }

    // 按平台 + 架构挑选安装包（修正旧实现「取第一个 .dmg，macOS 上可能给 x64
    // 机器下发 aarch64 包」的问题）。
    let download_url = pick_asset(&assets, platform_ext(), arch_aliases()).unwrap_or_default();

    Ok(UpdateInfo {
        has_update: true,
        latest_version: latest,
        current_version: current,
        download_url,
        release_url,
        check_failed: false,
    })
}

/// 拉取 GitHub API 的 latest release（唯一带 assets 的源）。
async fn fetch_api_release(owner: &str, repo: &str) -> Result<ReleaseInfo, String> {
    let api_url = format!("https://api.github.com/repos/{owner}/{repo}/releases/latest");
    let client = build_client(10, UA)?;
    let resp = client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        // 限流(403) / 无 Release(404) 等：交给上层继续尝试其它源。
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    parse_api_release(&json).ok_or_else(|| "响应缺少 tag_name".to_string())
}

/// 拉取 releases.atom（无速率限制），取首个 entry。
async fn fetch_atom_release(owner: &str, repo: &str) -> Result<ReleaseInfo, String> {
    let url = format!("https://github.com/{owner}/{repo}/releases.atom");
    let client = build_client(10, UA)?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let text = resp.text().await.map_err(|e| e.to_string())?;
    let (tag, release_url) =
        parse_atom_latest(&text).ok_or_else(|| "Atom 中没有可解析的 entry".to_string())?;
    Ok((tag, release_url, Vec::new()))
}

/// 拉取 jsDelivr data API 的 resolved 版本（国内可达）。
async fn fetch_jsdelivr_release(owner: &str, repo: &str) -> Result<ReleaseInfo, String> {
    let url = format!("https://data.jsdelivr.com/v1/packages/gh/{owner}/{repo}/resolved");
    let client = build_client(10, UA)?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let version = parse_jsdelivr_version(&json).ok_or_else(|| "响应缺少 version".to_string())?;
    let release_url = format!("https://github.com/{owner}/{repo}/releases/tag/v{version}");
    Ok((version, release_url, Vec::new()))
}

/// 从 `releases/expanded_assets/{tag}` 页面解析资产直链（Atom/jsDelivr 源
/// 拿不到 assets 时的补充）。
async fn fetch_assets_from_html(owner: &str, repo: &str, version: &str) -> Result<Vec<ReleaseAsset>, String> {
    let tag = format!("v{version}");
    let url = format!("https://github.com/{owner}/{repo}/releases/expanded_assets/{tag}");
    let client = build_client(10, UA)?;
    let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let html = resp.text().await.map_err(|e| e.to_string())?;
    Ok(parse_assets_from_html(&html))
}

/// 解析 GitHub API latest release JSON → (版本号, 发布页, 资产清单)。
fn parse_api_release(json: &serde_json::Value) -> Option<ReleaseInfo> {
    let tag = json["tag_name"].as_str()?.trim_start_matches('v').to_string();
    if tag.is_empty() {
        return None;
    }
    let release_url = json["html_url"].as_str().unwrap_or("").to_string();
    let assets = json["assets"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|a| {
                    let name = a["name"].as_str()?.to_string();
                    let url = a["browser_download_url"].as_str()?.to_string();
                    Some(ReleaseAsset { name, url })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some((tag, release_url, assets))
}

/// 解析 releases.atom，取首个 `<entry>` 的 tag 与发布页链接。
///
/// entry 形如：
/// ```xml
/// <entry>
///   <id>tag:github.com,2008:Repository/…/v7.9.17</id>
///   <link rel="alternate" type="text/html"
///         href="https://github.com/{owner}/{repo}/releases/tag/v7.9.17"/>
/// </entry>
/// ```
fn parse_atom_latest(xml: &str) -> Option<(String, String)> {
    let start = xml.find("<entry>")?;
    let rest = &xml[start..];
    let end = rest.find("</entry>").unwrap_or(rest.len());
    let entry = &rest[..end];
    let href = extract_href(entry)?;
    let tag = href.rsplit("/tag/").next()?.trim_end_matches('/').to_string();
    if tag.is_empty() {
        return None;
    }
    Some((tag.trim_start_matches('v').to_string(), href))
}

/// 解析 jsDelivr resolved 响应 → 版本号。
fn parse_jsdelivr_version(json: &serde_json::Value) -> Option<String> {
    let v = json["version"].as_str()?.trim().trim_start_matches('v');
    if v.is_empty() {
        None
    } else {
        Some(v.to_string())
    }
}

/// 从 expanded_assets HTML 中抓取所有 `/releases/download/…` 资产直链。
fn parse_assets_from_html(html: &str) -> Vec<ReleaseAsset> {
    let mut out: Vec<ReleaseAsset> = Vec::new();
    let mut search_from = 0usize;
    while let Some(rel) = html[search_from..].find("href=\"") {
        let start = search_from + rel + "href=\"".len();
        let Some(quote_rel) = html[start..].find('"') else {
            break;
        };
        let target = &html[start..start + quote_rel];
        search_from = start + quote_rel + 1;
        // 只收 releases/download 资产；页面里的 tag 链接等一律跳过。
        if !target.contains("/releases/download/") {
            continue;
        }
        // href 通常是站内绝对路径 `/owner/repo/releases/download/...`，
        // 少数情况下可能是完整 URL；统一拼成可下载的绝对地址。
        let url = if target.starts_with("http://") || target.starts_with("https://") {
            target.to_string()
        } else if target.starts_with('/') {
            format!("https://github.com{target}")
        } else {
            continue;
        };
        let name = target.rsplit('/').next().unwrap_or("");
        if name.is_empty() {
            continue;
        }
        out.push(ReleaseAsset {
            name: name.to_string(),
            url,
        });
    }
    out
}

/// 取字符串里第一个 `href="…"` 的值。
fn extract_href(s: &str) -> Option<String> {
    let start = s.find("href=\"")? + "href=\"".len();
    let end = s[start..].find('"')? + start;
    Some(s[start..end].to_string())
}

/// 当前平台安装包后缀。
///
/// Windows 保持 `.msi`：应用内升级走 `msiexec` 的免交互参数（见
/// `installer_args`），与既有安装（历史上一直下发 `.msi`）同族，属原地升级，
/// 不会产生「MSI 装到 NSIS 安装之上」的双份卸载项。
fn platform_ext() -> &'static str {
    if cfg!(target_os = "windows") {
        ".msi"
    } else if cfg!(target_os = "macos") {
        ".dmg"
    } else {
        ".AppImage"
    }
}

/// 当前架构在资产名中的别名（各平台命名不统一）。
fn arch_aliases() -> &'static [&'static str] {
    if cfg!(target_arch = "x86_64") {
        &["x64", "x86_64", "amd64"]
    } else if cfg!(target_arch = "aarch64") {
        &["aarch64", "arm64"]
    } else {
        &[]
    }
}

/// 按「平台后缀 + 架构别名」挑选安装包，返回下载直链。
///
/// 两级匹配：先要求后缀与架构都命中；架构匹配不到时退回「只看后缀」，
/// 以兼容未标注架构（或别名未覆盖）的资产。全都不中返回 `None`。
fn pick_asset(assets: &[ReleaseAsset], ext: &str, arch: &[&str]) -> Option<String> {
    let suffix_hits: Vec<&ReleaseAsset> = assets
        .iter()
        .filter(|a| a.name.to_lowercase().ends_with(&ext.to_lowercase()))
        .collect();

    // 1) 后缀 + 架构
    for a in &suffix_hits {
        let lower = a.name.to_lowercase();
        if arch.iter().any(|alias| lower.contains(&alias.to_lowercase())) {
            return Some(a.url.clone());
        }
    }
    // 2) 仅后缀（架构未标注时的兜底）
    suffix_hits.first().map(|a| a.url.clone())
}

/// 语义化版本比较：a > b 返回正数，a == b 返回 0，a < b 返回负数。
/// 支持 `x.y.z` / `vx.y.z` / `x.y.z-beta` 等常见格式。
///
/// `pub(crate)`：备份还原的「插件版本守卫」也用它（`backup::restore_plugins`）。
pub(crate) fn compare_versions(a: &str, b: &str) -> i32 {
    fn parse_segments(v: &str) -> Vec<i32> {
        v.trim_start_matches('v')
            .split(&['.', '-', '+', '_'][..])
            .filter_map(|s| s.parse::<i32>().ok())
            .collect()
    }
    let sa = parse_segments(a);
    let sb = parse_segments(b);
    for i in 0..sa.len().max(sb.len()) {
        let va = sa.get(i).copied().unwrap_or(0);
        let vb = sb.get(i).copied().unwrap_or(0);
        if va != vb {
            return va - vb;
        }
    }
    0
}

/// 下载更新文件到系统临时目录，并通过事件实时推送进度。
///
/// 下载完成后自动用系统默认程序打开安装文件（由用户确认安装）。
#[tauri::command]
async fn start_update_download(
    app: tauri::AppHandle,
    download_url: String,
) -> Result<(), String> {
    if download_url.is_empty() {
        return Err("下载地址为空".into());
    }

    // 从 URL 中提取文件名，并做安全处理：
    // - 过滤掉路径穿越段（..）
    // - 仅保留安全的 basename，丢弃路径前缀
    let raw_name = download_url.split('/').last().unwrap_or("update.msi");
    let safe_name = raw_name
        .split(['/', '\\'])
        .filter(|s| *s != ".." && *s != ".")
        .last()
        .unwrap_or("update.msi");
    let file_name = if safe_name.is_empty() { "update.msi" } else { safe_name };
    let temp_dir = std::env::temp_dir();
    let dest_path = temp_dir.join(file_name);

    let client = build_client(300, UA)?;
    let resp = client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| format!("下载请求失败: {e}"))?;

    // 必须检查 HTTP 状态码：404/5xx 时 body 是错误页面 HTML，
    // 不能把它当作安装文件保存（否则 open_installer 会打开一个 HTML）。
    if !resp.status().is_success() {
        return Err(format!("下载失败（HTTP {}）", resp.status().as_u16()));
    }

    // 文件大小上限：500 MB（防止无 Content-Length 的分块传输耗尽磁盘）
    const MAX_DOWNLOAD_BYTES: u64 = 500 * 1024 * 1024;
    if let Some(cl) = resp.content_length() {
        if cl > MAX_DOWNLOAD_BYTES {
            return Err(format!("安装文件过大（{} 字节），超过 500 MB 上限", cl));
        }
    }

    let total = resp.content_length().unwrap_or(0);
    let mut downloaded: u64 = 0;

    // 使用 futures-util 做流式下载
    use futures_util::StreamExt;

    let stream = resp.bytes_stream();
    let mut file = tokio::fs::File::create(&dest_path)
        .await
        .map_err(|e| format!("创建临时文件失败: {e}"))?;

    // 推送进度更新
    fn emit_progress(
        app: &tauri::AppHandle,
        downloaded: u64,
        total: u64,
        status: &str,
        error: Option<String>,
    ) {
        let percent = if total > 0 {
            ((downloaded as f64 / total as f64) * 100.0) as u8
        } else {
            0
        };
        let _ = app.emit(
            "update://progress",
            DownloadProgress {
                downloaded,
                total,
                percent,
                status: status.to_string(),
                error,
            },
        );
    }

    tokio::pin!(stream);
    while let Some(chunk) = stream.next().await {
        let data = chunk.map_err(|e| format!("下载数据流错误: {e}"))?;
        downloaded += data.len() as u64;
        // 流式下载期间也检查文件大小上限（无 Content-Length 时尤其重要）
        if downloaded > MAX_DOWNLOAD_BYTES {
            return Err("下载文件超过 500 MB 上限，已中止".into());
        }
        use tokio::io::AsyncWriteExt;
        file.write_all(&data)
            .await
            .map_err(|e| format!("写入文件失败: {e}"))?;
        emit_progress(&app, downloaded, total, "downloading", None);
    }

    // 下载完成
    emit_progress(&app, downloaded, total, "done", None);

    // 通知前端下载完成并携带本地文件路径（由前端控制何时打开安装程序）
    let dest_str = dest_path.to_string_lossy().to_string();

    // 保存安装文件路径供 open_installer 使用
    // 中毒时取内部值（Mutex 只存 Option<String>，无复杂不变式）
    let state = app.state::<DownloadedInstallerPath>();
    let mut guard = match state.0.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    guard.replace(dest_str.clone());

    let _ = app.emit(
        "update://complete",
        serde_json::json!({ "path": dest_str }),
    );

    Ok(())
}

/// 安装包种类（决定用哪种「免交互原地升级」方式启动）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum InstallerKind {
    /// Windows MSI（perMachine；历史版本一直下发它）
    Msi,
    /// Windows NSIS 安装器（currentUser）
    Nsis,
    /// 其它平台（.dmg / .AppImage）：没有免交互开关，交给系统默认处理器
    Other,
}

/// 由文件路径判断安装包种类（纯函数，便于单测）
#[cfg_attr(not(windows), allow(dead_code))]
fn installer_kind(path: &str) -> InstallerKind {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".msi") {
        InstallerKind::Msi
    } else if lower.ends_with(".exe") {
        InstallerKind::Nsis
    } else {
        InstallerKind::Other
    }
}

/// 含空格的参数加双引号（msiexec / NSIS 都按 Windows 命令行规则拆分参数）
#[cfg_attr(not(windows), allow(dead_code))]
fn quote_arg(arg: &str) -> String {
    if arg.contains(' ') {
        format!("\"{arg}\"")
    } else {
        arg.to_string()
    }
}

/// 免交互原地升级的启动参数（纯函数，便于单测）。
///
/// 目标：升级时**不再让用户选安装路径、也不再翻向导页**，直接装回原目录。
///
/// - MSI：`/i <msi> /passive /promptrestart AUTOLAUNCHAPP=True`
///   `/passive` 把 UI 级别降为 basic —— WiX 整段向导（含 InstallDirDlg 选目录页）
///   被跳过，只剩进度条；安装目录由模板的 AppSearch 从
///   `HKCU\Software\mysearch\MySearch\InstallDir` 读回，于是原地覆盖升级；
///   `AUTOLAUNCHAPP=True` 让装完自动把应用拉起来。参数与 Tauri 官方 updater 的
///   Windows MSI 分支一致（tauri-plugin-updater 的 `updater_parameters`）。
/// - NSIS：`/P`（passive）+ `/UPDATE`（更新分支：不卸载旧的、不重建快捷方式）
///   + `/R`（装完重启应用）。模板的 `RestorePreviousInstallLocation` 会从注册表
///   读回原目录；且 `/P` 下 `CheckIfAppIsRunning` 会**静默结束**旧进程，
///   不弹「请先关闭应用」。
#[cfg_attr(not(windows), allow(dead_code))]
fn installer_args(kind: InstallerKind, path: &str) -> Vec<String> {
    match kind {
        InstallerKind::Msi => vec![
            "/i".to_string(),
            quote_arg(path),
            "/passive".to_string(),
            "/promptrestart".to_string(),
            "AUTOLAUNCHAPP=True".to_string(),
        ],
        InstallerKind::Nsis => vec!["/P".to_string(), "/UPDATE".to_string(), "/R".to_string()],
        InstallerKind::Other => Vec::new(),
    }
}

/// Windows：按「免交互原地升级」参数用 ShellExecuteW 启动安装程序。
///
/// 必须走 ShellExecuteW 而不是 `Command::new`：perMachine 的 MSI 需要提权，
/// 只有经过 shell 才会弹 UAC 并拿到管理员令牌（直接 CreateProcess 会以
/// ERROR_ELEVATION_REQUIRED(740) 失败）。这也是 Tauri 官方 updater 的做法。
/// 另外**不等待**安装结束：`/passive` 的进度条属于安装程序自己，
/// 本进程马上退出，才不会让 MSI 因文件占用转而走 Restart Manager。
#[cfg(windows)]
fn spawn_installer_windows(path: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOW;

    let kind = installer_kind(path);
    // MSI 交给 msiexec（用绝对路径，避免被同名程序抢先）；NSIS 直接跑安装器自身
    let file = match kind {
        InstallerKind::Msi => {
            let root = std::env::var("SYSTEMROOT").unwrap_or_else(|_| "C:\\Windows".to_string());
            format!("{root}\\System32\\msiexec.exe")
        }
        _ => path.to_string(),
    };
    let params = installer_args(kind, path).join(" ");

    let wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let verb = wide("open");
    let file_w = wide(&file);
    let params_w = wide(&params);

    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file_w.as_ptr(),
            params_w.as_ptr(),
            std::ptr::null(),
            SW_SHOW,
        )
    };
    // ShellExecuteW 约定：返回值 > 32 才算成功，<= 32 是错误码
    let code = ret as isize;
    if code <= 32 {
        return Err(format!("启动安装程序失败（ShellExecuteW 返回 {code}）"));
    }
    Ok(())
}

/// 启动安装程序；Windows 上会在启动成功后**结束本进程**（不返回）。
///
/// 事件语义：Windows 上安装包要覆盖正在运行的 exe/dll，本进程不退会让 MSI 转而
/// 走 Restart Manager（弹「应关闭以下程序」）或改成重启后替换——那正是本次要消除
/// 的交互。插件子进程由 Job Object（KILL_ON_JOB_CLOSE）内核级兜底，硬退出不留孤儿。
#[cfg(windows)]
fn launch_installer(_app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    spawn_installer_windows(path)?;
    // exit 永不返回：既表达「到这里就结束」，也满足返回类型
    std::process::exit(0)
}

/// 非 Windows（.dmg / .AppImage）与安装器之间没有等价的免交互开关：
/// 保持原行为（交给系统默认处理器），也**不**退出进程——例如 .dmg 只是挂载镜像，
/// 退出应用反而让用户手里什么都没有。
#[cfg(not(windows))]
fn launch_installer(app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("打开安装文件失败: {e}"))
}

/// 打开已下载好的安装文件（由用户在界面点击「安装更新」时调用）。
/// 会先校验文件是否存在，若不存在则返回错误信息。
///
/// Windows 上升级是**免交互**的：不选安装路径、不翻向导页，直接装回原目录并自动
/// 重启应用（见 `installer_args` / `launch_installer`）。
#[tauri::command]
fn open_installer(app: tauri::AppHandle) -> Result<(), String> {
    let path = {
        let state = app.state::<DownloadedInstallerPath>();
        let guard = match state.0.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        guard.clone()
    }
    .ok_or_else(|| "尚未下载安装文件".to_string())?;

    if !std::path::Path::new(&path).exists() {
        return Err("安装文件已丢失，请重新下载".to_string());
    }

    launch_installer(&app, &path)
}

/// 获取「开机自启动」当前状态（供「设置 → 常规设置」展示）
#[tauri::command]
fn get_autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    is_autostart_enabled(&app)
}

/// 设置「开机自启动」并立即生效（Windows 上写 HKCU Run 启动项）
#[tauri::command]
fn set_autostart_enabled_cmd(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    set_autostart_enabled(&app, enabled)?;
    write_autostart_pref(&app, enabled);
    // 自启动属「可备份设置」：通知常驻主窗口安排一轮同步
    crate::sync_service::notify_data_changed(&app);
    Ok(())
}

/// 获取「Alt+点击文件快速带入」开关（供「设置 → 常规设置」展示）
#[tauri::command]
fn get_alt_click_enabled() -> bool {
    alt_click::is_enabled()
}

/// 设置「Alt+点击文件快速带入」并立即生效（钩子常驻，内存置位即切换，
/// 无需重装钩子；偏好落盘供下次启动读取）
#[tauri::command]
fn set_alt_click_enabled_cmd(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    alt_click::set_enabled(enabled);
    write_alt_click_pref(&app, enabled);
    // Alt+点击属「可备份设置」：通知常驻主窗口安排一轮同步
    crate::sync_service::notify_data_changed(&app);
    Ok(())
}

/// 获取「关联 .mspp 插件包」开关（供「设置 → 常规设置」展示）。
///
/// 以**系统注册表的真实状态**为准（而非内存偏好）：用户可能在 Windows
/// 「默认应用」里改过，或另一个版本的程序写过——与 `is_autostart_enabled`
/// 同一口径，面板显示的必须是真正生效的状态。
#[tauri::command]
fn get_file_assoc_enabled() -> bool {
    file_assoc::is_registered()
}

/// 设置「关联 .mspp 插件包」并立即写/清注册表（偏好落盘供下次启动自愈）。
///
/// 返回值是**写完后的注册表真实状态**（而非请求的 `enabled`）：前端拿它回填开关，
/// 于是面板显示的永远是真正生效的状态。
///
/// 写入顺序刻意是「先动注册表、成功后再落偏好」：
///   - 若先写偏好再写注册表，注册表失败（权限/被策略拦）会留下 `true` 偏好 +
///     空注册表的矛盾组合，下次启动还会拿这个脏值去自愈（本项目实际踩过）；
///   - 失败时**偏好保持原样**，注册表与偏好都仍是旧状态，两者一致。
fn set_file_assoc_enabled_inner(app: &tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    apply_file_assoc_preference(app, enabled)?;
    write_file_assoc_pref(app, enabled);
    Ok(file_assoc::is_registered())
}

/// 设置「关联 .mspp 插件包」命令（见 `set_file_assoc_enabled_inner`）
#[tauri::command]
fn set_file_assoc_enabled_cmd(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    set_file_assoc_enabled_inner(&app, enabled)
}

// ===================== 规则驱动的代理（设置 → 高级设置） =====================

/// 获取代理配置 + 内置规则 + 当前系统代理状态（供「设置 → 高级设置」展示）。
#[tauri::command]
fn get_proxy_settings(app: tauri::AppHandle) -> serde_json::Value {
    let settings = crate::proxy_rules::read_settings(&app);
    let info = crate::proxy_rules::proxy_info();
    serde_json::json!({ "settings": settings, "info": info })
}

/// 保存代理配置并立即生效（总开关关闭时任何请求都直连，即使命中规则）。
///
/// `last_updated_ms` / `library_rule_count` 由后端维护（规则库更新时写入），
/// 面板不管理它们——保存时一律沿用存储里的旧值，避免把这台机器上刚更新的
/// 时间戳/条数用前端的陈旧副本覆盖掉。`schema_version` 同理固定为当前版本，
/// 防止前端旧副本把它写回 0 触发无谓迁移。
#[tauri::command]
fn set_proxy_settings(
    app: tauri::AppHandle,
    mut settings: crate::proxy_rules::ProxySettings,
) -> Result<(), String> {
    let existing = crate::proxy_rules::read_settings(&app);
    settings.last_updated_ms = existing.last_updated_ms;
    settings.library_rule_count = existing.library_rule_count;
    settings.schema_version = crate::proxy_rules::PROXY_SCHEMA_VERSION;
    crate::proxy_rules::write_settings(&app, &settings);
    crate::proxy_rules::refresh(&app);
    // 代理配置属「可备份设置」：通知常驻主窗口安排一轮同步
    crate::sync_service::notify_data_changed(&app);
    Ok(())
}

/// 立即拉取所有启用的规则库并刷新（「高级设置 → 代理 → 立即更新」）。
#[tauri::command]
async fn update_proxy_rules_now(
    app: tauri::AppHandle,
) -> Result<crate::proxy_rules::RuleUpdateResult, String> {
    Ok(crate::proxy_rules::update_rules_now(&app).await)
}

/// 取出并清空「待打开的插件包路径」（双击 .mspp / 命令行传入）。
///
/// 幂等：取出即清空，重复调用返回 None。前端在**收到叫醒事件**与**自身挂载时**
/// 各调一次，两条路径共用这一个消费点，因此不会重复弹窗也不会漏。
#[tauri::command]
fn take_pending_plugin_open() -> Option<String> {
    take_pending_plugin_open_inner()
}

/// 获取默认订阅（内置官方订阅原文本，与油猴版一致）
#[tauri::command]
fn get_default_subscribe_text() -> String {
    "<tis::https://raw.githubusercontent.com/My-Search/official-subscribe/refs/heads/dev/only-system-index.ms title=\"官方订阅-系统项\" describe=\"我的搜索官方内置订阅的系统项部分，含内置的应用与系统项\" />\n<tis::https://raw.githubusercontent.com/My-Search/official-subscribe/refs/heads/dev/index.ms title=\"官方作者zhuangjie订阅-小庄的收藏室\" describe=\"我的搜索官方内置订阅之作者zhuangjie订阅，收藏了一些实用的软件、网站、教程\" />"
        .to_string()
}

/// 获取当前「呼出/隐藏快捷键」字符串（兼容旧接口；等价于绑定列表里
/// action = toggle-window 的那条，无自定义则返回默认值）
#[tauri::command]
fn get_toggle_shortcut(app: tauri::AppHandle) -> String {
    read_toggle_shortcut(&app)
}

/// 获取全部快捷键绑定（快捷键 / 作用类型 / 作用对象）。
///
/// 返回形态与前端 `src/lib/shortcut-bindings.ts` 的 ShortcutBinding 对齐；
/// 首次运行返回一条默认的「呼出/隐藏搜索框」绑定。
#[tauri::command]
fn get_shortcut_bindings(app: tauri::AppHandle) -> Vec<serde_json::Value> {
    read_shortcut_bindings(&app)
        .iter()
        .map(|b| b.to_value())
        .collect()
}

/// 设置「呼出/隐藏快捷键」并立即生效（兼容旧接口：只改这一条绑定，
/// 其它绑定原样保留；前端新面板走 set_shortcut_bindings）。
#[tauri::command]
fn set_toggle_shortcut(app: tauri::AppHandle, shortcut: String) -> Result<(), String> {
    let trimmed = shortcut.trim().to_string();
    if trimmed.is_empty() {
        return Err("快捷键不能为空".into());
    }
    let mut bindings = read_shortcut_bindings(&app);
    match bindings
        .iter_mut()
        .find(|b| b.action == SHORTCUT_ACTION_TOGGLE_WINDOW)
    {
        Some(slot) => slot.shortcut = trimmed,
        None => bindings.push(ShortcutBinding {
            shortcut: trimmed,
            action: SHORTCUT_ACTION_TOGGLE_WINDOW.to_string(),
            target: None,
        }),
    }
    // 走同一套严格校验：新键可能与某条 open-plugin 绑定撞车（旧接口也不该破坏这条不变式）
    let parsed = parse_shortcut_bindings_strict(&serde_json::Value::Array(
        bindings.iter().map(|b| b.to_value()).collect(),
    ))?;
    if parsed == read_shortcut_bindings(&app) {
        return Ok(());
    }
    apply_shortcut_bindings(&app, &parsed, RegisterMode::Atomic)
}

/// 设置整套快捷键绑定并立即生效（**设置 → 快捷键** 面板的主入口）。
///
/// 校验规则（与前端 `validateBindings` 一致，Rust 侧是最后一道闸门）：
/// - 每条都必须能解析成组合键（"ctrl+alt+s"）；
/// - 呼出/隐藏最多一条；
/// - 组合键不允许重复。
///
/// 校验通过后整体重新注册；任一条注册失败（被其它程序占用等）会回滚到
/// 改动前的状态且**不落盘**，并返回错误信息。
///
/// 与插件前台的解绑保持同一口径：面板里删掉截图 / 剪贴板历史绑定时也要记
/// 「用户主动解绑」，否则它是**已安装插件**的动作，下次 `sync_plugin_shortcut_actions`
/// 调和时会被自动加回来（**两个入口的行为必须一致**，否则用户会发现「面板里删了、
/// 插件里还在」）。
#[tauri::command]
fn set_shortcut_bindings(
    app: tauri::AppHandle,
    bindings: Vec<serde_json::Value>,
) -> Result<(), String> {
    let parsed = parse_shortcut_bindings_strict(&serde_json::Value::Array(bindings))?;
    let current = read_shortcut_bindings(&app);
    // 与当前生效值完全一致：无需重注册，直接成功（避免平白打断）
    if parsed == current {
        return Ok(());
    }
    // 「用户主动解绑」标记：只有「上一版列表里有、这次列表里没有」才置 true；
    // 用户重新加上则清 false。**不能**用「本次列表里有没有」来直接赋值——否则
    // 插件未安装时用户随手保存一次设置，就会把所有插件动作标记成「已解绑」，
    // 日后装了插件也不再自动注入默认热键。
    let touched = update_unbound_flags(&app, &current, &parsed);
    if let Err(e) = apply_shortcut_bindings(&app, &parsed, RegisterMode::Atomic) {
        // 注册/落盘失败：把刚改过的解绑标记回滚，避免「改动没生效却记成已解绑」
        for (action, was) in touched {
            set_plugin_action_unbound(&app, &action, was);
        }
        return Err(e);
    }
    // 快捷键属「可备份设置」：通知常驻主窗口安排一轮同步
    crate::sync_service::notify_data_changed(&app);
    Ok(())
}

/// 按「上一版 vs 新版」更新各插件动作的「主动解绑」标记，返回被改动过的旧值（供失败回滚）。
///
/// 规则：插件动作若「旧列表有、新列表无」→ 置 true（用户主动删了）；
/// 「新列表有」→ 置 false（用户重新加了）；两边都没有 → 不动（保持原状）。
///
/// 这里遍历**新旧列表里出现过的所有插件动作**（含 `plugin:<id>:<name>` 自定义动作），
/// 不限于截图 / 剪贴板历史。
fn update_unbound_flags(
    app: &tauri::AppHandle,
    old: &[ShortcutBinding],
    new: &[ShortcutBinding],
) -> Vec<(String, bool)> {
    let mut actions: Vec<&str> = Vec::new();
    for b in old.iter().chain(new.iter()) {
        if is_plugin_shortcut_action(&b.action) && !actions.contains(&b.action.as_str()) {
            actions.push(b.action.as_str());
        }
    }
    let mut changed = Vec::new();
    for action in actions {
        let was_bound = old.iter().any(|b| b.action == action);
        let is_bound = new.iter().any(|b| b.action == action);
        let next = if is_bound {
            Some(false)
        } else if was_bound {
            Some(true)
        } else {
            None // 两边都没有：从没配过，保持原状（不污染标记）
        };
        let Some(next) = next else { continue };
        let prev = is_plugin_action_unbound(app, action);
        if prev != next {
            // 截图 / 剪贴板历史走各自的 setter（额外写历史遗留键，保持向前兼容）；
            // 其它插件动作写统一的 map。
            match action {
                SHORTCUT_ACTION_SCREENSHOT => set_screenshot_unbound(app, next),
                SHORTCUT_ACTION_CLIPBOARD => set_clipboard_unbound(app, next),
                other => set_plugin_action_unbound_flag(app, other, next),
            }
            changed.push((action.to_string(), prev));
        }
    }
    changed
}

/// 回滚某个插件动作的「主动解绑」标记（注册失败时用；写失败只记日志）。
fn set_plugin_action_unbound(app: &tauri::AppHandle, action: &str, unbound: bool) {
    match action {
        SHORTCUT_ACTION_SCREENSHOT => set_screenshot_unbound(app, unbound),
        SHORTCUT_ACTION_CLIPBOARD => set_clipboard_unbound(app, unbound),
        other => set_plugin_action_unbound_flag(app, other, unbound),
    }
}

/// 前端下发的「当前已安装插件提供了哪些快捷键动作」同步入口。
///
/// 插件注册表在前端（localStorage），Rust 不持有；因此「哪些插件动作可用」由前端
/// 计算（见 `shortcut-actions.ts`）后下发，宿主据此：
///   1. **注入**新可用动作的默认热键（用户没主动解绑、默认键没被占用时）；
///   2. **移除**已不可用动作（提供它的插件被卸载了）的绑定，并注销其热键。
///
/// 幂等：无变化时（调和结果 == 当前列表）直接返回，不重注册、不落盘。
#[tauri::command]
fn sync_plugin_shortcut_actions(
    app: tauri::AppHandle,
    actions: Vec<PluginShortcutAction>,
) -> Result<(), String> {
    // 只接受宿主认识的插件动作，且 action 非空（防止前端被绕过时塞进非法动作）
    for a in &actions {
        if !is_plugin_shortcut_action(&a.action) {
            return Err(format!("未知的插件快捷键动作：{}", a.action));
        }
    }
    if let Ok(mut guard) = PLUGIN_SHORTCUT_OWNERS.lock() {
        guard.clear();
        for a in &actions {
            let pid = a.plugin_id.trim();
            if !pid.is_empty() {
                guard.insert(a.action.clone(), pid.to_string());
            } else if let Some(owner) = plugin_defined_action_owner(&a.action) {
                guard.insert(a.action.clone(), owner.to_string());
            }
        }
    }
    let current = read_shortcut_bindings(&app);
    let reconciled = reconcile_plugin_actions(current.clone(), &actions, &|action| {
        is_plugin_action_unbound(&app, action)
    });
    if reconciled == current {
        return Ok(());
    }
    // 后台自愈场景（无人盯着）：用 BestEffort——某个插件动作的默认键被临时占用时
    // 只跳过那一条，其余绑定照常落地；否则整批调和失败，自愈永远完不成。
    apply_shortcut_bindings(&app, &reconciled, RegisterMode::BestEffort)
}

/// 通用插件快捷键读取：按插件身份 + 动作名读取当前绑定的全局组合键（未设置返回空串）。
///
/// 统一取代原先各插件定制的 `screenshot_get_shortcut` / `clipboard_history_get_shortcut`，
/// 权威存储始终是宿主 `settings.json` 的 `shortcut_bindings`。
#[tauri::command]
fn plugin_shortcut_get(
    app: tauri::AppHandle,
    plugin_id: String,
    action: String,
) -> Result<String, String> {
    let canonical = authorize_plugin_shortcut_action(&plugin_id, &action)?;
    let bindings = read_shortcut_bindings_for_plugin(&app);
    Ok(bindings
        .into_iter()
        .find(|b| b.action == canonical)
        .map(|b| b.shortcut)
        .unwrap_or_default())
}

/// 通用插件快捷键登记 / 改绑 / 解绑（传空串即解绑并记录用户主动解绑标记）。
///
/// 走宿主既有的严格校验 + 原子注册回滚 + 落盘链路，并原样保留其它绑定（含 `target`）。
#[tauri::command]
fn plugin_shortcut_set(
    app: tauri::AppHandle,
    plugin_id: String,
    action: String,
    shortcut: String,
) -> Result<String, String> {
    let canonical = authorize_plugin_shortcut_action(&plugin_id, &action)?;
    let key = shortcut.trim().to_lowercase();
    let mut list = read_shortcut_bindings_for_plugin(&app);

    if key.is_empty() {
        list.retain(|b| b.action != canonical);
        if list.is_empty() {
            return Err("至少要保留「呼出 / 隐藏搜索框」这一条快捷键".into());
        }
        let applied = apply_shortcut_bindings_for_plugin(&app, &list);
        if applied.is_ok() {
            set_plugin_action_unbound(&app, &canonical, true);
        }
        return applied.map(|_| String::new());
    }

    if let Some(other) = list
        .iter()
        .find(|b| b.shortcut == key && b.action != canonical)
    {
        return Err(format!("该组合键已被「{}」占用，请换一个", other.action));
    }

    match list.iter_mut().find(|b| b.action == canonical) {
        Some(entry) => entry.shortcut = key.clone(),
        None => list.push(ShortcutBinding {
            shortcut: key.clone(),
            action: canonical.clone(),
            target: None,
        }),
    }
    apply_shortcut_bindings_for_plugin(&app, &list)?;
    set_plugin_action_unbound(&app, &canonical, false);
    Ok(key)
}

/// 注册整套绑定并持久化（注册失败时回滚且不落盘）。
///
/// `mode`：用户主动改动传 [`RegisterMode::Atomic`]（失败报错、保持原样）；
/// 后台自愈（`sync_plugin_shortcut_actions` 调和）传 [`RegisterMode::BestEffort`]。
fn apply_shortcut_bindings(
    app: &tauri::AppHandle,
    bindings: &[ShortcutBinding],
    mode: RegisterMode,
) -> Result<(), String> {
    register_shortcut_bindings(app, bindings, mode)?;
    write_shortcut_bindings(app, bindings);
    Ok(())
}

// ===================== 插件侧快捷键桥接（screenshot / clipboard 用） =====================
//
// 插件的「设置自己的热键」不该自己存一份键值：权威存储是宿主
// settings.json 的 shortcut_bindings。于是插件 API 走这里读改写，
// 复用宿主既有的严格校验 / 注册回滚 / 落盘链路，两边永远一致。
//
// **必须原样携带 target**：绑定列表里可能同时存在 open-plugin / quick-filter /
// quick-open / quick-search 这些「需要作用对象」的条目。桥接若把它们的作用对象丢掉（统一写成
// null），严格解析会因为「缺作用对象」整体报错——用户只是改一个自己的键，
// 却因为列表里别的绑定而失败（真实踩到过的故障）。因此这里用完整的
// `ShortcutBinding` 往返，不降级成 (action, shortcut) 二元组。

/// 读当前绑定列表（完整结构，供插件侧读改写；不丢 target）。
pub(crate) fn read_shortcut_bindings_for_plugin(app: &tauri::AppHandle) -> Vec<ShortcutBinding> {
    read_shortcut_bindings(app)
}

/// 写回绑定列表：严格校验 + 注册 + 落盘。
///
/// 与 `apply_shortcut_bindings` 同一条链路，但入口处先做一次「原样序列化」，
/// 把插件给出的完整绑定（含 target）交给严格解析——不再硬编码 null。
pub(crate) fn apply_shortcut_bindings_for_plugin(
    app: &tauri::AppHandle,
    bindings: &[ShortcutBinding],
) -> Result<(), String> {
    let value = serde_json::Value::Array(bindings.iter().map(|b| b.to_value()).collect());
    let parsed = parse_shortcut_bindings_strict(&value)?;
    if parsed == read_shortcut_bindings(app) {
        return Ok(());
    }
    apply_shortcut_bindings(app, &parsed, RegisterMode::Atomic)
}

// ===================== 备份 / 导入 / 还原 =====================
//
// 前端负责「把 localStorage 里的用户态收集成一个 JSON」，Rust 负责
// 「连同插件文件一起打包成 .msbackup」「还原前留底」「把归档里的设置与插件写回」。
// 之所以不把插件文件也丢给前端走 IPC：插件目录可能有几百 MB（含后端可执行文件），
// 过一遍 JSON + base64 会白白撑爆内存。

/// 可备份的 Rust 侧设置键（前端导出时读、导入时写）。
///
/// 白名单而非黑名单：settings.json 里出现新键时，「要不要跨设备同步」
/// 应当由写这个键的人显式决定。
/// 会随备份 / 云同步（core 分片）走的 **Rust 侧用户配置**。
///
/// 这里的每一项都必须满足：**跨设备可迁移**、还原后能立即生效。机器相关的
/// OS 状态（`autostart_enabled` 开机自启、文件关联 `file_assoc_mspp`）与一次性
/// 迁移标记（`pin_shortcut_migrated_v2`）不在此列；插件私有开关
/// （`gesture_enabled`）属于插件自己的 `sync-store`。
const BACKUP_SETTINGS_KEYS: &[&str] = &[
    SETTINGS_KEY_SHORTCUT_BINDINGS,
    SETTINGS_KEY_ALT_CLICK,
    crate::proxy_rules::SETTINGS_KEY_PROXY,
    // 外观：主题偏好（light / dark / system）
    SETTINGS_KEY_THEME,
    // 行为：主窗口呼出键、各动作「用户主动解绑」标记
    SETTINGS_KEY_TOGGLE_SHORTCUT,
    SETTINGS_KEY_SCREENSHOT_UNBOUND,
    SETTINGS_KEY_CLIPBOARD_UNBOUND,
    SETTINGS_KEY_PLUGIN_ACTION_UNBOUND,
];

/// 读取可备份的设置项（返回一个 JSON 对象）
pub(crate) fn read_backup_settings(app: &tauri::AppHandle) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    if let Some(store) = settings_store(app) {
        for key in BACKUP_SETTINGS_KEYS {
            if let Some(v) = store.get(*key) {
                map.insert((*key).to_string(), v);
            }
        }
    }
    serde_json::Value::Object(map)
}

/// 写回可备份的设置项（**合并式**：只覆盖传入对象里出现的键）。
///
/// 快捷键需要「立即生效」：写完 store 后立刻重新注册，否则用户会看到
/// 「设置里已经是备份里的键，但按下去没反应」。
///
/// 注意：开机自启是**设备专属**设置（`BACKUP_SETTINGS_KEYS` 不含它），
/// 即使旧归档里带了 `autostart_enabled` 也不写、不应用——换机后是否自启
/// 应由这台机器自己决定。
pub(crate) fn write_backup_settings(
    app: &tauri::AppHandle,
    values: &serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let Some(store) = settings_store(app) else {
        return Err("设置存储不可用，无法写回设置".into());
    };
    for (key, value) in values {
        if !BACKUP_SETTINGS_KEYS.contains(&key.as_str()) {
            continue;
        }
        store.set(key.to_string(), value.clone());
    }
    store.save().map_err(|e| format!("保存设置失败: {e}"))?;

    // 快捷键：重新注册（BestEffort：被占用的键跳过、其余照常落地；失败不阻断——
    // 设置已落盘，重启后仍会再试）
    if values.contains_key(SETTINGS_KEY_SHORTCUT_BINDINGS) {
        let bindings = read_shortcut_bindings(app);
        if let Err(e) = register_shortcut_bindings(app, &bindings, RegisterMode::BestEffort) {
            eprintln!("还原后重新注册快捷键失败（重启应用生效）: {e}");
        }
    }
    // Alt+点击带入：同步内存开关（落盘已在上面的循环里完成）
    if let Some(enabled) = values
        .get(SETTINGS_KEY_ALT_CLICK)
        .and_then(|v| v.as_bool())
    {
        alt_click::set_enabled(enabled);
    }
    // 主题偏好：立即应用到所有窗口并广播（否则「设置里已是深色、界面还是浅色」）
    if let Some(pref) = values
        .get(SETTINGS_KEY_THEME)
        .and_then(|v| v.as_str())
        .and_then(parse_theme_pref)
    {
        let resolved_dark = resolve_is_dark(pref);
        {
            let mut guard = APP_THEME
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.pref = Some(pref);
            guard.resolved_dark = Some(resolved_dark);
        }
        apply_theme_to_windows(app, pref, resolved_dark);
        let _ = app.emit(EVENT_THEME_CHANGED, ());
    }
    // 代理配置：重新编译生效规则（落盘已在上面的循环里完成）
    if values.contains_key(crate::proxy_rules::SETTINGS_KEY_PROXY) {
        crate::proxy_rules::refresh(app);
    }
    // 设置项属于「可同步数据」：通知常驻主窗口安排一轮同步
    crate::sync_service::notify_data_changed(app);
    Ok(())
}

/// 导出备份：把「前端快照 + Rust 侧设置 + 插件文件」打成 .msbackup 写进备份目录。
///
/// 返回归档路径；`to_downloads` 为 true 时额外复制一份到系统「下载」目录，
/// 方便用户直接拖走（这是「导出文件」最常见的诉求）。
#[tauri::command]
fn backup_export(
    app: tauri::AppHandle,
    local_storage: serde_json::Value,
    to_downloads: Option<bool>,
) -> Result<serde_json::Value, String> {
    let settings = read_backup_settings(&app);
    let version = app.package_info().version.to_string();
    let path = backup::export_to_backups(&app, local_storage, settings, &version, "my-search-")?;
    let mut exported = path.clone();
    if to_downloads.unwrap_or(false) {
        if let Ok(dir) = app.path().download_dir() {
            let name = std::path::Path::new(&path)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "my-search.msbackup".to_string());
            let dest = dir.join(name);
            if std::fs::copy(&path, &dest).is_ok() {
                exported = dest.to_string_lossy().to_string();
            }
        }
    }
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    Ok(serde_json::json!({ "path": path, "exported": exported, "size": bytes }))
}

/// 把当前状态打包写进备份目录（云同步上传前的「本机快照」，
/// 也是「自动备份」的落点；与 backup_export 的差别只是名字前缀与不复制到下载目录）
#[tauri::command]
fn backup_snapshot(
    app: tauri::AppHandle,
    local_storage: serde_json::Value,
    prefix: Option<String>,
) -> Result<String, String> {
    let settings = read_backup_settings(&app);
    let version = app.package_info().version.to_string();
    let prefix = prefix.unwrap_or_else(|| "snapshot-".to_string());
    // 前缀来自面板固定选项，这里仍做一次白名单化，避免被拼出路径
    let prefix: String = prefix
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let prefix = if prefix.is_empty() {
        "snapshot-".to_string()
    } else {
        prefix
    };
    let prefix = if prefix.ends_with('-') {
        prefix
    } else {
        format!("{prefix}-")
    };
    backup::export_to_backups(&app, local_storage, settings, &version, &prefix)
}

/// 预览归档内容（导入前的「看清再决定」）
#[tauri::command]
fn backup_inspect(app: tauri::AppHandle, path: String) -> Result<serde_json::Value, String> {
    let bytes = backup::read_backup_file(&app, &path)?;
    backup::inspect_archive(&bytes)
}

/// 备份目录路径（面板「打开目录」）
#[tauri::command]
fn backup_dir(app: tauri::AppHandle) -> Result<String, String> {
    backup::backups_dir_path(&app)
}

/// 打开备份目录（系统文件管理器）
#[tauri::command]
fn backup_open_dir(app: tauri::AppHandle) -> Result<(), String> {
    let dir = backup::backups_dir_path(&app)?;
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(dir, None::<&str>)
        .map_err(|e| format!("打开备份目录失败: {e}"))
}

/// 用系统对话框导出：把当前状态导出到用户选定路径（覆盖确认由系统弹窗负责）
#[tauri::command]
fn backup_export_as(
    app: tauri::AppHandle,
    local_storage: serde_json::Value,
    path: String,
) -> Result<serde_json::Value, String> {
    let settings = read_backup_settings(&app);
    let version = app.package_info().version.to_string();
    // 流式写盘：归档可能含录屏等大文件，不能再「整块读进内存 → 再写一次」
    let size = backup::write_archive_to_path(
        &app,
        std::path::Path::new(&path),
        local_storage,
        settings,
        &version,
    )?;
    Ok(serde_json::json!({ "path": path, "size": size }))
}

/// 还原中止时把先前在跑的后台进程拉回来。
///
/// 「停后台 → 替换插件目录 → 广播」是一条链；中间任一步失败时插件文件仍是旧的，
/// 用户理应还能继续用原来的后台进程。只重启「还原前确实在跑」的（不额外拉起
/// on-demand 插件）。
async fn restart_plugin_backends(app: &tauri::AppHandle, ids: &[String]) {
    for id in ids {
        if let Err(e) = plugin_host::plugin_backend_start(app.clone(), id.clone()).await {
            eprintln!("还原中止后恢复插件后台进程失败（{id}）: {e}");
        }
    }
}

/// 还原备份。
///
/// `categories`：还原范围（`all` / `plugins` / `config`；旧的
/// `localStorage / settings / plugins / pluginData / internal` 仍兼容），
/// 空数组 = 全量。Rust 负责设置、插件目录与插件数据，localStorage 按范围
/// 过滤后交回前端写。
///
/// 还原涉及插件目录时会先**逐个等待后台进程退出**（Windows 上运行中的 exe
/// 锁文件），再停掉开发目录监听，最后在线程池里做目录事务交换——全部成功
/// 才返回；任何一步失败都保持还原前状态（包括恢复被停掉的后台进程）。
#[tauri::command]
async fn backup_restore(
    app: tauri::AppHandle,
    path: String,
    categories: Option<Vec<String>>,
    local_storage: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let only = categories.unwrap_or_default();
    // 还原前在跑的后台进程：失败路径据此恢复，避免「还原失败 + 插件后台也没了」
    let mut restart_on_failure: Vec<String> = Vec::new();

    if backup::scope_needs_plugin_stop(&only) {
        restart_on_failure = plugin_host::plugin_backend_list()
            .into_iter()
            .filter(|s| s.status != "stopped")
            .map(|s| s.plugin_id)
            .collect();
        let ids = backup::installed_plugin_ids(&app);
        let mut failed: Vec<String> = Vec::new();
        for id in ids {
            if let Err(e) = plugin_host::plugin_backend_stop(app.clone(), id.clone()).await {
                failed.push(format!("{id}: {e}"));
            }
        }
        // 开发目录监听会继续把源目录的文件写回插件目录，必须停掉；
        // 前端在 `sync://applied` 后会重新登记。
        plugin_watch::unwatch_all();
        if !failed.is_empty() {
            restart_plugin_backends(&app, &restart_on_failure).await;
            return Err(format!(
                "停用插件后台进程失败，已中止还原（请先在「插件」面板手动停用后再试）：{}",
                failed.join("；")
            ));
        }
    }

    let app2 = app.clone();
    let version = app.package_info().version.to_string();
    let current = local_storage.unwrap_or_else(|| serde_json::json!({}));
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let bytes = backup::read_backup_file(&app2, &path)?;
        backup::restore_archive(&app2, &bytes, &only, &version, current)
    })
    .await;
    let restored = match joined {
        Ok(inner) => inner,
        Err(e) => Err(format!("还原任务执行失败: {e}")),
    };
    let (report, local_storage, manifest) = match restored {
        Ok(v) => v,
        Err(e) => {
            restart_plugin_backends(&app, &restart_on_failure).await;
            return Err(e);
        }
    };
    let mut value = serde_json::to_value(&report).map_err(|e| e.to_string())?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("localStorage".into(), local_storage);
        obj.insert("manifest".into(), manifest);
    }
    // 插件文件已被替换：通知所有窗口重新读注册表。真正的重载由前端在
    // localStorage 写回后调用 `sync_commit_applied` 统一触发。
    if report.plugins > 0 {
        let _ = app.emit(
            plugin_host::EVENT_REGISTRY_CHANGED,
            serde_json::json!({ "batch": true, "reason": "restore" }),
        );
    }
    Ok(value)
}

/// 还原**单个插件主体分片**（云同步 v2）：只替换 `plugins/<id>/`，不动其它插件。
#[tauri::command]
async fn backup_restore_plugin_shard(
    app: tauri::AppHandle,
    path: String,
    plugin_id: String,
) -> Result<serde_json::Value, String> {
    // 运行中的插件会锁住 exe/dll，必须先停后台进程（与整包还原同一条路径）
    let restart: Vec<String> = plugin_host::plugin_backend_list()
        .into_iter()
        .filter(|s| s.status != "stopped")
        .map(|s| s.plugin_id)
        .collect();
    if let Err(e) = plugin_host::plugin_backend_stop(app.clone(), plugin_id.clone()).await {
        eprintln!("停用插件后台进程失败（继续还原）: {e}");
    }
    plugin_watch::unwatch_all();

    let app2 = app.clone();
    let id = plugin_id.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || {
        backup::restore_plugin_shard(&app2, &path, &id)
    })
    .await;
    let result = match joined {
        Ok(inner) => inner,
        Err(e) => Err(format!("还原插件分片失败: {e}")),
    };
    restart_plugin_backends(&app, &restart).await;
    let value = result?;
    let _ = app.emit(
        plugin_host::EVENT_REGISTRY_CHANGED,
        serde_json::json!({ "batch": true, "reason": "cloud-shard" }),
    );
    Ok(value)
}

/// 本机「可同步数据」的指纹：插件安装文件 + 插件私有数据 + 内部状态。
///
/// 云同步用它判断「本机到底变没变」。前端摘要覆盖 localStorage 与 Rust 设置，
/// 本命令补上**落盘文件**这一块（插件数据不在 localStorage 里）。
#[tauri::command]
fn sync_data_digest(app: tauri::AppHandle) -> Result<String, String> {
    backup::data_digest(&app)
}

// ===================== 托盘 =====================
/// 修复：托盘菜单交互后鼠标光标可能消失。
///
/// 现象：在托盘图标上左键/右击弹出菜单，把鼠标移过去时指针不见了
/// （菜单项其实仍在响应，只是光标不可见），点击别处后移动才恢复。
///
/// 成因（两个因素叠加）：
/// 1. `tray-icon` 在 Windows 上为接收托盘消息创建的隐藏窗口，其 WNDCLASSW
///    用 `zeroed()` 注册 —— `hCursor = NULL`，且窗口过程不处理 `WM_SETCURSOR`；
///    `TrackPopupMenu` 弹出/收起时，系统把光标状态的维护权交给这个窗口后无法恢复。
/// 2. 本机 WebView2 Runtime 152.0.4191.x 存在已知的光标消失缺陷
///    （MicrosoftEdge/WebView2Feedback #5708）：运行时内部会用 ShowCursor 隐藏
///    光标（如「输入时隐藏指针」），异常路径下计数不归零，导致整个会话内
///    光标保持隐藏。
///
/// 修法：在托盘菜单事件（Windows 上菜单已收起，回到主线程）时把光标可见
/// 计数恢复到 >= 0。等价于系统设置「输入时隐藏指针」的官方 workaround，
/// 但只在本应用交互节点触发，不影响系统其它行为。
#[cfg(windows)]
fn force_cursor_visible() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetCursorInfo, ShowCursor, CURSORINFO,
    };

    // CURSOR_VISIBLE = 1（SYSTEM_CURSOR_VISIBLE）：光标当前在显示
    const CURSOR_VISIBLE: u32 = 1;

    unsafe {
        let mut info = CURSORINFO {
            cbSize: std::mem::size_of::<CURSORINFO>() as u32,
            flags: 0,
            hCursor: std::ptr::null_mut(),
            ptScreenPos: windows_sys::Win32::Foundation::POINT { x: 0, y: 0 },
        };
        if GetCursorInfo(&mut info) != 0 && (info.flags & CURSOR_VISIBLE) == 0 {
            // 光标处于隐藏状态：逐次 +1 直到恢复显示（每次 ShowCursor 返回新计数）
            let mut n = ShowCursor(1); // BOOL = 1（true）
            while n < 0 {
                n = ShowCursor(1);
            }
        }
    }
}

#[cfg(not(windows))]
fn force_cursor_visible() {}

/// 创建系统托盘：左键单击切换显示/隐藏，菜单提供显示/隐藏、设置、清理缓存与退出
///
/// 图标策略（macOS 审美优先）：
/// - macOS：使用单色模板图标（`tray-mono.png`，纯黑 + 透明背景）。
///   `icon_as_template(true)` 让系统按浅色/深色菜单栏自动反色，
///   且不会出现圆角白底方块。
/// - Windows / Linux：使用彩色叶子图标（`tray.png`，透明背景）。
fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;

    // tooltip 带上当前生效的快捷键（默认 Ctrl+Alt+S，自定义后随之更新）
    let shortcut_caps = shortcut_to_caps(&read_toggle_shortcut(app));
    let tooltip = format!("我的搜索（{shortcut_caps} 呼出）");

    let toggle = MenuItem::with_id(app, "toggle", "显示/隐藏", true, None::<&str>)?;
    let config = MenuItem::with_id(app, "config", "设置", true, None::<&str>)?;
    let clear_cache = MenuItem::with_id(app, "clear-cache", "清理缓存", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&toggle, &config, &clear_cache, &quit])?;

    // macOS 用单色模板图标，其它平台用彩色图标
    #[cfg(target_os = "macos")]
    let (icon, as_template) = (
        tauri::image::Image::from_bytes(include_bytes!("../icons/tray-mono.png"))?,
        true,
    );
    #[cfg(not(target_os = "macos"))]
    let (icon, as_template) = (
        tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?,
        false,
    );

    let _tray = TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .icon_as_template(as_template)
        .tooltip(&tooltip)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            // 菜单事件到达时菜单已收起：借此机会修复可能被 TrackPopupMenu /
            // WebView2 置为隐藏的鼠标光标（见 force_cursor_visible 文档）
            "toggle" => {
                force_cursor_visible();
                toggle_window(app);
            }
            "config" => {
                force_cursor_visible();
                // 托盘菜单事件在事件循环（主线程）上派发：这里**不能**同步创建
                // 配置窗口（Windows 上会死锁，见 open_config_window 文档），
                // 必须把窗口创建任务丢到异步运行时线程上执行。
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    open_config_window(handle).await;
                });
            }
            "clear-cache" => {
                force_cursor_visible();
                // 向前端主窗口发送清理缓存事件，由前端操作 localStorage（Rust 侧
                // 无法直接访问 WebView 的 localStorage）。窗口隐藏时 WebView 仍
                // 在运行、事件照常送达；数据重载由前端在下次呼出时自动触发。
                let _ = app.emit("my-search://clear-cache", ());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Linux 上部分桌面环境点击托盘图标不触发菜单，左键单击直接切换
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                force_cursor_visible();
                toggle_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例必须注册为**第一个**插件（官方要求：它要在其它插件初始化之前
        // 抢到命名互斥体，否则第二个实例已经把快捷键/托盘建好了才发现该退出）。
        //
        // 回调在**第二个实例启动**时于**第一个实例**里执行，argv 是第二个实例的
        // 命令行。两种情况：
        //   - 带 .mspp 路径（双击插件包）→ 走「打开插件包」：置入待处理槽 + 打开配置窗口 + 广播；
        //   - 其它（用户又点了一次图标 / 开机自启与手工启动撞车）→ 只呼出窗口，
        //     与点托盘图标同效，不重复起进程。
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            match file_assoc::plugin_path_from_args(&argv) {
                Some(path) => open_plugin_package(app, path),
                None => show_main_window(app),
            }
        }))
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .manage(ActiveShortcutState(Mutex::new(Vec::new())))
        .manage(DownloadedInstallerPath(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            http_get,
            http_request,
            fetch_favicon,
            set_window_height,
            get_default_window_width,
            set_main_window_view_size,
            animate_window_size,
            cancel_window_resize_animation,
            reset_main_window_position,
            open_url,
            quit_app,
            apply_app_theme,
            open_config_window,
            get_default_subscribe_text,
            get_toggle_shortcut,
            set_toggle_shortcut,
            get_shortcut_bindings,
            set_shortcut_bindings,
            sync_plugin_shortcut_actions,
            plugin_shortcut_get,
            plugin_shortcut_set,
            get_autostart_enabled,
            set_autostart_enabled_cmd,
            get_alt_click_enabled,
            set_alt_click_enabled_cmd,
            get_file_assoc_enabled,
            set_file_assoc_enabled_cmd,
            get_proxy_settings,
            set_proxy_settings,
            update_proxy_rules_now,
            take_pending_plugin_open,
            // 设置窗口「从插件市场安装」：收起设置窗 + 呼出主窗 + 打开插件界面
            open_plugin_view,
            check_update,
            start_update_download,
            open_installer,
            // ---------- 插件宿主 ----------
            plugin_host::plugin_install,
            plugin_host::plugin_remove,
            plugin_host::plugin_purge_data,
            plugin_host::plugin_link_dir,
            plugin_host::plugin_read_text,
            plugin_host::plugin_read_binary,
            plugin_host::plugin_list_files,
            // ---------- 注册表自愈（磁盘扫描 + 落盘镜像） ----------
            plugin_host::plugin_scan_installed,
            plugin_host::plugin_registry_mirror_load,
            plugin_host::plugin_registry_mirror_save,
            plugin_host::plugin_read_local_base64,
            plugin_host::plugin_open_dir,
            plugin_host::plugin_check_path,
            plugin_host::plugin_gateway_sync,
            plugin_host::plugin_gateway_sync_batch,
            plugin_host::plugin_storage_read,
            plugin_host::plugin_storage_write,
            plugin_host::plugin_storage_delete,
            // ---------- 集合存储（ms.store.collection，逐条一文件） ----------
            plugin_host::plugin_collection_put,
            plugin_host::plugin_collection_get,
            plugin_host::plugin_collection_delete,
            plugin_host::plugin_collection_clear,
            plugin_host::plugin_collection_list,
            // ---------- 插件密钥（DPAPI / 按插件命名空间） ----------
            plugin_host::plugin_secret_get,
            plugin_host::plugin_secret_set,
            plugin_host::plugin_secret_delete,
            plugin_host::plugin_secret_list,
            // ---------- 插件网络凭据（P2-3，值不出 Rust，按 origin 绑定） ----------
            plugin_host::plugin_net_credential_set,
            plugin_host::plugin_net_credential_list,
            plugin_host::plugin_net_credential_delete,
            // ---------- 宿主环境变量（值仅存 DPAPI，不进 localStorage） ----------
            plugin_host::host_env_load,
            plugin_host::host_env_save,
            // ---------- 插件云数据 store（ms.store.sync.*，带配额、随云备份） ----------
            plugin_sync_store::plugin_sync_store_get_all,
            plugin_sync_store::plugin_sync_store_get,
            plugin_sync_store::plugin_sync_store_set,
            plugin_sync_store::plugin_sync_store_remove,
            plugin_sync_store::plugin_sync_store_clear,
            plugin_sync_store::plugin_sync_store_usage,
            plugin_sync_store::plugin_sync_store_stats,
            plugin_host::plugin_open_window,
            plugin_host::plugin_net_fetch,
            plugin_host::plugin_backend_start,
            plugin_host::plugin_backend_stop,
            plugin_host::plugin_backend_restart,
            plugin_host::plugin_backend_list,
            plugin_host::plugin_backend_call,
            plugin_host::plugin_read_log,
            plugin_host::plugin_clear_log,
            plugin_host::plugin_log_note,
            plugin_host::plugin_read_dev_manifest,
            // 目录挂载插件（开发模式）的自动重载：登记/取消源目录监听
            plugin_host::plugin_watch_dir,
            // ---------- 插件文件选择 / 保存（系统对话框） ----------
            plugin_files::plugin_pick_files,
            plugin_files::plugin_save_file,
            // ---------- 搜索框附件（粘贴/拖入的文件与文件夹） ----------
            attachments::clipboard_file_paths,
            attachments::fs_describe_paths,
            attachments::attachments_sync,
            attachments::attachment_read,
            attachments::attachment_preview,
            attachments::attachment_list,
            attachments::attachment_list_cancel,
            attachments::attachment_open,
            attachments::attachment_reveal,
            // 系统文件图标（资源管理器同款）：输入框附件 chip 用
            attachments::attachment_file_icons,
            // ---------- 插件市场 ----------
            market::market_fetch_raw,
            // ---------- 截图（热键框选 + 标注 + 剪贴板 + 插件画廊） ----------
            // 抓屏与遮罩：遮罩页 / 快捷键动作调用
            screenshot::screenshot_capture,
            screenshot::screenshot_open_overlay,
            screenshot::screenshot_close_overlay,
            screenshot::screenshot_overlay_image,
            screenshot::screenshot_crop,
            screenshot::screenshot_selection_image,
            // 插件：一次调用完成「开遮罩 → 拖选 → 关遮罩」，回物理像素矩形
            screenshot::screenshot_pick_region,
            // 产出：写剪贴板 / 落盘 / 广播
            screenshot::screenshot_copy_image,
            screenshot::screenshot_copy_image_at,
            screenshot::screenshot_copy_text,
            screenshot::screenshot_save_shot,
            // 产出的「另存为」：弹系统保存框让用户选目录/文件名
            screenshot::screenshot_save_shot_as,
            screenshot::screenshot_notify_saved,
            // 画廊：列/读/删/清理（都在插件私有目录内，路径已做穿越校验）
            screenshot::screenshot_list_shots,
            screenshot::screenshot_shots_dir,
            screenshot::screenshot_read_shot,
            screenshot::screenshot_delete_shot,
            screenshot::screenshot_prune_shots,
            // ---------- 贴图（热键钉图 + 光标处小窗） ----------
            // 页面取自己这张图 / 双击与右键菜单关闭 / 异常关闭兜底清理
            pin_image::pin_image_data,
            pin_image::pin_set_bounds,
            pin_image::pin_close,
            pin_image::pin_cleanup,
            // ---------- 鼠标手势（Ctrl+右键拖拽 → 动作；HUD 轨迹反馈） ----------
            mouse_gesture::gesture_get_enabled,
            mouse_gesture::gesture_set_enabled,
            mouse_gesture::gesture_bindings_list,
            mouse_gesture::gesture_bindings_sync,
            mouse_gesture::gesture_list_processes,
            mouse_gesture::gesture_record_start,
            mouse_gesture::gesture_record_cancel,
            // ---------- 剪贴板捕获原语（按需监听 + 只读抓取 + 环形缓冲落盘） ----------
            clipboard_history::clipboard_history_list,
            clipboard_history::clipboard_history_read_image,
            clipboard_history::clipboard_history_delete,
            clipboard_history::clipboard_history_clear,
            clipboard_history::clipboard_history_set_retained,
            clipboard_history::clipboard_history_copy,
            // ---------- 内置插件 ----------
            builtin::builtin_list,            builtin::builtin_mark_removed,
            builtin::builtin_clear_removed,
            builtin::builtin_resource_path,
            // ---------- 备份 / 导入 / 还原 ----------
            backup_export,
            backup_export_as,
            backup_snapshot,
            backup_inspect,
            backup_restore,
            backup_restore_plugin_shard,
            backup_dir,
            backup_open_dir,
            // ---------- 云同步（WebDAV / Google Drive / OneDrive） ----------
            cloud::sync_get_config,
            cloud::sync_set_config,
            cloud::sync_test,
            cloud::sync_remote_meta,
            cloud::sync_upload,
            cloud::sync_download,
            cloud::sync_clear_credentials,
            // ---------- 云同步 v2：分片对象 + manifest 提交点 ----------
            cloud_sync::cloud_manifest_get,
            cloud_sync::cloud_manifest_put,
            cloud_sync::cloud_digests,
            cloud_sync::cloud_shard_put,
            cloud_sync::cloud_shard_get,
            cloud_sync::cloud_object_delete,
            cloud_sync::cloud_shard_inspect,
            cloud_sync::cloud_quota,
            // ---------- 云同步 v3：manifest-v3 + 每文件对象 + blob ----------
            cloud_sync::cloud_manifest_v3_get,
            cloud_sync::cloud_manifest_v3_put,
            cloud_sync::cloud_v3_scan,
            cloud_sync::cloud_v3_file_put,
            cloud_sync::cloud_v3_file_get,
            cloud_sync::cloud_v3_file_delete,
            cloud_sync::cloud_v3_blob_put,
            cloud_sync::cloud_v3_blob_get,
            // ---------- 同步持久化状态 / 跨窗口协调 ----------
            sync_state::sync_state_get,
            sync_state::sync_state_patch,
            sync_state::sync_state_reset,
            sync_service::sync_request,
            sync_service::sync_resolve_choice,
            sync_service::sync_commit_applied,
            // 本机可同步数据（插件文件/插件数据/内部状态）的指纹：同步决策据此判断「本机变没变」
            sync_data_digest,
        ])
        .setup(|app| {
            // 上次还原可能因断电/崩溃停在「旧目录已改名、新目录未落地」：
            // 在任何插件读取之前先回滚/清理，避免用户看到一半插件。
            backup::recover_restore(app.handle());
            // 冷启动：先把落盘/系统兜底的主题状态记入内存，使后续前端上报时的幂等
            // 校验（偏好 + 解析值均未变即跳过）能正确命中——否则首次上报时 APP_THEME
            // 全为 None，即使主题没变也会走完 apply_theme_to_windows + emit，
            // 对刚创建的设置窗口造成冗余的 set_background_color / set_theme 而频闪。
            let boot_pref = read_theme_pref(app.handle()).unwrap_or(ThemePref::System);
            let boot_dark = resolve_is_dark(boot_pref);
            {
                let mut guard = APP_THEME
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.pref = Some(boot_pref);
                guard.resolved_dark = Some(boot_dark);
            }
            // 主窗口使用固定 WebView 数据目录（localStorage 持久化）
            if let Some(main) = app.get_webview_window("main") {
                // 初始定宽与定位（尚未显示，真正呼出时会按当时所在屏幕再算一次）
                if let Some(monitor) = target_monitor(&main) {
                    let width = target_window_width(&monitor);
                    // 高度同样取整到整数设备像素，避免首帧就被窗口底边裁掉半条下边框
                    let height = snap_height_to_physical(COLLAPSED_WINDOW_HEIGHT, monitor.scale_factor());
                    let _ = main.set_size(tauri::LogicalSize::new(width, height));
                    position_window_top_center(&main, &monitor, width);
                }
            }
            // 冷启动先把上次的主题铺到原生层：窗口首次显示时若 WebView 尚未绘制，
            // 露出的是窗口底色（tauri.conf.json 里配的是白色），深色下会闪白。
            // 此刻前端还没上报，取落盘偏好 / 系统兜底；前端挂载后会立即以
            // 真实偏好 + `prefers-color-scheme` 解析值覆盖（两者同源，通常一致）。
            apply_theme_to_windows(app.handle(), boot_pref, boot_dark);
            // 读取自定义快捷键绑定（无自定义则用默认呼出键），逐条注册。
            // 用 BestEffort：某条键（如 alt+f）被其它程序临时占用时只跳过它，
            // 其余键——尤其呼出键——照常注册；严格模式下一次冲突会回滚全部，
            // 表现为「按快捷键完全没反应」且错误只进看不见的 stderr。
            //
            // 注册前先做一次「贴图 / 剪贴板默认热键对齐迁移」：把过渡键位
            // （pin=ctrl+alt+v / clipboard=ctrl+alt+b）一次性迁回最新默认键
            // （pin=ctrl+alt+p / clipboard=ctrl+alt+v，见 migrate_pin_shortcut）。
            migrate_pin_shortcut(app.handle());
            let bindings = read_shortcut_bindings(app.handle());
            if let Err(e) =
                register_shortcut_bindings(app.handle(), &bindings, RegisterMode::BestEffort)
            {
                eprintln!("注册全局快捷键失败: {e}");
            }
            // Alt+点击资源管理器文件快速带入：先读偏好再装全局鼠标钩子
            // （钩子只观察不吞点击；回调极轻，解析在异步任务里做，见 alt_click.rs）
            alt_click::set_enabled(
                read_alt_click_pref(app.handle()).unwrap_or(DEFAULT_ALT_CLICK_ENABLED),
            );
            alt_click::install(app.handle().clone());
            // 「点窗口外就收起」的兜底线程：消费上面那个低级鼠标钩子记下的
            // 点击坐标（焦点事件偶发丢失时仍能收起，详见 outside_click.rs）
            outside_click::spawn_watchdog(app.handle().clone());
            // 先加载插件网关快照，再按「已启用插件 + 实际授予权限」按需挂载原生钩子与监听：
            // 未安装或禁用对应插件时绝不挂载低级鼠标钩子（WH_MOUSE_LL）或剪贴板监听窗口。
            plugin_host::load_gateway_snapshot(app.handle());
            // 清理上次升级/安装中断留下的暂存与回收目录（异步，不挡启动）
            plugin_host::cleanup_install_leftovers(app.handle());
            mouse_gesture::set_enabled(
                mouse_gesture::read_gesture_pref(app.handle()).unwrap_or(true),
            );
            plugin_host::reconcile_native_capabilities(app.handle());
            apply_autostart_preference(app.handle());
            // `.mspp` 文件关联：按偏好登记（正式构建 / dev 逃生门）或清除。
            // 登记是幂等的自愈写入——exe 换位置、图标资源更新都会在这里被纠正。
            // 失败只记日志，不阻断启动（文件关联不是核心功能）。
            //
            // 失败只记日志，不阻断启动（文件关联不是核心功能）。
            if let Err(e) = apply_file_assoc_preference(
                app.handle(),
                read_file_assoc_pref(app.handle()).unwrap_or(DEFAULT_FILE_ASSOC_ENABLED),
            ) {
                eprintln!("应用 .mspp 文件关联设置失败（不影响启动）: {e}");
            }
            // 代理规则：先把落盘配置 + 规则库缓存编译进内存（决定哪些请求走代理），
            // 再启动定时更新线程（间隔到期时自动拉取规则库）。两者都不阻塞启动。
            proxy_rules::refresh(app.handle());
            proxy_rules::start_auto_refresh(app.handle().clone());
            // 同步心跳：每 60 秒广播一次 `sync://tick`，由常驻主窗口的 SyncHost
            // 决定是否真的执行（按用户的 intervalMinutes 兜底）。系统睡眠唤醒后
            // 前端定时器不推进，Rust 心跳是唯一可靠的拍点。
            sync_service::start_tick(app.handle().clone());
            // 本次启动是否由「双击插件包」触发：把路径放进待处理槽，并延迟打开配置窗口。
            //
            // 为什么要延迟：setup 阶段 WebView 还没加载完，前端监听尚未注册，
            // 此刻广播会被丢掉。等约 400ms（覆盖 WebView 首帧 + 前端挂载）再打开
            // 并广播——前端挂载时也会主动拉一次，两条路径都指向同一个幂等命令，
            // 因此这个延时只是「让界面更早出现」，不是正确性的依赖。
            if let Some(path) = file_assoc::plugin_path_from_args(&std::env::args().collect::<Vec<_>>())
            {
                set_pending_plugin_open(path);
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    let cfg_handle = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        open_config_window(cfg_handle).await;
                    });
                    let _ = handle.emit(EVENT_OPEN_PLUGIN_PACKAGE, ());
                });
            }
            // 托盘先建好：它与全局快捷键是「呼出」的两条入口，必须赶在任何可能
            // 阻塞的初始化之前就绪（否则事件循环被拖住时，用户连托盘都看不到）。
            setup_tray(app.handle())?;
            // 内置插件引导（广播应装未装的插件 id，前端接收后走既有安装管线）
            let boot = builtin::bootstrap(app.handle());
            if !boot.installable.is_empty() || !boot.skipped_removed.is_empty() {
                let _ = app.emit("builtin://available", &boot);
            }
            // 插件后台进程放最后且**不阻塞**：只拉起「开机自启」已开启的插件
            // （其它按需启动）。spawn + 握手在后台线程完成，setup 立即返回，
            // 应用能马上被全局快捷键呼出——否则一个握手失败的插件会把用户
            // 挡在 startupTimeoutMs（最长 30s）之外。
            plugin_host::autostart_enabled_backends(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 主窗口一旦失去焦点就无条件隐藏（用户规则）：
            // 不看当前在干什么——正在查看简述内容 / 附加内容 / 脚本应用、搜索进行中
            // 都先隐藏；之后再用全局快捷键（默认 Ctrl+Alt+S，可自定义）或托盘唤出，
            // 前端会按隐藏前的视图状态把内容「原样还原」回来（见 App.vue 的
            // resumeDetailViewIfAny），所以正在看的东西不会丢。
            if window.label() != "main" {
                return;
            }
            let tauri::WindowEvent::Focused(false) = event else {
                return;
            };
            // 呼出后短暂抑制：Alt+点击发生的呼出常常刚 show 就被前台锁定
            // 的抖动夺焦，此刻隐藏等于「点了没反应」。抑制期内的失焦忽略。
            if blur_hide_suppressed() {
                return;
            }
            // 隐藏时把窗口收回到搜索框高度，
            // 这样下次呼出不会残留上一次搜索时的高窗口（下方空一大块）
            if let Some(main) = window.app_handle().get_webview_window("main") {
                collapse_and_hide(&main);
            } else {
                // 理论上不可达（window 就是 main）：兜底也要隐藏，别把窗口留在屏幕上
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("构建我的搜索桌面版失败")
        .run(|app, event| {
            // 退出前释放目录挂载插件的文件监听句柄（进程即将结束，收干净更稳妥）
            if let tauri::RunEvent::Exit = event {
                plugin_watch::stop_dispatch();
                plugin_watch::unwatch_all();
                // 关闭规则库定时更新线程
                proxy_rules::stop_auto_refresh();
                // 卸掉按需挂载的鼠标钩子与剪贴板监听窗口
                mouse_gesture::uninstall();
                clipboard_history::uninstall();
                // 停掉「点窗口外就收起」兜底线程（窗口/事件循环即将拆掉）
                outside_click::stop_watchdog();
                // 停止所有插件后台进程：Windows 有 Job Object 兜底，Unix 没有——
                // 不显式停止会留下孤儿进程（继续吃 CPU/内存），也收不回最后日志。
                plugin_host::shutdown_all(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        convert_raw_to_api, convert_raw_to_jsdelivr, installer_args, installer_kind,
        parse_raw_github_url, InstallerKind,
    };
    use tauri_plugin_global_shortcut::Shortcut;

    /// 软件主体的用户配置必须随备份 / 云同步走（core 分片）。
    ///
    /// 这些键一旦从白名单里漏掉，表现就是「换设备后主题 / 解绑标记 / 呼出键
    /// 没跟过来」，而且不会有任何报错——所以用测试钉住。
    #[test]
    fn backup_settings_cover_user_config() {
        use super::BACKUP_SETTINGS_KEYS;
        for key in [
            "theme",
            "toggle_shortcut",
            "shortcut_bindings",
            "alt_click_attach",
            "screenshot_unbound",
            "clipboard_unbound",
            "plugin_action_unbound",
        ] {
            assert!(
                BACKUP_SETTINGS_KEYS.contains(&key),
                "BACKUP_SETTINGS_KEYS 缺少 {key}（用户配置会漏同步）"
            );
        }
        // 机器相关状态 / 一次性迁移标记 / 设备专属偏好：绝不能进备份，否则换机后行为错乱
        for key in [
            "pin_shortcut_migrated_v1",
            "pin_shortcut_migrated_v2",
            "file_assoc_mspp",
            "autostart_enabled",
        ] {
            assert!(
                !BACKUP_SETTINGS_KEYS.contains(&key),
                "BACKUP_SETTINGS_KEYS 不应包含 {key}"
            );
        }
    }

    #[test]
    fn installer_kind_by_extension() {
        // 大小写不敏感：下载落盘的文件名后缀可能来自 URL，大小写不定
        assert_eq!(installer_kind("C:\\tmp\\MySearch.msi"), InstallerKind::Msi);
        assert_eq!(installer_kind("C:\\tmp\\MySearch.MSI"), InstallerKind::Msi);
        assert_eq!(
            installer_kind("C:\\tmp\\MySearch Setup.exe"),
            InstallerKind::Nsis
        );
        assert_eq!(installer_kind("/tmp/MySearch.dmg"), InstallerKind::Other);
        assert_eq!(installer_kind(""), InstallerKind::Other);
    }

    #[test]
    fn msi_passive_args_quote_path_with_spaces() {
        // 含空格路径必须加引号，否则 msiexec 拆参会把 /passive 当路径的一部分
        let args = installer_args(
            InstallerKind::Msi,
            "C:\\Users\\zhuang jie\\AppData\\Local\\Temp\\MySearch.msi",
        );
        assert_eq!(
            args,
            vec![
                "/i",
                "\"C:\\Users\\zhuang jie\\AppData\\Local\\Temp\\MySearch.msi\"",
                "/passive",
                "/promptrestart",
                "AUTOLAUNCHAPP=True",
            ]
        );
        // 无空格路径不加引号（msiexec 同样接受，保持参数干净）
        let plain = installer_args(InstallerKind::Msi, "C:\\tmp\\MySearch.msi");
        assert_eq!(plain[1], "C:\\tmp\\MySearch.msi");
    }

    #[test]
    fn nsis_passive_update_restart_args() {
        // /P 免交互 + /UPDATE 不卸载旧版 + /R 装完重启应用；NSIS 自身就是目标文件
        assert_eq!(
            installer_args(InstallerKind::Nsis, "C:\\tmp\\setup.exe"),
            vec!["/P", "/UPDATE", "/R"]
        );
        // 其它平台没有免交互开关，交给系统默认处理器
        assert!(installer_args(InstallerKind::Other, "/tmp/a.dmg").is_empty());
    }

    #[test]
    fn shortcut_strings_parse_like_global_hotkey() {
        // 前端「快捷键设置」约定发送这些形式的小写加号串，必须都能被解析
        for s in ["ctrl+alt+s", "ctrl+shift+p", "alt+x", "f9", "ctrl+alt+0"] {
            assert!(Shortcut::try_from(s).is_ok(), "应可解析: {s}");
        }
        // 非法输入必须被拒绝（前端录入 UI 的兜底依赖 Rust 侧校验）
        assert!(Shortcut::try_from("ctrl").is_err());
        assert!(Shortcut::try_from("ctrl+alt").is_err());
        assert!(Shortcut::try_from("ctrl+q+alt").is_err());
        assert!(Shortcut::try_from("ctrl+不存在的键").is_err());
        assert!(Shortcut::try_from("").is_err());
    }

    #[test]
    fn default_toggle_shortcut_is_valid() {
        assert!(Shortcut::try_from(super::DEFAULT_TOGGLE_SHORTCUT).is_ok());
    }

    #[test]
    fn theme_strings_parse_into_pref_and_resolved() {
        use super::{parse_resolved, parse_theme_pref, ThemePref};

        // 偏好接受三档；老 settings.json 里的 light/dark（旧契约写的是已解析值）
        // 值域兼容，按强制档读取，前端首个上报帧会改写为真实偏好
        assert_eq!(parse_theme_pref("light"), Some(ThemePref::Light));
        assert_eq!(parse_theme_pref("dark"), Some(ThemePref::Dark));
        assert_eq!(parse_theme_pref("system"), Some(ThemePref::System));
        assert_eq!(parse_theme_pref("System"), None);
        assert_eq!(parse_theme_pref(""), None);

        // 解析值只接受二色，system 不得当颜色透传
        assert_eq!(parse_resolved("dark"), Some(true));
        assert_eq!(parse_resolved("light"), Some(false));
        assert_eq!(parse_resolved("system"), None);
        assert_eq!(parse_resolved("auto"), None);
    }

    #[test]
    fn parse_bindings_round_trips() {
        use super::{
            parse_shortcut_bindings, parse_shortcut_bindings_strict,
            SHORTCUT_ACTION_OPEN_PLUGIN, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };
        let raw = serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+1", "action": SHORTCUT_ACTION_OPEN_PLUGIN, "target": "com.a.b" },
        ]);
        let parsed = parse_shortcut_bindings(&raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].target, None);
        assert_eq!(parsed[1].target.as_deref(), Some("com.a.b"));
        // 序列化后再反序列化应完全一致（settings.json 的读写往返）
        let values: Vec<serde_json::Value> = parsed.iter().map(|b| b.to_value()).collect();
        assert_eq!(parse_shortcut_bindings(&serde_json::Value::Array(values)), parsed);
        // 严格版同样接受
        assert_eq!(parse_shortcut_bindings_strict(&raw).unwrap(), parsed);

        // 宽容版：脏数据跳过而不是整体失败
        let dirty = serde_json::json!([
            { "shortcut": "", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+2", "action": "unknown-action" },
            { "shortcut": "ctrl+alt+3", "action": SHORTCUT_ACTION_OPEN_PLUGIN },
            { "shortcut": "ctrl+alt+4", "action": SHORTCUT_ACTION_OPEN_PLUGIN, "target": " com.x.y " },
        ]);
        let cleaned = parse_shortcut_bindings(&dirty);
        assert_eq!(cleaned.len(), 1);
        assert_eq!(cleaned[0].target.as_deref(), Some("com.x.y"));

        // 宽容版对同一组合键去重、对 toggle-window 只保留第一条
        let dup = serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_OPEN_PLUGIN, "target": "com.a.b" },
            { "shortcut": "ctrl+alt+9", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
        ]);
        let deduped = parse_shortcut_bindings(&dup);
        assert_eq!(deduped.len(), 1);
        assert_eq!(deduped[0].shortcut, "ctrl+alt+s");

        // 严格版：重复组合键 / 非法 action / 空列表都报错
        assert!(parse_shortcut_bindings_strict(&dup).is_err());
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([])).is_err());
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([{ "action": "x" }])).is_err());
        assert!(parse_shortcut_bindings_strict(
            &serde_json::json!([
                { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
                { "shortcut": "ctrl+shift+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            ])
        )
        .is_err());
    }

    #[test]
    fn binding_serializes_with_target_field() {
        use super::{ShortcutBinding, SHORTCUT_ACTION_OPEN_PLUGIN};
        let b = ShortcutBinding {
            shortcut: "ctrl+alt+1".into(),
            action: SHORTCUT_ACTION_OPEN_PLUGIN.into(),
            target: Some("com.zhuangjie.ai-ask".into()),
        };
        assert_eq!(
            b.to_value(),
            serde_json::json!({
                "shortcut": "ctrl+alt+1",
                "action": "open-plugin",
                "target": "com.zhuangjie.ai-ask",
            })
        );
    }

    /// 「打开插件」绑定必须带作用对象；「呼出/隐藏」必须唯一。
    ///
    /// 注：注册失败时的回滚（被其它程序占用 → 恢复旧绑定）依赖真实 AppHandle 与
    /// 桌面窗口环境，纯单测无法构造，由 test/_e2e-plugin-shortcut.mjs 在真机上覆盖
    /// （真实热键注册 + 真实按键触发）。
    #[test]
    fn open_plugin_binding_requires_target() {
        use super::{parse_shortcut_bindings_strict, SHORTCUT_ACTION_OPEN_PLUGIN, SHORTCUT_ACTION_TOGGLE_WINDOW};

        // 缺作用对象 → 拒绝（否则注册出来的键不知道该打开谁）
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "ctrl+alt+1", "action": SHORTCUT_ACTION_OPEN_PLUGIN }
        ]))
        .is_err());
        // 只有 target 缺省、action 合法时才通过
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "ctrl+alt+1", "action": SHORTCUT_ACTION_OPEN_PLUGIN, "target": "com.a.b" }
        ]))
        .is_ok());
        // 呼出/隐藏必须恰好一条（注册逻辑依赖这个不变式：它给 toggle 保留 handler）
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+9", "action": SHORTCUT_ACTION_TOGGLE_WINDOW }
        ]))
        .is_err());
    }

    /// 截图动作：无作用对象（与 open-plugin / quick-* 相反，它不需要作用对象）。
    #[test]
    fn screenshot_action_needs_no_target() {
        use super::{
            is_known_shortcut_action, parse_shortcut_bindings_strict, DEFAULT_TOGGLE_SHORTCUT,
            SHORTCUT_ACTION_SCREENSHOT, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        assert!(is_known_shortcut_action(SHORTCUT_ACTION_SCREENSHOT));

        // 没有 target 也合法
        let parsed = parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": DEFAULT_TOGGLE_SHORTCUT, "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+x", "action": SHORTCUT_ACTION_SCREENSHOT }
        ]))
        .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].action, SHORTCUT_ACTION_SCREENSHOT);
        assert_eq!(parsed[1].target, None);
    }

    /// 插件动作调和：装了插件才注入默认键、卸载即移除、用户解绑不注入、不抢占用中的键。
    ///
    /// 这是「连插件都没装就有这个快捷键类型」故障的根因防线：注入必须以
    /// **前端下发的可用动作列表**为准，而不是无条件补齐。
    #[test]
    fn reconcile_plugin_actions_injects_and_removes() {
        use super::{
            parse_shortcut_bindings, reconcile_plugin_actions, PluginShortcutAction,
            SHORTCUT_ACTION_CLIPBOARD, SHORTCUT_ACTION_SCREENSHOT, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        let screenshot = || PluginShortcutAction {
            action: SHORTCUT_ACTION_SCREENSHOT.into(),
            plugin_id: "com.zhuangjie.screenshot".into(),
            default_shortcut: "ctrl+alt+x".into(),
        };
        let clipboard = || PluginShortcutAction {
            action: SHORTCUT_ACTION_CLIPBOARD.into(),
            plugin_id: "com.mysearch.clipboard".into(),
            default_shortcut: "ctrl+alt+v".into(),
        };

        // 1) 什么都没装（可用动作列表为空）→ 结果里**没有**插件动作（不在列表里出现）
        let base = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW }
        ]));
        let none = reconcile_plugin_actions(base.clone(), &[], &|_| false);
        assert_eq!(none.len(), 1);
        assert!(!none.iter().any(|b| b.action == SHORTCUT_ACTION_SCREENSHOT));

        // 2) 装了截图插件 → 注入默认截图键
        let with_one = reconcile_plugin_actions(base.clone(), &[screenshot()], &|_| false);
        assert_eq!(with_one.len(), 2);
        assert_eq!(with_one[1].action, SHORTCUT_ACTION_SCREENSHOT);
        assert_eq!(with_one[1].shortcut, "ctrl+alt+x");

        // 幂等：已有就不再补（重复补会因「组合键重复」整体注册失败）
        let again = reconcile_plugin_actions(with_one.clone(), &[screenshot()], &|_| false);
        assert_eq!(again.len(), 2);

        // 3) 卸载截图插件（可用列表变空）→ 移除该动作绑定，内置动作原样保留
        let removed = reconcile_plugin_actions(with_one.clone(), &[], &|_| false);
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].action, SHORTCUT_ACTION_TOGGLE_WINDOW);

        // 4) 用户主动解绑过 → 尊重，不注入
        let unbound = reconcile_plugin_actions(base.clone(), &[screenshot()], &|a| {
            a == SHORTCUT_ACTION_SCREENSHOT
        });
        assert_eq!(unbound.len(), 1);

        // 5) 默认键已被别的动作占用 → 跳过，不静默抢键
        let taken = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+x", "action": "quick-open", "target": "某常用头" }
        ]));
        let guarded = reconcile_plugin_actions(taken, &[screenshot()], &|_| false);
        assert_eq!(guarded.len(), 2, "不抢已被占用的键");
        assert!(!guarded.iter().any(|b| b.action == SHORTCUT_ACTION_SCREENSHOT));

        // 6) 两个插件都在 → 各注入一条；用户的 open-plugin 绑定（带 target）原样保留
        let with_plugin_binding = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+1", "action": "open-plugin", "target": "com.a.b" }
        ]));
        let both = reconcile_plugin_actions(
            with_plugin_binding,
            &[screenshot(), clipboard()],
            &|_| false,
        );
        assert_eq!(both.len(), 4);
        assert!(both.iter().any(|b| b.action == SHORTCUT_ACTION_SCREENSHOT));
        assert!(both.iter().any(|b| b.action == SHORTCUT_ACTION_CLIPBOARD));
        assert!(both
            .iter()
            .any(|b| b.action == "open-plugin" && b.target.as_deref() == Some("com.a.b")));

        // 7) 清单没给默认键（空串）→ 不自动注入（用户自行录入）
        let no_default = PluginShortcutAction {
            action: SHORTCUT_ACTION_SCREENSHOT.into(),
            plugin_id: "com.zhuangjie.screenshot".into(),
            default_shortcut: "".into(),
        };
        let nod = reconcile_plugin_actions(base, &[no_default], &|_| false);
        assert_eq!(nod.len(), 1);
    }

    /// 插件自定义动作（`plugin:<id>:<name>`）：同样按「可用列表」注入 / 移除，
    /// 且非插件动作的（内置）绑定不受影响。
    #[test]
    fn reconcile_plugin_defined_actions() {
        use super::{
            normalize_plugin_shortcut_action_pure, parse_shortcut_bindings,
            parse_shortcut_bindings_strict, reconcile_plugin_actions, PluginShortcutAction,
            SHORTCUT_ACTION_CLIPBOARD, SHORTCUT_ACTION_SCREENSHOT, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        let rec = || PluginShortcutAction {
            action: "plugin:com.mysearch.recorder:record-toggle".into(),
            plugin_id: "com.mysearch.recorder".into(),
            default_shortcut: "ctrl+alt+r".into(),
        };

        // 归属权校验：插件可以读写自己的简写/全称动作，但不能越权改其它插件的动作
        assert_eq!(
            normalize_plugin_shortcut_action_pure("com.mysearch.recorder", "record-toggle", None)
                .unwrap(),
            "plugin:com.mysearch.recorder:record-toggle"
        );
        assert_eq!(
            normalize_plugin_shortcut_action_pure(
                "com.mysearch.recorder",
                "plugin:com.mysearch.recorder:record-toggle",
                None
            )
            .unwrap(),
            "plugin:com.mysearch.recorder:record-toggle"
        );
        assert!(normalize_plugin_shortcut_action_pure(
            "com.evil.plugin",
            "plugin:com.mysearch.recorder:record-toggle",
            None
        )
        .is_err());
        assert_eq!(
            normalize_plugin_shortcut_action_pure(
                "com.zhuangjie.screenshot",
                SHORTCUT_ACTION_SCREENSHOT,
                Some("com.zhuangjie.screenshot")
            )
            .unwrap(),
            SHORTCUT_ACTION_SCREENSHOT
        );
        assert!(normalize_plugin_shortcut_action_pure(
            "com.evil.plugin",
            SHORTCUT_ACTION_CLIPBOARD,
            Some("com.mysearch.clipboard")
        )
        .is_err());

        // 1) 装了录屏插件 → 注入默认录屏键
        let base = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW }
        ]));
        let with_rec = reconcile_plugin_actions(base.clone(), &[rec()], &|_| false);
        assert_eq!(with_rec.len(), 2);
        assert_eq!(with_rec[1].action, "plugin:com.mysearch.recorder:record-toggle");
        assert_eq!(with_rec[1].shortcut, "ctrl+alt+r");

        // 2) 卸载 → 移除
        let removed = reconcile_plugin_actions(with_rec.clone(), &[], &|_| false);
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].action, SHORTCUT_ACTION_TOGGLE_WINDOW);

        // 3) 用户主动解绑过 → 不注入
        let unbound = reconcile_plugin_actions(base.clone(), &[rec()], &|a| {
            a == "plugin:com.mysearch.recorder:record-toggle"
        });
        assert_eq!(unbound.len(), 1);

        // 4) 默认键被占用 → 不抢
        let taken = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+r", "action": "quick-open", "target": "某常用头" }
        ]));
        let guarded = reconcile_plugin_actions(taken, &[rec()], &|_| false);
        assert_eq!(guarded.len(), 2);
        assert!(!guarded
            .iter()
            .any(|b| b.action == "plugin:com.mysearch.recorder:record-toggle"));

        // 5) 严格解析接受 `plugin:<id>:<name>`，且不需要作用对象
        let parsed = parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+r", "action": "plugin:com.mysearch.recorder:record-toggle" }
        ]))
        .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].target, None);

        // 6) 非法形态（缺动作名）不被当作插件自定义动作（from_value 会丢弃）
        let dropped = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+r", "action": "plugin:com.a.b:" }
        ]));
        assert_eq!(dropped.len(), 1, "缺动作名的非法 plugin: 动作被丢弃");
    }

    /// 剪贴板历史动作：无作用对象。
    #[test]
    fn clipboard_action_needs_no_target() {
        use super::{
            is_known_shortcut_action, parse_shortcut_bindings_strict, DEFAULT_TOGGLE_SHORTCUT,
            SHORTCUT_ACTION_CLIPBOARD, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        assert!(is_known_shortcut_action(SHORTCUT_ACTION_CLIPBOARD));

        // 没有 target 也合法
        let parsed = parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": DEFAULT_TOGGLE_SHORTCUT, "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+v", "action": SHORTCUT_ACTION_CLIPBOARD }
        ]))
        .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].action, SHORTCUT_ACTION_CLIPBOARD);
        assert_eq!(parsed[1].target, None);
    }

    /// 贴图动作：无作用对象，且是**插件动作**（可用性跟随「截图」插件）。
    #[test]
    fn pin_action_needs_no_target() {
        use super::{
            is_known_shortcut_action, is_plugin_shortcut_action, parse_shortcut_bindings_strict,
            DEFAULT_TOGGLE_SHORTCUT, SHORTCUT_ACTION_PIN, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        assert!(is_known_shortcut_action(SHORTCUT_ACTION_PIN));
        assert!(is_plugin_shortcut_action(SHORTCUT_ACTION_PIN));

        // 没有 target 也合法
        let parsed = parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": DEFAULT_TOGGLE_SHORTCUT, "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+p", "action": SHORTCUT_ACTION_PIN }
        ]))
        .unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].action, SHORTCUT_ACTION_PIN);
        assert_eq!(parsed[1].target, None);
    }

    /// 一次性迁移：贴图 ctrl+alt+v → ctrl+alt+p，剪贴板历史 ctrl+alt+b → ctrl+alt+v。
    #[test]
    fn migrate_pin_bindings_moves_pin_to_p_and_restores_clipboard_to_v() {
        use super::{
            migrate_pin_bindings, ShortcutBinding, SHORTCUT_ACTION_CLIPBOARD, SHORTCUT_ACTION_PIN,
            SHORTCUT_ACTION_TOGGLE_WINDOW,
        };
        let b = |shortcut: &str, action: &str, target: Option<&str>| ShortcutBinding {
            shortcut: shortcut.to_string(),
            action: action.to_string(),
            target: target.map(|s| s.to_string()),
        };

        // 1) 过渡版本配置（pin=ctrl+alt+v，clipboard=ctrl+alt+b）→ pin=ctrl+alt+p，clipboard=ctrl+alt+v
        let transitional = vec![
            b("ctrl+alt+s", SHORTCUT_ACTION_TOGGLE_WINDOW, None),
            b("ctrl+alt+b", SHORTCUT_ACTION_CLIPBOARD, None),
            b("ctrl+alt+v", SHORTCUT_ACTION_PIN, None),
            b("ctrl+alt+1", "open-plugin", Some("com.a.b")),
        ];
        let next = migrate_pin_bindings(&transitional).expect("过渡默认键应自动迁移");
        assert_eq!(next.len(), 4);
        let pin = next.iter().find(|x| x.action == SHORTCUT_ACTION_PIN).unwrap();
        let clip = next.iter().find(|x| x.action == SHORTCUT_ACTION_CLIPBOARD).unwrap();
        assert_eq!(pin.shortcut, "ctrl+alt+p");
        assert_eq!(clip.shortcut, "ctrl+alt+v");
        assert_eq!(next[0].shortcut, "ctrl+alt+s");
        assert_eq!(next[3].target.as_deref(), Some("com.a.b"));

        // 2) 更早老版本 / 已对齐配置（clipboard 已经在 ctrl+alt+v）→ 不动
        let pre_v1 = vec![
            b("ctrl+alt+s", SHORTCUT_ACTION_TOGGLE_WINDOW, None),
            b("ctrl+alt+v", SHORTCUT_ACTION_CLIPBOARD, None),
        ];
        assert!(migrate_pin_bindings(&pre_v1).is_none());

        // 3) 用户自定义过键位 → 不动
        let custom = vec![
            b("ctrl+alt+s", SHORTCUT_ACTION_TOGGLE_WINDOW, None),
            b("ctrl+alt+c", SHORTCUT_ACTION_CLIPBOARD, None),
            b("ctrl+alt+q", SHORTCUT_ACTION_PIN, None),
        ];
        assert!(migrate_pin_bindings(&custom).is_none());

        // 4) ctrl+alt+p 已被其它动作占用 → pin 不挤掉别人的键，clipboard 也不强占 ctrl+alt+v
        let p_taken = vec![
            b("ctrl+alt+s", SHORTCUT_ACTION_TOGGLE_WINDOW, None),
            b("ctrl+alt+b", SHORTCUT_ACTION_CLIPBOARD, None),
            b("ctrl+alt+v", SHORTCUT_ACTION_PIN, None),
            b("ctrl+alt+p", "quick-open", Some("某常用头")),
        ];
        assert!(migrate_pin_bindings(&p_taken).is_none());
    }

    /// 桥接读写**必须保留每条绑定的作用对象**。
    ///
    /// 回归防线：曾经的实现把绑定降级成 (action, shortcut) 二元组、写回时统一
    /// `target: null`。于是列表里只要有 open-plugin / quick-filter / quick-open 的
    /// 条目，严格解析就会因「缺作用对象」整体报错——用户只是改一个自己的热键，
    /// 却因为别的绑定而失败（「组合键修改时重新录入不了」的根因）。
    #[test]
    fn plugin_shortcut_bridge_preserves_targets() {
        use super::{
            parse_shortcut_bindings, parse_shortcut_bindings_strict, ShortcutBinding,
            SHORTCUT_ACTION_CLIPBOARD, SHORTCUT_ACTION_OPEN_PLUGIN, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        // 一个「真实世界」的列表：呼出 + 打开插件（带 target）+ 剪贴板历史
        let list: Vec<ShortcutBinding> = parse_shortcut_bindings(&serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "ctrl+alt+1", "action": SHORTCUT_ACTION_OPEN_PLUGIN, "target": "com.a.b" },
            { "shortcut": "ctrl+alt+v", "action": SHORTCUT_ACTION_CLIPBOARD }
        ]));
        assert_eq!(list.len(), 3);

        // 模拟「把剪贴板历史改绑成 ctrl+alt+j」后经桥接写回：
        // 用完整 ShortcutBinding 序列化（即 apply_shortcut_bindings_for_plugin 的做法）
        let mut edited = list.clone();
        for b in edited.iter_mut() {
            if b.action == SHORTCUT_ACTION_CLIPBOARD {
                b.shortcut = "ctrl+alt+j".into();
            }
        }
        let value = serde_json::Value::Array(edited.iter().map(|b| b.to_value()).collect());

        // 关键断言：带 target 的 open-plugin 条目能通过严格解析（不会因它整单失败）
        let parsed = parse_shortcut_bindings_strict(&value)
            .expect("含作用对象的完整绑定必须能通过严格解析");
        assert_eq!(parsed.len(), 3);
        let plugin = parsed
            .iter()
            .find(|b| b.action == SHORTCUT_ACTION_OPEN_PLUGIN)
            .expect("open-plugin 条目应保留");
        assert_eq!(plugin.target.as_deref(), Some("com.a.b"), "作用对象不能丢");
        let clip = parsed
            .iter()
            .find(|b| b.action == SHORTCUT_ACTION_CLIPBOARD)
            .expect("剪贴板条目应保留");
        assert_eq!(clip.shortcut, "ctrl+alt+j", "目标键应已改绑");

        // 反证：旧的「统一 target=null」写法会让整单解析失败（正是当初的故障）
        let degraded: Vec<serde_json::Value> = list
            .iter()
            .map(|b| serde_json::json!({ "shortcut": b.shortcut, "action": b.action, "target": null }))
            .collect();
        assert!(
            parse_shortcut_bindings_strict(&serde_json::Value::Array(degraded)).is_err(),
            "丢掉作用对象后必须被严格解析拒绝（证明修复确有必要）"
        );
    }

    /// 「快速过滤」绑定必须带作用对象（常用头），并原样保留中文文本。
    #[test]
    fn quick_filter_binding_requires_target() {
        use super::{
            parse_shortcut_bindings, parse_shortcut_bindings_strict, ShortcutBinding,
            SHORTCUT_ACTION_QUICK_FILTER, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        // 缺常用头 → 拒绝（否则按下去不知道该填入什么）
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "alt+f", "action": SHORTCUT_ACTION_QUICK_FILTER }
        ]))
        .is_err());

        // 带常用头 → 通过，且 target 保留原文（两侧空白被裁掉）
        let raw = serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "alt+f", "action": SHORTCUT_ACTION_QUICK_FILTER, "target": " 百度翻译 " }
        ]);
        let parsed = parse_shortcut_bindings_strict(&raw).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].target.as_deref(), Some("百度翻译"));

        // 序列化往返一致（settings.json 读写）
        let values: Vec<serde_json::Value> = parsed.iter().map(|b| b.to_value()).collect();
        assert_eq!(
            parse_shortcut_bindings(&serde_json::Value::Array(values)),
            parsed
        );

        // to_value 的字段形态（前端按这些字段名解析）
        let b = ShortcutBinding {
            shortcut: "alt+f".into(),
            action: SHORTCUT_ACTION_QUICK_FILTER.into(),
            target: Some("百度翻译".into()),
        };
        assert_eq!(
            b.to_value(),
            serde_json::json!({
                "shortcut": "alt+f",
                "action": "quick-filter",
                "target": "百度翻译",
            })
        );
    }

    /// 「快捷打开项」绑定必须带匹配文本，并原样保留（含空格 AND 的多个词）。
    #[test]
    fn quick_open_binding_requires_target() {
        use super::{
            parse_shortcut_bindings, parse_shortcut_bindings_strict, ShortcutBinding,
            SHORTCUT_ACTION_QUICK_OPEN, SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        // 缺匹配文本 → 拒绝（否则按下去不知道该找哪一项）
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "alt+o", "action": SHORTCUT_ACTION_QUICK_OPEN }
        ]))
        .is_err());

        // 带匹配文本 → 通过；两侧空白裁掉，内部空格（AND 语义）保留
        let raw = serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "alt+o", "action": SHORTCUT_ACTION_QUICK_OPEN, "target": "  百度 翻译 " }
        ]);
        let parsed = parse_shortcut_bindings_strict(&raw).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].target.as_deref(), Some("百度 翻译"));

        // 序列化往返一致
        let values: Vec<serde_json::Value> = parsed.iter().map(|b| b.to_value()).collect();
        assert_eq!(
            parse_shortcut_bindings(&serde_json::Value::Array(values)),
            parsed
        );

        // to_value 的字段形态
        let b = ShortcutBinding {
            shortcut: "alt+o".into(),
            action: SHORTCUT_ACTION_QUICK_OPEN.into(),
            target: Some("百度翻译".into()),
        };
        assert_eq!(
            b.to_value(),
            serde_json::json!({
                "shortcut": "alt+o",
                "action": "quick-open",
                "target": "百度翻译",
            })
        );
    }

    /// 「快捷搜索」绑定必须带搜索词（只搜索、不打开），并原样保留（含空格 AND 的多个词）。
    #[test]
    fn quick_search_binding_requires_target() {
        use super::{
            action_requires_target, is_known_shortcut_action, parse_shortcut_bindings,
            parse_shortcut_bindings_strict, ShortcutBinding, SHORTCUT_ACTION_QUICK_SEARCH,
            SHORTCUT_ACTION_TOGGLE_WINDOW,
        };

        // 新类型必须被识别、且属于「需要作用对象」的一类
        assert!(is_known_shortcut_action(SHORTCUT_ACTION_QUICK_SEARCH));
        assert!(action_requires_target(SHORTCUT_ACTION_QUICK_SEARCH));

        // 缺搜索词 → 拒绝（否则按下去不知道该搜什么）
        assert!(parse_shortcut_bindings_strict(&serde_json::json!([
            { "shortcut": "alt+s", "action": SHORTCUT_ACTION_QUICK_SEARCH }
        ]))
        .is_err());

        // 带搜索词 → 通过；两侧空白裁掉，内部空格保留
        let raw = serde_json::json!([
            { "shortcut": "ctrl+alt+s", "action": SHORTCUT_ACTION_TOGGLE_WINDOW },
            { "shortcut": "alt+s", "action": SHORTCUT_ACTION_QUICK_SEARCH, "target": "  周报 模板 " }
        ]);
        let parsed = parse_shortcut_bindings_strict(&raw).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].target.as_deref(), Some("周报 模板"));

        // 序列化往返一致
        let values: Vec<serde_json::Value> = parsed.iter().map(|b| b.to_value()).collect();
        assert_eq!(
            parse_shortcut_bindings(&serde_json::Value::Array(values)),
            parsed
        );

        // to_value 的字段形态
        let b = ShortcutBinding {
            shortcut: "alt+s".into(),
            action: SHORTCUT_ACTION_QUICK_SEARCH.into(),
            target: Some("周报模板".into()),
        };
        assert_eq!(
            b.to_value(),
            serde_json::json!({
                "shortcut": "alt+s",
                "action": "quick-search",
                "target": "周报模板",
            })
        );
    }

    #[test]
    fn autostart_defaults_to_enabled() {
        // 产品规则：默认开机自启（安装后即随系统登录启动），用户在设置里可关闭。
        assert!(super::DEFAULT_AUTOSTART_ENABLED);
    }

    /// 备份归档：路径安全校验（zip-slip 之外，Rust 侧还要挡住绝对路径与盘符）
    #[test]
    fn backup_rejects_unsafe_paths() {
        use super::backup::is_safe_relative_public;
        for bad in ["", "../x", "a/../../b", "/etc/passwd", "C:/x", "\\\\server\\share", "a\0b"] {
            assert!(!is_safe_relative_public(bad), "应拒绝: {bad}");
        }
        for good in ["a.txt", "plugins/com.a.b/plugin.json", "plugin-data/com.a.b/db.sqlite"] {
            assert!(is_safe_relative_public(good), "应接受: {good}");
        }
    }

    /// 备份归档：派生缓存（可再下载的工具二进制）必须被排除，不进备份。
    ///
    /// 这是磁盘占用膨胀的根因修复：录屏插件下载的 ffmpeg/ffprobe 两个共 ~320MB
    /// 曾被整份打进每个 `.msbackup`，而 `KEEP_BACKUPS = 12` 份上限下最坏能攒到
    /// ~1.6GB。删掉它们不丢任何用户数据（下次用到会重新下载）。
    #[test]
    fn backup_excludes_reconstructible_plugin_data() {
        use super::backup::is_reconstructible_plugin_data_public as is_recon;

        // ffmpeg 工具缓存：目录名命中即排除（不区分大小写、任意层级）
        assert!(is_recon("com.mysearch.recorder/ffmpeg/ffmpeg.exe"));
        assert!(is_recon("com.mysearch.recorder/ffmpeg/ffprobe.exe"));
        assert!(is_recon("com.mysearch.recorder/ffmpeg/bin/ffmpeg"));
        assert!(is_recon("com.mysearch.recorder/FFmpeg/ffmpeg.exe"));
        assert!(is_recon("com.other.plugin/ffmpeg"), "空目录也要挡");

        // 可执行/原生扩展名：下载或编译产物
        assert!(is_recon("com.mysearch.recorder/helper.exe"));
        assert!(is_recon("com.mysearch.recorder/lib/avcodec-61.dll"));
        assert!(is_recon("com.mysearch.recorder/native.node"));
        assert!(is_recon("com.mysearch.recorder/lib/foo.so"));
        assert!(is_recon("com.mysearch.recorder/lib/foo.dylib"));

        // **用户态数据必须保留**——录屏产出是用户亲手录的，删了就真没了
        assert!(!is_recon("com.mysearch.recorder/recordings/rec-20260930.mp4"));
        assert!(!is_recon("com.mysearch.recorder/config.json"));
        assert!(!is_recon("com.mysearch.recorder/probe/metadata.json"));
        assert!(!is_recon("com.mysearch.clipboard/clipboard/index.json"));
        assert!(!is_recon("com.mysearch.clipboard/clipboard/1791439498744-54.png"));
        assert!(!is_recon("com.zhuangjie.screenshot/shots/shot-1.png"));

        // 不是「工具」的同名文件不该被误伤
        assert!(!is_recon("com.demo.data/notes/about-ffmpeg.txt"));
        assert!(!is_recon("com.demo.data/docs/ffmpeg.md"));
        // 反过来：文件名里带 ffmpeg 但扩展名是可执行文件的仍要挡
        assert!(is_recon("com.demo.data/bin/my-ffmpeg.exe"));
    }

    /// 归档往返：打包 → 预览 → 条目内容一致（不依赖 AppHandle 的部分）
    #[test]
    fn backup_archive_round_trips() {
        use super::backup::{build_archive_from_parts, inspect_archive};
        let local = serde_json::json!({
            "subscribes": "<tis::https://example.com/a.ms />",
            "ITEM_WEIGHT_CACHE_KEY": { "abc": 3 },
        });
        let settings = serde_json::json!({ "autostart_enabled": true });
        let files: Vec<(String, Vec<u8>)> = vec![
            ("plugins/com.demo/plugin.json".into(), br#"{"id":"com.demo"}"#.to_vec()),
            ("plugin-data/com.demo/db.bin".into(), vec![1, 2, 3, 4]),
        ];
        let bytes = build_archive_from_parts(local.clone(), settings.clone(), files, "9.9.9").unwrap();
        let info = inspect_archive(&bytes).unwrap();
        assert_eq!(info["formatVersion"], 1);
        assert_eq!(info["appVersion"], "9.9.9");
        assert_eq!(info["localStorageKeys"], 2);
        assert_eq!(info["pluginIds"][0], "com.demo");
        assert_eq!(info["hasPlugins"], true);
        assert_eq!(info["hasPluginData"], true);
        // 同一份数据再解出来必须一模一样（还原路径读取的正是这些条目）
        let entries = super::backup::read_archive_public(&bytes).unwrap();
        let restored: serde_json::Value =
            serde_json::from_slice(&entries["state/local-storage.json"]).unwrap();
        assert_eq!(restored, local);
        let restored_settings: serde_json::Value =
            serde_json::from_slice(&entries["state/settings.json"]).unwrap();
        assert_eq!(restored_settings, settings);
        assert_eq!(entries["plugin-data/com.demo/db.bin"], vec![1u8, 2, 3, 4]);
    }

    /// 拒绝「不是备份包」的文件，避免用户选错文件时给出莫名其妙的报错
    #[test]
    fn backup_inspect_rejects_foreign_zip() {
        use super::backup::inspect_archive;
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
            use std::io::Write;
            let opts: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default();
            w.start_file("random.txt", opts).unwrap();
            w.write_all(b"hello").unwrap();
            w.finish().unwrap();
        }
        let err = inspect_archive(&buf).unwrap_err();
        assert!(err.contains("不是「我的搜索」的备份归档"), "实际: {err}");
    }

/// HTTP 日期解析（WebDAV 的 Last-Modified）
    #[test]
    fn parses_remote_timestamps() {
        use super::cloud::parse_http_date_public;
        // RFC 1123（WebDAV 的 Last-Modified）
        assert_eq!(parse_http_date_public("Wed, 21 Oct 2015 07:28:00 GMT"), 1445412480000);
        // 解析不出来返回 0（上层退化成「按版本号判断」），而不是 panic
        assert_eq!(parse_http_date_public("garbage"), 0);
    }

    /// 远端路径安全（用户可自定义远端文件名，不能让它跑到父目录）
    #[test]
    fn sync_rejects_unsafe_remote_paths() {
        use super::cloud;
        assert!(!cloud::is_safe_remote_path_public("../x.msbackup"));
        assert!(!cloud::is_safe_remote_path_public("/abs.msbackup"));
        assert!(!cloud::is_safe_remote_path_public("https://evil/x"));
        assert!(cloud::is_safe_remote_path_public("my-search-backup.msbackup"));
        assert!(cloud::is_safe_remote_path_public("folder/backup.msbackup"));
    }

    #[test]
    fn autostart_pref_round_trips_through_json() {
        assert_eq!(serde_json::Value::Bool(false).as_bool(), Some(false));
        assert_eq!(serde_json::Value::Bool(true).as_bool(), Some(true));
        // 历史文件里缺键 / 类型不符时 as_bool() 返回 None，上层回落到默认值
        assert_eq!(serde_json::Value::String("true".into()).as_bool(), None);
    }

    #[test]
    fn parses_registered_exe_path_from_run_value() {
        use super::parse_autostart_exe;
        // auto-launch 在无参数时写成裸路径（可能带结尾空格）
        assert_eq!(
            parse_autostart_exe(r"C:\Users\a\AppData\Local\MySearch\my-search-desktop.exe "),
            r"C:\Users\a\AppData\Local\MySearch\my-search-desktop.exe"
        );
        // 带引号 + 参数
        assert_eq!(
            parse_autostart_exe(r#""C:\Program Files\MySearch\MySearch.exe" --from-autostart"#),
            r"C:\Program Files\MySearch\MySearch.exe"
        );
        // 带引号、无参数
        assert_eq!(
            parse_autostart_exe(r#""D:\a b\MySearch.exe""#),
            r"D:\a b\MySearch.exe"
        );
        // 不带引号 + 参数：截到 .exe 为止
        assert_eq!(
            parse_autostart_exe(r"D:\code\my-search-desktop\target\debug\my-search-desktop.exe --silent"),
            r"D:\code\my-search-desktop\target\debug\my-search-desktop.exe"
        );
        // 大小写不敏感（.EXE）
        assert_eq!(parse_autostart_exe(r"C:\X\App.EXE"), r"C:\X\App.EXE");
        // 完整路径里的 .exe 不会被误当参数起点，目录名含 .exe 的极端情况按最后一个切
        assert_eq!(
            parse_autostart_exe(r"C:\tools\foo.exe\packed.exe --x"),
            r"C:\tools\foo.exe\packed.exe"
        );
    }

    #[test]
    fn autostart_path_match_ignores_case_slash_and_args() {
        use super::autostart_path_matches;
        let current = r"D:\code\my-search-desktop\src-tauri\target\debug\my-search-desktop.exe";
        // 与注册表实际写入的形态一致（含结尾空格）
        assert!(autostart_path_matches(&format!("{current} "), current));
        // 大小写不同视为同一文件（Windows 路径大小写不敏感）
        assert!(autostart_path_matches(&current.to_uppercase(), current));
        // 正反斜杠等价
        assert!(autostart_path_matches(
            r"D:/code/my-search-desktop/src-tauri/target/debug/my-search-desktop.exe",
            current
        ));
        // 换了位置（旧 debug 路径 vs 新安装路径）必须判定为「不一致」→ 触发自愈
        assert!(!autostart_path_matches(
            r"C:\Program Files\MySearch\MySearch.exe",
            current
        ));
        // 同目录不同文件名不算一致
        assert!(!autostart_path_matches(
            r"D:\code\my-search-desktop\src-tauri\target\debug\other.exe",
            current
        ));
        // 空值不得误判为一致（否则自愈逻辑会跳过修复）
        assert!(!autostart_path_matches("", current));
        assert!(!autostart_path_matches(current, ""));
    }

    #[test]
    fn box_width_ratio_follows_original_media_queries() {
        // 还原油猴版 @media 分档：>1400 → 52%，>1200 → 60%，>800 → 70%，否则 80%
        use super::box_width_ratio;
        assert_eq!(box_width_ratio(2560.0), 0.52);
        assert_eq!(box_width_ratio(1920.0), 0.52);
        // 1400 落在下界（原脚本 min-width:1400.1 不命中）→ 60%
        assert_eq!(box_width_ratio(1400.0), 0.60);
        // 1400.1 命中 min-width:1400.1 → 52%
        assert_eq!(box_width_ratio(1400.1), 0.52);
        assert_eq!(box_width_ratio(1300.0), 0.60);
        // 1200 命中 max-width:1200 → 70%
        assert_eq!(box_width_ratio(1200.0), 0.70);
        assert_eq!(box_width_ratio(1000.0), 0.70);
        // 800 命中 max-width:800 → 80%
        assert_eq!(box_width_ratio(800.0), 0.80);
        assert_eq!(box_width_ratio(640.0), 0.80);
    }

    #[test]
    fn snap_to_scale_grid_yields_integral_css_and_device_pixels() {
        // 判据：吸附后逻辑值必须是整数（CSS 整数），且 ×缩放也是整数（物理整数）。
        // 两者缺一不可：只有物理整数时 CSS 仍可能是小数（如 1498÷1.5=998.667），
        // 边框矩形边缘落在小数 CSS 像素上，逐边取整后右边框/下边框变细。
        use super::{snap_to_scale_grid, SnapMode};
        let cases: &[(f64, f64)] = &[
            // (逻辑宽度, 缩放)
            (998.4, 1.0),  // 1920×0.52，100% 缩放（也非整数逻辑像素）
            (887.47, 1.5), // 2560/1.5×0.52，150% 缩放
            (653.7, 2.0),  // 200% 缩放
            (520.3, 1.25), // 125% 缩放
            (320.0, 1.5),  // MIN_WINDOW_WIDTH 下界
            (998.0, 1.0),  // 已是整数，保持不变
            (999.0, 1.5),  // 150% 下的奇数宽：吸附到 1000（旧实现原样放行 → 右边框细）
        ];
        for &(logical, scale) in cases {
            let snapped = snap_to_scale_grid(logical, scale, SnapMode::Round);
            let css = snapped;
            let phys = snapped * scale;
            assert!(
                (css - css.round()).abs() < 1e-6,
                "逻辑宽 {logical} @ {scale}x 吸附后 CSS 宽 {css} 不是整数"
            );
            assert!(
                (phys - phys.round()).abs() < 1e-6,
                "逻辑宽 {logical} @ {scale}x 吸附后物理宽 {phys} 不是整数"
            );
            // 吸附偏差不超过半步网格：逻辑上最坏 k/2，物理上最坏 k×scale/2
            // （如 150% k=2 → 物理最坏 1.5 设备像素；宽 887.47→888 @1.5x 偏差 0.795）
            let k = super::scale_grid_step(scale);
            assert!(
                (phys - logical * scale).abs() <= k * scale / 2.0 + 1e-9,
                "逻辑宽 {logical} @ {scale}x 吸附偏差超过半步网格"
            );
        }
        // 具体值：1920×0.52=998.4 → 100% 下 k=1 → 998.0
        assert_eq!(snap_to_scale_grid(998.4, 1.0, SnapMode::Round), 998.0);
        // 150% k=2：999（奇数）→ 1000；998 保持；887.47 → 888（×1.5=1332 整数）
        assert_eq!(snap_to_scale_grid(999.0, 1.5, SnapMode::Round), 1000.0);
        assert_eq!(snap_to_scale_grid(998.0, 1.5, SnapMode::Round), 998.0);
        assert_eq!(snap_to_scale_grid(887.47, 1.5, SnapMode::Round), 888.0);
        // 125% k=4：998.4 → 1000（×1.25=1250 整数）
        assert_eq!(snap_to_scale_grid(998.4, 1.25, SnapMode::Round), 1000.0);
        // 高度 ceil：301.333 @1.5 → 302（向上取格点，宁高勿裁）
        assert_eq!(snap_to_scale_grid(301.333, 1.5, SnapMode::Ceil), 302.0);
        // 非法缩放兜底：退化为逻辑取整
        assert_eq!(snap_to_scale_grid(998.4, 0.0, SnapMode::Round), 998.0);
        // NaN 原样返回（调用方守卫语义不变）
        assert!(snap_to_scale_grid(f64::NAN, 1.5, SnapMode::Round).is_nan());
    }

    /// 高度取整口径：只向上取整到设备像素，**不**吸附 CSS 网格。
    ///
    /// 回归点：120% 缩放（k=5）下 48 曾被网格 ceil 抬到 50，多出的 2 逻辑像素
    /// 让 html/body 的白底露在 `#my_search_box` 下边框下面（「搜索框下巴」）。
    #[test]
    fn snap_height_rounds_to_device_pixels_only() {
        use super::snap_height_to_physical;
        let h = snap_height_to_physical(48.0, 1.2);
        assert!(
            (h - 58.0 / 1.2).abs() < 1e-9,
            "48@1.2 应只取整到设备像素（58/1.2≈48.333），实得 {h}"
        );
        assert!(h < 50.0, "48@1.2 不应再被抬到 50（网格吸附的老行为）");
        // 常见缩放本来就落在设备像素上，保持不变
        assert_eq!(snap_height_to_physical(48.0, 1.0), 48.0);
        assert_eq!(snap_height_to_physical(48.0, 1.25), 48.0);
        assert_eq!(snap_height_to_physical(48.0, 1.5), 48.0);
        // 任意缩放/高度：不低于内容（不能裁掉下边框），且物理像素为整数
        for scale in [1.0, 1.1, 1.2, 1.25, 1.5, 1.75, 2.0] {
            for v in [48.0, 116.0, 301.333, 560.0] {
                let out = snap_height_to_physical(v, scale);
                assert!(out >= v - 1e-9, "{v}@{scale} 被裁到 {out}");
                let phys = out * scale;
                assert!(
                    (phys - phys.round()).abs() < 1e-6,
                    "{v}@{scale} 取整后物理高 {phys} 不是整数"
                );
                assert!(
                    out - v < 1.0 / scale + 1e-9,
                    "{v}@{scale} 多出超过 1 设备像素：{out}"
                );
            }
        }
        // 非法输入原样返回（调用方守卫语义不变）
        assert!(snap_height_to_physical(f64::NAN, 1.2).is_nan());
    }

    fn jsdelivr(url: &str) -> Option<String> {
        convert_raw_to_jsdelivr(url)
    }

    #[test]
    fn parses_refs_heads_form() {
        // 官方订阅使用的 refs/heads 形式
        assert_eq!(
            jsdelivr(
                "https://raw.githubusercontent.com/My-Search/official-subscribe/refs/heads/dev/only-system-index.ms"
            )
            .as_deref(),
            Some(
                "https://cdn.jsdelivr.net/gh/My-Search/official-subscribe@dev/only-system-index.ms"
            )
        );
    }

    #[test]
    fn parses_refs_tags_form() {
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/o/r/refs/tags/v1.2.3/a/b.md").as_deref(),
            Some("https://cdn.jsdelivr.net/gh/o/r@v1.2.3/a/b.md")
        );
    }

    #[test]
    fn parses_root_level_file() {
        // 回归：owner/repo/branch/file（4 段，文件在仓库根目录）曾被误判为 None
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/owner/repo/main/index.ms").as_deref(),
            Some("https://cdn.jsdelivr.net/gh/owner/repo@main/index.ms")
        );
    }

    #[test]
    fn parses_nested_path() {
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/owner/repo/main/a/b/c.md").as_deref(),
            Some("https://cdn.jsdelivr.net/gh/owner/repo@main/a/b/c.md")
        );
    }

    #[test]
    fn keeps_non_ascii_path() {
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/o/r/refs/heads/dev/系统数据项/ai-app.md")
                .as_deref(),
            Some("https://cdn.jsdelivr.net/gh/o/r@dev/系统数据项/ai-app.md")
        );
    }

    #[test]
    fn rejects_missing_file_path() {
        // 只有分支没有文件名：不能拼出 @refs/heads/dev 这类非法 CDN URL
        assert_eq!(jsdelivr("https://raw.githubusercontent.com/o/r/main"), None);
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/o/r/refs/heads/dev"),
            None
        );
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/o/r/refs/pull/1/head"),
            None
        );
    }

    #[test]
    fn rejects_foreign_host() {
        assert_eq!(jsdelivr("https://example.com/o/r/main/a.md"), None);
        assert_eq!(jsdelivr("https://api.github.com/repos/o/r"), None);
    }

    #[test]
    fn ignores_extra_slashes_and_trailing_whitespace_segments() {
        // 连续斜杠产生的空段不参与解析
        assert_eq!(
            jsdelivr("https://raw.githubusercontent.com/o/r//main/a.md").as_deref(),
            Some("https://cdn.jsdelivr.net/gh/o/r@main/a.md")
        );
    }

    #[test]
    fn api_url_matches_jsdelivr_parse() {
        assert_eq!(
            convert_raw_to_api("https://raw.githubusercontent.com/owner/repo/main/index.ms")
                .as_deref(),
            Some("https://api.github.com/repos/owner/repo/contents/index.ms?ref=main")
        );
        assert_eq!(
            convert_raw_to_api(
                "https://raw.githubusercontent.com/My-Search/official-subscribe/refs/heads/dev/系统数据项/ai-app.md"
            )
            .as_deref(),
            Some(
                "https://api.github.com/repos/My-Search/official-subscribe/contents/系统数据项/ai-app.md?ref=dev"
            )
        );
        assert_eq!(
            convert_raw_to_api("https://raw.githubusercontent.com/owner/repo/main"),
            None
        );
    }

    #[test]
    fn parse_tuple_is_consistent() {
        let (owner, repo, branch, path) = parse_raw_github_url(
            "https://raw.githubusercontent.com/o/r/refs/heads/main/a.md",
        )
        .unwrap();
        assert_eq!((owner, repo, branch, path.as_str()), ("o", "r", "main", "a.md"));
    }

    #[test]
    fn user_agent_carries_crate_version() {
        // UA 末尾版本必须跟随 CARGO_PKG_VERSION（曾写死停留在 7.9.12）
        assert!(super::UA.ends_with(env!("CARGO_PKG_VERSION")));
        assert!(super::UA.contains("MySearchDesktop/"));
    }

    // ---------- 版本更新：数据源解析 ----------

    #[test]
    fn parses_github_api_release() {
        let json: serde_json::Value = serde_json::json!({
            "tag_name": "v7.9.17",
            "html_url": "https://github.com/My-Search/my-search-desktop/releases/tag/v7.9.17",
            "assets": [
                { "name": "MySearch_7.9.17_x64_en-US.msi",
                  "browser_download_url": "https://github.com/o/r/releases/download/v7.9.17/a.msi" },
                { "name": "MySearch_7.9.17_x64.dmg",
                  "browser_download_url": "https://github.com/o/r/releases/download/v7.9.17/a.dmg" }
            ]
        });
        let (tag, url, assets) = super::parse_api_release(&json).unwrap();
        assert_eq!(tag, "7.9.17"); // 前置 v 已剥离
        assert_eq!(
            url,
            "https://github.com/My-Search/my-search-desktop/releases/tag/v7.9.17"
        );
        assert_eq!(assets.len(), 2);
        assert_eq!(assets[0].name, "MySearch_7.9.17_x64_en-US.msi");
    }

    #[test]
    fn api_release_without_tag_is_none() {
        assert!(super::parse_api_release(&serde_json::json!({ "assets": [] })).is_none());
    }

    #[test]
    fn parses_atom_first_entry() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Release notes</title>
  <entry>
    <id>tag:github.com,2008:Repository/1319700718/v7.9.17</id>
    <link rel="alternate" type="text/html" href="https://github.com/My-Search/my-search-desktop/releases/tag/v7.9.17"/>
    <title>我的搜索 v7.9.17</title>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1319700718/v7.9.16</id>
    <link rel="alternate" type="text/html" href="https://github.com/My-Search/my-search-desktop/releases/tag/v7.9.16"/>
  </entry>
</feed>"#;
        let (tag, url) = super::parse_atom_latest(xml).unwrap();
        assert_eq!(tag, "7.9.17"); // 取首个 entry，不是 7.9.16
        assert!(url.ends_with("/releases/tag/v7.9.17"));
    }

    #[test]
    fn atom_without_entry_is_none() {
        assert!(super::parse_atom_latest("<feed></feed>").is_none());
    }

    #[test]
    fn parses_jsdelivr_resolved_version() {
        let json: serde_json::Value = serde_json::json!({
            "type": "gh",
            "name": "My-Search/my-search-desktop",
            "version": "7.9.17"
        });
        assert_eq!(super::parse_jsdelivr_version(&json).as_deref(), Some("7.9.17"));
        assert!(super::parse_jsdelivr_version(&serde_json::json!({})).is_none());
    }

    #[test]
    fn parses_assets_from_expanded_html() {
        let html = r#"<div>
          <a href="/My-Search/my-search-desktop/releases/download/v7.9.17/MySearch_7.9.17_x64_en-US.msi">msi</a>
          <a href="/My-Search/my-search-desktop/releases/download/v7.9.17/MySearch_7.9.17_aarch64.dmg">dmg</a>
          <a href="/My-Search/my-search-desktop/releases/tag/v7.9.17">other</a>
        </div>"#;
        let assets = super::parse_assets_from_html(html);
        assert_eq!(assets.len(), 2);
        assert_eq!(assets[0].name, "MySearch_7.9.17_x64_en-US.msi");
        assert_eq!(
            assets[0].url,
            "https://github.com/My-Search/my-search-desktop/releases/download/v7.9.17/MySearch_7.9.17_x64_en-US.msi"
        );
    }

    #[test]
    fn pick_asset_prefers_matching_arch() {
        let assets = vec![
            super::ReleaseAsset { name: "App_7.9.17_aarch64.dmg".into(), url: "u-arm".into() },
            super::ReleaseAsset { name: "App_7.9.17_x64.dmg".into(), url: "u-x64".into() },
        ];
        // x64 必须拿到 x64 包，而不是列表里第一个的 aarch64（旧实现的 bug）
        assert_eq!(
            super::pick_asset(&assets, ".dmg", &["x64", "x86_64", "amd64"]).as_deref(),
            Some("u-x64")
        );
        assert_eq!(
            super::pick_asset(&assets, ".dmg", &["aarch64", "arm64"]).as_deref(),
            Some("u-arm")
        );
    }

    #[test]
    fn pick_asset_falls_back_to_extension_only() {
        let assets = vec![super::ReleaseAsset {
            name: "App_7.9.17_amd64.AppImage".into(),
            url: "u".into(),
        }];
        // 架构别名未覆盖时仍能按后缀命中
        assert_eq!(
            super::pick_asset(&assets, ".AppImage", &["mips"]).as_deref(),
            Some("u")
        );
        // 后缀不匹配 → None
        assert!(super::pick_asset(&assets, ".msi", &["x64"]).is_none());
    }

    #[test]
    fn sanitize_view_size_rejects_illegal_values() {
        use super::sanitize_view_size;
        // 合法尺寸原样通过
        assert_eq!(sanitize_view_size(Some((900.0, 700.0))), Some((900.0, 700.0)));
        // 未设置 / 任一为空 / 非有限 / 非正 → 一律判为无效（呼出退回常态）
        assert_eq!(sanitize_view_size(None), None);
        assert_eq!(sanitize_view_size(Some((0.0, 700.0))), None);
        assert_eq!(sanitize_view_size(Some((900.0, 0.0))), None);
        assert_eq!(sanitize_view_size(Some((-1.0, 700.0))), None);
        assert_eq!(sanitize_view_size(Some((f64::NAN, 700.0))), None);
        assert_eq!(sanitize_view_size(Some((900.0, f64::INFINITY))), None);
    }

    #[test]
    fn full_center_centers_both_axes() {
        use super::full_center_offsets;
        // 1920×1080 屏幕，900×700 窗口：水平 (1920-900)/2=510，垂直 (1080-700)/2=190
        assert_eq!(full_center_offsets(1920, 1080, 900, 700), (510, 190));
        // 上下左右边距相等（真居中，而非 top_center 的「顶部 22%」）
        let (x, y) = full_center_offsets(1000, 1000, 400, 200);
        assert_eq!(x, 300);
        assert_eq!(y, 400);
    }

    #[test]
    fn full_center_clamps_when_window_exceeds_screen() {
        use super::full_center_offsets;
        // 窗口高于屏幕：余量为负 → 取 0 贴顶，绝不能为负（否则窗口被推到屏幕上方）
        assert_eq!(full_center_offsets(1280, 720, 800, 900), (240, 0));
        // 窗口宽于屏幕：同理取 0 贴左
        assert_eq!(full_center_offsets(800, 600, 1000, 400), (0, 100));
        // 恰好等宽等高：偏移为 0（不 panic、不溢出）
        assert_eq!(full_center_offsets(600, 400, 600, 400), (0, 0));
    }

    #[test]
    fn full_center_takes_precedence_over_top_center_ratio() {
        use super::full_center_offsets;
        // 回归守卫：完全居中的 y 必须是「余量的一半」，而不是 top_center 的
        // 「屏高×0.22」。用同一组输入分别算两种口径，断言两者确实不同——
        // 防止将来有人图省事把呼出定位错接到 top_center 公式上。
        let (_, center_y) = full_center_offsets(1920, 1080, 900, 700);
        let top_center_y = (1080.0 * 0.22) as u32; // = 237
        assert_eq!(center_y, 190);
        assert_ne!(center_y, top_center_y);
    }
}
