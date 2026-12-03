//! 局域网远控辅助进程（Windows）。
//!
//! 由插件后台 Node 通过 stdio 拉起，只做三件事：
//!   1. GDI 抓屏 + JPEG 编码（不监听任何网络端口）；
//!   2. SendInput 鼠标/键盘注入；
//!   3. DPAPI 保护/解保护插件自己的密钥。
//!
//! 协议：
//!   Node -> helper：stdin 一行一个 JSON 命令
//!     {"id":1,"cmd":"hello","params":{}}
//!   helper -> Node：stdout 二进制帧
//!     [u32 body_len][u8 type][body]
//!     type=1  JSON 响应/事件
//!     type=2  屏幕帧（见 capture::Frame::encode）
//!
//! 注意：stdout 只允许写上述二进制帧；日志一律走 stderr。

mod capture;
mod clipboard;
mod displays;
mod input;
mod vault;
#[cfg(windows)]
mod keyboard_hook;
#[cfg(windows)]
mod wgc;

use base64::Engine;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use capture::{CaptureSettings, Frame};

const HELPER_VERSION: &str = "1.0.0";

#[derive(Clone)]
pub struct Writer {
    tx: mpsc::Sender<Out>,
}

enum Out {
    Json(Value),
    Frame(Frame),
}

impl Writer {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel::<Out>();
        std::thread::spawn(move || writer_loop(rx));
        Self { tx }
    }

    pub fn json(&self, value: Value) {
        let _ = self.tx.send(Out::Json(value));
    }

    pub fn frame(&self, frame: Frame) {
        let _ = self.tx.send(Out::Frame(frame));
    }

    pub fn event(&self, name: &str, message: &str) {
        self.json(json!({ "event": name, "message": message }));
    }
}

fn writer_loop(rx: mpsc::Receiver<Out>) {
    let mut stdout = io::stdout().lock();
    while let Ok(msg) = rx.recv() {
        match msg {
            Out::Json(value) => {
                let body = value.to_string().into_bytes();
                if write_body(&mut stdout, 1, &body).is_err() {
                    break;
                }
            }
            Out::Frame(frame) => {
                let body = frame.encode();
                if write_body(&mut stdout, 2, &body).is_err() {
                    break;
                }
            }
        }
        let _ = stdout.flush();
    }
}

fn write_body(out: &mut impl Write, kind: u8, body: &[u8]) -> io::Result<()> {
    let total = (body.len() + 1) as u32;
    out.write_all(&total.to_le_bytes())?;
    out.write_all(&[kind])?;
    out.write_all(body)
}

fn ok(writer: &Writer, id: Value, result: Value) {
    writer.json(json!({ "id": id, "ok": true, "result": result }));
}

fn fail(writer: &Writer, id: Value, error: String) {
    writer.json(json!({ "id": id, "ok": false, "error": error }));
}

fn main() {
    // 独立键盘钩子模式由插件后台专门拉起；不要初始化抓屏/热键，避免多占资源。
    if std::env::args().any(|a| a == "--keyboard-hook") {
        #[cfg(windows)]
        std::process::exit(keyboard_hook::run());
        #[cfg(not(windows))]
        {
            eprintln!("[ms-remote-agent] 键盘钩子仅支持 Windows");
            std::process::exit(1);
        }
    }

    if let Err(e) = capture::init_process() {
        eprintln!("[ms-remote-agent] DPI 初始化失败: {e}");
    }

    let writer = Writer::new();
    start_stop_hotkey(writer.clone());
    let settings = Arc::new(Mutex::new(CaptureSettings::default()));
    let running = Arc::new(AtomicBool::new(false));

    {
        let w = writer.clone();
        let s = settings.clone();
        let r = running.clone();
        std::thread::spawn(move || capture::capture_loop(s, r, w));
    }

    let (screen_w, screen_h) = capture::screen_size();
    eprintln!("[ms-remote-agent] 启动，屏幕 {screen_w}x{screen_h}");

    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    while let Some(Ok(line)) = lines.next() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                writer.event("error", &format!("命令不是合法 JSON: {e}"));
                continue;
            }
        };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let cmd = msg
            .get("cmd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let params = msg.get("params").cloned().unwrap_or(json!({}));

        match cmd.as_str() {
            "hello" => {
                let list = displays::list();
                let primary = list.iter().find(|d| d.primary).cloned().unwrap_or_else(displays::primary);
                let w = primary.w;
                let h = primary.h;
                ok(
                    &writer,
                    id,
                    json!({
                        "version": HELPER_VERSION,
                        "screen": { "w": w, "h": h },
                        "display": primary.json(),
                        "displays": displays::json_list(&list)
                    }),
                );
            }
            "displays.list" => {
                let list = displays::list();
                let primary = list.iter().find(|d| d.primary).cloned().unwrap_or_else(displays::primary);
                ok(
                    &writer,
                    id,
                    json!({
                        "screen": { "w": primary.w, "h": primary.h },
                        "display": primary.json(),
                        "displays": displays::json_list(&list)
                    }),
                );
            }
            "capture.start" => {
                let max_w_raw = params
                    .get("maxW")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(1280);
                // 0 表示原画：不缩放，直接使用显示器原生分辨率。
                let max_w = if max_w_raw == 0 {
                    0
                } else {
                    max_w_raw.clamp(320, 3840) as u32
                };
                let quality = params
                    .get("quality")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(60)
                    .clamp(20, 95) as u8;
                let fps = params
                    .get("fps")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(60)
                    .clamp(2, 240) as u32;
                let cursor = params
                    .get("cursor")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let display = match params.get("display").and_then(|v| v.as_str()) {
                    Some(display_id) => match displays::by_id(display_id) {
                        Some(d) => d,
                        None => {
                            fail(&writer, id.clone(), format!("显示器不存在：{display_id}"));
                            continue;
                        }
                    },
                    None => displays::primary(),
                };
                if let Ok(mut s) = settings.lock() {
                    s.max_w = max_w;
                    s.quality = quality;
                    s.fps = fps;
                    s.cursor = cursor;
                    s.display = display.clone();
                }
                running.store(true, Ordering::SeqCst);
                let w = display.w;
                let h = display.h;
                ok(
                    &writer,
                    id,
                    json!({
                        "ok": true,
                        "screenW": w,
                        "screenH": h,
                        "maxW": max_w,
                        "quality": quality,
                        "fps": fps,
                        "cursor": cursor,
                        "display": display.json(),
                        "displays": displays::json_list(&displays::list())
                    }),
                );
            }
            "capture.keyframe" => {
                crate::capture::request_keyframe();
                ok(&writer, id, json!({ "ok": true }));
            }
            "capture.stop" => {
                running.store(false, Ordering::SeqCst);
                ok(&writer, id, json!({ "ok": true }));
            }
            "input.mouse" => {
                let display = settings
                    .lock()
                    .map(|s| s.display.clone())
                    .unwrap_or_else(|_| displays::primary());
                match input::mouse(&params, &display) {
                    Ok(()) => ok(&writer, id, json!({ "ok": true })),
                    Err(e) => fail(&writer, id, e),
                }
            }
            "input.key" => match input::key(&params) {
                Ok(()) => ok(&writer, id, json!({ "ok": true })),
                Err(e) => fail(&writer, id, e),
            },
            "cursor.get" => ok(&writer, id, capture::cursor_info()),
            "clipboard.seq" => ok(&writer, id, json!({ "seq": clipboard::seq() })),
            "clipboard.get" => {
                let limit = params
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                match clipboard::get_text(limit) {
                    Ok((text, truncated)) => ok(
                        &writer,
                        id,
                        json!({ "text": text, "truncated": truncated, "seq": clipboard::seq() }),
                    ),
                    Err(e) => fail(&writer, id, e),
                }
            }
            "clipboard.set" => {
                let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
                match clipboard::set_text(text) {
                    Ok(()) => ok(&writer, id, json!({ "ok": true, "seq": clipboard::seq() })),
                    Err(e) => fail(&writer, id, e),
                }
            }
            // 剪贴板里现在有文本还是图片：轮询先问这个，避免每次都搬大块位图。
            "clipboard.kind" => {
                let (has_text, has_image) = clipboard::kind();
                ok(
                    &writer,
                    id,
                    json!({ "seq": clipboard::seq(), "text": has_text, "image": has_image }),
                )
            }
            "clipboard.getImage" => match clipboard::get_image() {
                Ok((dib, w, h)) => ok(
                    &writer,
                    id,
                    json!({
                        "dib": base64::engine::general_purpose::STANDARD.encode(dib),
                        "w": w,
                        "h": h,
                        "seq": clipboard::seq(),
                    }),
                ),
                Err(e) => fail(&writer, id, e),
            },
            "clipboard.setImage" => {
                let data = params.get("dib").and_then(|v| v.as_str()).unwrap_or("");
                match base64::engine::general_purpose::STANDARD.decode(data) {
                    Ok(bytes) => match clipboard::set_image(&bytes) {
                        Ok(()) => ok(&writer, id, json!({ "ok": true, "seq": clipboard::seq() })),
                        Err(e) => fail(&writer, id, e),
                    },
                    Err(e) => fail(&writer, id, format!("base64 解码失败: {e}")),
                }
            }
            "vault.protect" => {
                let data = params.get("data").and_then(|v| v.as_str()).unwrap_or("");
                match base64::engine::general_purpose::STANDARD.decode(data) {
                    Ok(bytes) => match vault::protect(&bytes) {
                        Ok(enc) => ok(
                            &writer,
                            id,
                            json!({ "data": base64::engine::general_purpose::STANDARD.encode(enc) }),
                        ),
                        Err(e) => fail(&writer, id, e),
                    },
                    Err(e) => fail(&writer, id, format!("base64 解码失败: {e}")),
                }
            }
            "vault.unprotect" => {
                let data = params.get("data").and_then(|v| v.as_str()).unwrap_or("");
                match base64::engine::general_purpose::STANDARD.decode(data) {
                    Ok(bytes) => match vault::unprotect(&bytes) {
                        Ok(plain) => ok(
                            &writer,
                            id,
                            json!({ "data": base64::engine::general_purpose::STANDARD.encode(plain) }),
                        ),
                        Err(e) => fail(&writer, id, e),
                    },
                    Err(e) => fail(&writer, id, format!("base64 解码失败: {e}")),
                }
            }
            "shutdown" => {
                ok(&writer, id, json!({ "ok": true }));
                running.store(false, Ordering::SeqCst);
                break;
            }
            other => fail(&writer, id, format!("未知命令: {other}")),
        }
    }

    running.store(false, Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(30));
}

/// 被控端本地快捷键：即使远控画面全屏、插件窗口被盖住，也能立即结束远控。
#[cfg(windows)]
fn start_stop_hotkey(writer: Writer) {
    std::thread::spawn(move || unsafe {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_SHIFT,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetMessageW, MSG, WM_HOTKEY};

        const HOTKEY_ID: i32 = 0x4c52;
        let ok = RegisterHotKey(
            std::ptr::null_mut(),
            HOTKEY_ID,
            MOD_CONTROL | MOD_ALT | MOD_SHIFT,
            0x58,
        );
        if ok == 0 {
            eprintln!("[ms-remote-agent] 注册结束远控快捷键失败（可能已被其他程序占用）");
            return;
        }
        eprintln!("[ms-remote-agent] 结束远控快捷键已注册：Ctrl+Alt+Shift+X");
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            if msg.message == WM_HOTKEY && msg.wParam == HOTKEY_ID as usize {
                writer.event("stop_control", "被控端按下结束远控快捷键");
            }
        }
        UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
    });
}

#[cfg(not(windows))]
fn start_stop_hotkey(_writer: Writer) {}
