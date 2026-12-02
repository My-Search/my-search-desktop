//! 查看端「键盘独占」模式：在本地安装 WH_KEYBOARD_LL 低级钩子，拦截物理键盘，
//! 通过 stdout 逐行 JSON 把按键交给插件后台，再转发到被控端。
//!
//! 这是独立进程、独立协议：stdout 只输出一行一个 JSON，不参与正常抓屏 helper 的
//! 二进制帧协议。父进程结束（任务管理器/断开远控）时进程被终止，钩子随进程释放，
//! 本地键盘立即恢复。

use serde_json::json;
use std::io::{self, Read, Write};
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

unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let kb = unsafe { &*(lparam as *const KBDLLHOOKSTRUCT) };
        let msg = wparam as u32;
        if msg == WM_KEYDOWN || msg == WM_KEYUP || msg == WM_SYSKEYDOWN || msg == WM_SYSKEYUP {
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
    let (tx, rx) = mpsc::sync_channel::<KeyEvent>(256);
    let _ = TX.set(tx);
    thread::spawn(move || {
        let mut out = io::stdout().lock();
        while let Ok(k) = rx.recv() {
            let line = json!({
                "event": "key",
                "vk": k.vk,
                "down": k.down,
                "scan": k.scan,
                "extended": k.extended
            })
            .to_string();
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

        send_event(json!({ "event": "ready" }));

        // 父进程（插件后台）崩溃/被结束时，stdin 管道会关闭。这里必须主动退出，
        // 否则钩子进程会残留并继续吞掉整台机器的键盘，用户只能去任务管理器杀进程。
        thread::spawn(move || {
            let mut stdin = io::stdin();
            let mut buf = [0u8; 1];
            loop {
                match stdin.read(&mut buf) {
                    Ok(0) | Err(_) => std::process::exit(0),
                    Ok(_) => {}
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
