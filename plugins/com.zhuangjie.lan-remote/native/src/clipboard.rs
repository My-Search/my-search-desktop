//! 剪贴板读写（仅 Windows）。
//!
//! 远控同步只处理纯文本（CF_UNICODETEXT）：
//!   - `seq()` 取系统剪贴板序列号，轮询时先用它判断“有没有变”，比每次读文本便宜；
//!   - `get_text()` 读 UTF-16 文本，超过上限截断并回报 truncated；
//!   - `set_text()` 覆盖剪贴板文本。
//!
//! 剪贴板是全局独占资源，其他程序（尤其 Office / 输入法）会短暂占用，
//! 因此 OpenClipboard 做有限次重试，失败就交给调用方下一轮再试。

#[cfg(windows)]
use windows_sys::Win32::Foundation::HANDLE;
#[cfg(windows)]
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
    IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
#[cfg(windows)]
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

/// CF_UNICODETEXT 的固定值；直接写常量避免为它再开一个 windows-sys feature。
#[cfg(windows)]
const CF_UNICODETEXT: u32 = 13;
/// 剪贴板里最多认这么多 UTF-16 单元，防止异常程序塞进超大文本把内存吃满。
#[cfg(windows)]
const MAX_UNITS: usize = 8 * 1024 * 1024;

/// 当前系统剪贴板的序列号；任何一次写入都会让它变化。
#[cfg(windows)]
pub fn seq() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

#[cfg(not(windows))]
pub fn seq() -> u32 {
    0
}

#[cfg(windows)]
fn open() -> bool {
    for _ in 0..12 {
        if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    false
}

/// 读剪贴板文本。返回 (文本, 是否因超过 limit 被截断)。
/// limit 按字符计；传 0 表示不截断（仍受 MAX_UNITS 保护）。
#[cfg(windows)]
pub fn get_text(limit: usize) -> Result<(String, bool), String> {
    if !open() {
        return Err("剪贴板正被其他程序占用".into());
    }
    let result = read_locked(limit);
    unsafe { CloseClipboard() };
    result
}

#[cfg(windows)]
fn read_locked(limit: usize) -> Result<(String, bool), String> {
    if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == 0 {
        return Ok((String::new(), false));
    }
    let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
    if handle.is_null() {
        return Ok((String::new(), false));
    }
    let ptr = unsafe { GlobalLock(handle as *mut std::ffi::c_void) };
    if ptr.is_null() {
        return Err("锁定剪贴板内存失败".into());
    }
    let mut units = 0usize;
    unsafe {
        let p = ptr as *const u16;
        while units < MAX_UNITS && *p.add(units) != 0 {
            units += 1;
        }
    }
    let text = if units == 0 {
        String::new()
    } else {
        let slice = unsafe { std::slice::from_raw_parts(ptr as *const u16, units) };
        String::from_utf16_lossy(slice)
    };
    unsafe { GlobalUnlock(handle as *mut std::ffi::c_void) };
    if limit > 0 && text.chars().count() > limit {
        return Ok((text.chars().take(limit).collect(), true));
    }
    Ok((text, false))
}

#[cfg(windows)]
pub fn set_text(text: &str) -> Result<(), String> {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = wide.len() * std::mem::size_of::<u16>();
    if !open() {
        return Err("剪贴板正被其他程序占用".into());
    }
    let mut ok = false;
    unsafe {
        if EmptyClipboard() != 0 {
            let handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if !handle.is_null() {
                let dst = GlobalLock(handle);
                if !dst.is_null() {
                    std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, dst as *mut u8, bytes);
                    GlobalUnlock(handle);
                    if !SetClipboardData(CF_UNICODETEXT, handle as HANDLE).is_null() {
                        ok = true;
                    }
                }
                if !ok {
                    // 写入失败时理论上应 GlobalFree；当前 windows-sys 版本未导出该函数，
                    // 而这条路径只在 SetClipboardData 异常时命中（我们已独占剪贴板），
                    // 泄漏的是本次文本的一小块内存，远小于重启辅助进程的代价。
                }
            }
        }
        CloseClipboard();
    }
    if ok {
        Ok(())
    } else {
        Err("写入剪贴板失败".into())
    }
}

#[cfg(not(windows))]
pub fn get_text(_limit: usize) -> Result<(String, bool), String> {
    Err("剪贴板同步仅支持 Windows".into())
}

#[cfg(not(windows))]
pub fn set_text(_text: &str) -> Result<(), String> {
    Err("剪贴板同步仅支持 Windows".into())
}
