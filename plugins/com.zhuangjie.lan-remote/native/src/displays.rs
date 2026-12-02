//! 显示器枚举：帮被控端把“选择哪块屏”变成真实可用的数据。
//! 只返回物理监视器，坐标使用 Windows 虚拟桌面坐标系，允许副屏在负坐标。

use serde_json::{json, Value};
use windows::core::BOOL;
use windows::Win32::Foundation::{LPARAM, RECT, TRUE};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};

#[derive(Clone, Debug, PartialEq)]
pub struct DisplayInfo {
    pub id: String,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub primary: bool,
    pub scale: f64,
    /// HMONITOR 的原始值；WGC 捕获时使用。0 表示让 WGC 自己找主屏。
    pub monitor: isize,
}

impl DisplayInfo {
    pub fn json(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "x": self.x,
            "y": self.y,
            "w": self.w,
            "h": self.h,
            "scale": self.scale,
            "primary": self.primary
        })
    }
}

pub fn json_list(list: &[DisplayInfo]) -> Value {
    Value::Array(list.iter().map(DisplayInfo::json).collect())
}

unsafe extern "system" fn enum_monitor(
    monitor: HMONITOR,
    _hdc: HDC,
    _clip: *mut RECT,
    data: LPARAM,
) -> BOOL {
    let list = &mut *(data.0 as *mut Vec<DisplayInfo>);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(monitor, &mut info.monitorInfo as *mut MONITORINFO).as_bool() {
        let rect = info.monitorInfo.rcMonitor;
        let name = String::from_utf16_lossy(&info.szDevice)
            .trim_end_matches('\0')
            .trim_start_matches("\\\\.\\")
            .to_string();
        list.push(DisplayInfo {
            id: String::new(),
            name: if name.is_empty() {
                "显示器".to_string()
            } else {
                name
            },
            x: rect.left,
            y: rect.top,
            w: (rect.right - rect.left).max(1),
            h: (rect.bottom - rect.top).max(1),
            primary: info.monitorInfo.dwFlags & 1 != 0,
            scale: 1.0,
            monitor: monitor.0 as isize,
        });
    }
    TRUE
}

fn fallback() -> DisplayInfo {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    let (w, h) = unsafe {
        (
            GetSystemMetrics(SM_CXSCREEN).max(1),
            GetSystemMetrics(SM_CYSCREEN).max(1),
        )
    };
    DisplayInfo {
        id: "primary".to_string(),
        name: "主屏".to_string(),
        x: 0,
        y: 0,
        w,
        h,
        primary: true,
        scale: 1.0,
        monitor: 0,
    }
}

/// 枚举显示器，主屏排第一；id 在同一显示拓扑下保持稳定。
pub fn list() -> Vec<DisplayInfo> {
    let mut list: Vec<DisplayInfo> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(enum_monitor),
            LPARAM(&mut list as *mut Vec<DisplayInfo> as isize),
        );
    }
    if list.is_empty() {
        return vec![fallback()];
    }
    // 主屏优先，其次按桌面坐标从左上到右下排序，保证下拉框顺序稳定。
    list.sort_by_key(|d| (!d.primary, d.x, d.y, d.name.clone()));
    let mut has_primary = false;
    for (index, display) in list.iter_mut().enumerate() {
        if display.primary && !has_primary {
            display.id = "primary".to_string();
            has_primary = true;
        } else {
            display.id = format!("display-{}", index + 1);
        }
    }
    if !has_primary {
        if let Some(first) = list.first_mut() {
            first.primary = true;
            first.id = "primary".to_string();
        }
    }
    list
}

pub fn primary() -> DisplayInfo {
    let list = list();
    list.iter()
        .find(|d| d.primary)
        .cloned()
        .unwrap_or_else(|| list.first().cloned().unwrap_or_else(fallback))
}

pub fn by_id(id: &str) -> Option<DisplayInfo> {
    list().into_iter().find(|d| d.id == id)
}
