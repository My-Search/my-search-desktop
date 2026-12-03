//! 查看端「键盘独占」模式：在本地安装 WH_KEYBOARD_LL 低级钩子，拦截物理键盘，
//! 通过 stdout 逐行 JSON 把按键交给插件后台，再转发到被控端。
//!
//! 这是独立进程、独立协议：stdout 只输出一行一个 JSON，不参与正常抓屏 helper 的
//! 二进制帧协议。父进程结束（任务管理器/断开远控）时进程被终止，钩子随进程释放，
//! 本地键盘立即恢复。
//!
//! 两种启动方式：
//!   - `--keyboard-hook`：装好钩子就立即吞键（老行为）；
//!   - `--keyboard-hook --idle`：先装钩子但**放行**所有按键，等 stdin 收到 `on`
//!     才开始吞。这样「接管/释放」只是一次管道写入，不再每次重新 spawn 进程、
//!     重新装钩子——远控窗口一聚焦就能立刻接管，切走后也能立刻把键盘还给本机。
//!
//! stdin 命令（一行一条）：`on` / `off` / `exit`；管道关闭（父进程没了）直接退出。

use serde_json::json;
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, OnceLock};
use std::thread;

use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, HC_ACTION, KBDLLHOOKSTRUCT, LLKHF_EXTENDED, MSG, SetWindowsHookExW,
    UnhookWindowsHookEx, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
};

struct KeyEvent {
    vk: u32,
    down: bool,
    scan: u32,
    extended: bool,
}

static TX: OnceLock<mpsc::SyncSender<KeyEvent>> = OnceLock::new();

/// 是否吞键。false 时钩子只旁路，按键照常进入本机应用。
static CAPTURING: AtomicBool = AtomicBool::new(true);

unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let kb = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
        let msg = wparam as u32;
        if msg == WM_KEYDOWN || msg == WM_KEYUP || msg == WM_SYSKEYDOWN || msg == WM_SYSKEYUP {
            // 未接管：放行，本机照常响应（窗口不在前台时绝不该把按键送去远控）。
            if !CAPTURING.load(Ordering::Relaxed) {
                return unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) };
            }
            let down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            let event = KeyEvent {
                vk: kb.vkCode,
                down,
                scan: kb.scanCode,
                extended: (kb.flags & LLKHF_EXTENDED) != 0,
            };
            if let Some(tx) = TX.get() {
                // 非阻塞：钩子回调绝不能因为 stdout/管道背压卡住系统输入线程。
                let _ = tx.try_send(event);
            }
            // 返回 1 表示吞掉该按键，本地应用/浏览器/宿主都收不到。
            return 1;
        }
    }
    unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
}

fn send_event(value: serde_json::Value) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// 返回进程退出码。安装失败时 stdout 会有一条 `{"event":"error"}`。
pub fn run() -> i32 {
    // --idle：装钩子但先放行，等 `on` 命令再接管。
    let idle = std::env::args().any(|a| a == "--idle");
    let _ = CAPTURING.swap(!idle, Ordering::Relaxed);

    let (tx, rx) = mpsc::sync_channel::<KeyEvent>(256);
    let _ = TX.set(tx);
    thread::spawn(move || {
        while let Ok(k) = rx.recv() {
            let line = json!({
                "event": "key",
                "vk": k.vk,
                "down": k.down,
                "scan": k.scan,
                "extended": k.extended
            })
            .to_string();
            // 每行单独取一次 stdout 锁：常驻持锁会让 stdin 线程的 ack 永远写不出去。
            let mut out = io::stdout().lock();
            if writeln!(out, "{line}").is_err() {
                break;
            }
            let _ = out.flush();
        }
    });

    unsafe {
        let hmod = GetModuleHandleW(std::ptr::null());
        if hmod.is_null() {
            send_event(json!({ "event": "error", "message": "获取模块句柄失败" }));
            return 1;
        }
        let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), hmod, 0);
        if hook.is_null() {
            send_event(json!({ "event": "error", "message": "安装键盘钩子失败（可能被安全软件拦截）" }));
            return 1;
        }

        send_event(json!({ "event": "ready", "capturing": CAPTURING.load(Ordering::Relaxed) }));

        // 父进程（插件后台）崩溃/被结束时，stdin 管道会关闭。这里必须主动退出，
        // 否则钩子进程会残留并继续吞掉整台机器的键盘，用户只能去任务管理器杀进程。
        thread::spawn(move || {
            let stdin = io::stdin();
            // 整个循环复用同一个锁：每次重新 lock 会把缓冲里多读到的命令行丢掉。
            let mut lock = stdin.lock();
            let mut line = String::new();
            loop {
                line.clear();
                match lock.read_line(&mut line) {
                    Ok(0) | Err(_) => std::process::exit(0),
                    Ok(_) => {
                        match line.trim() {
                            "on" => {
                                CAPTURING.store(true, Ordering::Relaxed);
                                send_event(json!({ "event": "capture", "capturing": true }));
                            }
                            "off" => {
                                CAPTURING.store(false, Ordering::Relaxed);
                                send_event(json!({ "event": "capture", "capturing": false }));
                            }
                            "exit" => std::process::exit(0),
                            // 空行/未知命令忽略：保持当前状态。
                            _ => {}
                        }
                    }
                }
            }
        });

        let mut msg = MSG::default();
        loop {
            // 低级键盘钩子必须在安装线程的消息循环里回调；没有窗口也能泵消息。
            let ret = GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0);
            if ret <= 0 {
                break;
            }
        }
        let _ = UnhookWindowsHookEx(hook);
    }
    0
}
