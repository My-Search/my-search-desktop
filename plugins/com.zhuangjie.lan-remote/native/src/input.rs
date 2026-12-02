//! SendInput 键鼠注入。
//!
//! 多显示器绝对坐标注入：按当前选中显示器的矩形映射到 Windows 虚拟桌面，
//! 副屏负坐标也能正确处理。
//! 注入的是“当前前台窗口”，不强制抢焦点——这是远控固有语义。

use serde_json::Value;
use crate::displays::DisplayInfo;

#[cfg(windows)]
pub fn mouse(params: &Value, display: &DisplayInfo) -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
        MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    };

    let action = params
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("move");
    let button = params
        .get("button")
        .and_then(|v| v.as_str())
        .unwrap_or("left");
    let nx = params.get("nx").and_then(|v| v.as_f64());
    let ny = params.get("ny").and_then(|v| v.as_f64());

    if matches!(action, "move" | "down" | "up") {
        if let (Some(nx), Some(ny)) = (nx, ny) {
            let (vx, vy, vw, vh) = virtual_screen();
            let screen_x = display.x as f64 + nx.clamp(0.0, 1.0) * (display.w.max(1) - 1) as f64;
            let screen_y = display.y as f64 + ny.clamp(0.0, 1.0) * (display.h.max(1) - 1) as f64;
            let dx = (((screen_x - vx as f64) / vw.max(1) as f64) * 65535.0).round() as i32;
            let dy = (((screen_y - vy as f64) / vh.max(1) as f64) * 65535.0).round() as i32;
            send_mouse(
                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                dx,
                dy,
                0,
            )?;
        }
        // move 只移动光标，不涉及按键；不能继续走下面的按键映射。
        if action == "move" {
            return Ok(());
        }
    }

    let flags = match (action, button) {
        ("down", "left") => Some(MOUSEEVENTF_LEFTDOWN),
        ("up", "left") => Some(MOUSEEVENTF_LEFTUP),
        ("down", "right") => Some(MOUSEEVENTF_RIGHTDOWN),
        ("up", "right") => Some(MOUSEEVENTF_RIGHTUP),
        ("down", "middle") => Some(MOUSEEVENTF_MIDDLEDOWN),
        ("up", "middle") => Some(MOUSEEVENTF_MIDDLEUP),
        ("wheel", _) => Some(MOUSEEVENTF_WHEEL),
        _ => None,
    };
    let Some(flags) = flags else {
        return Err(format!("不支持的鼠标动作: {action}/{button}"));
    };
    let data = if action == "wheel" {
        let delta = params.get("delta").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        (delta.saturating_mul(120)) as u32
    } else {
        0
    };
    send_mouse(flags, 0, 0, data)
}

#[cfg(windows)]
fn virtual_screen() -> (i32, i32, i32, i32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

#[cfg(windows)]
fn send_mouse(flags: u32, dx: i32, dy: i32, data: u32) -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEINPUT,
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let sent = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
    if sent == 0 {
        return Err("SendInput 鼠标事件失败（可能被 UIPI 拦截）".into());
    }
    Ok(())
}

#[cfg(windows)]
pub fn key(params: &Value) -> Result<(), String> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP,
    };

    let vk = params
        .get("vk")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "缺少 vk".to_string())? as u16;
    if vk == 0 {
        return Err("vk 为 0".into());
    }
    let down = params.get("down").and_then(|v| v.as_bool()).unwrap_or(true);
    let extended = params
        .get("extended")
        .and_then(|v| v.as_bool())
        .unwrap_or_else(|| is_extended(vk));

    // 用虚拟键（wVk）注入，而不是只发扫描码。
    //
    // 1.0.7 及以前用 KEYEVENTF_SCANCODE + wVk=0 + MapVirtualKeyW(vk, VK_TO_VSC)，
    // 在 WebView2 / WinForms 等接收端会出现「鼠标能动、键盘没反应」；改成
    // wVk=vk、wScan=0 后，普通字母/数字/回车/退格/方向键都能按虚拟键正常送达，
    // 也能交给对方输入法处理，不再依赖对方键盘布局的物理扫描码。
    let mut flags = 0;
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if !down {
        flags |= KEYEVENTF_KEYUP;
    }

    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let sent = unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) };
    if sent == 0 {
        return Err("SendInput 键盘事件失败（可能被 UIPI 拦截）".into());
    }
    Ok(())
}

#[cfg(windows)]
fn is_extended(vk: u16) -> bool {
    matches!(
        vk,
        0x21 | 0x22
            | 0x23
            | 0x24
            | 0x25
            | 0x26
            | 0x27
            | 0x28
            | 0x2D
            | 0x2E
            | 0x5D
            | 0x6F
            | 0x90
            | 0xA3
            | 0xA5
    )
}

#[cfg(not(windows))]
pub fn mouse(_params: &Value, _display: &DisplayInfo) -> Result<(), String> {
    Err("当前平台未实现输入注入".into())
}

#[cfg(not(windows))]
pub fn key(_params: &Value) -> Result<(), String> {
    Err("当前平台未实现输入注入".into())
}
