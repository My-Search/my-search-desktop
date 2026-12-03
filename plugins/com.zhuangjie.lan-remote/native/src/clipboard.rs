//! 剪贴板读写（仅 Windows）。
//!
//! 远控同步处理纯文本（CF_UNICODETEXT）与位图（CF_DIB）：
//!   - `seq()` 取系统剪贴板序列号，轮询时先用它判断“有没有变”，比每次读内容便宜；
//!   - `kind()` 只回答“现在是文本还是图片”，轮询用它决定要不要读大块数据；
//!   - `get_text()` 读 UTF-16 文本，超过上限截断并回报 truncated；
//!   - `get_image()` 读 CF_DIB 原始字节（不转码，交给 Node 侧压缩后传输）；
//!   - `set_text()` / `set_image()` 覆盖剪贴板。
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
use windows_sys::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};

/// CF_UNICODETEXT 的固定值；直接写常量避免为它再开一个 windows-sys feature。
#[cfg(windows)]
const CF_UNICODETEXT: u32 = 13;
/// CF_DIB：BITMAPINFO 头 + 调色板 + 像素，Windows 应用最通用的位图剪贴板格式。
#[cfg(windows)]
const CF_DIB: u32 = 8;
/// 单张图片原始字节上限（约 8K×8K×4B），防止异常程序塞进超大 DIB。
#[cfg(windows)]
const MAX_IMAGE_BYTES: usize = 256 * 1024 * 1024;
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

/// 剪贴板里现在有哪些可同步的内容（不比内容本身，轮询时先问它）。
#[cfg(windows)]
pub fn kind() -> (bool, bool) {
    let text = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } != 0;
    let image = unsafe { IsClipboardFormatAvailable(CF_DIB) } != 0;
    (text, image)
}

#[cfg(not(windows))]
pub fn kind() -> (bool, bool) {
    (false, false)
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

/// 读剪贴板位图（CF_DIB 原始字节，含 BITMAPINFOHEADER）。
/// 不做任何转码：像素数据由 Node 侧 zlib 压缩后再走通道，避免在 Rust 里背 PNG 编解码。
#[cfg(windows)]
pub fn get_image() -> Result<(Vec<u8>, i32, i32), String> {
    if !open() {
        return Err("剪贴板正被其他程序占用".into());
    }
    let result = read_image_locked();
    unsafe { CloseClipboard() };
    result
}

#[cfg(windows)]
fn read_image_locked() -> Result<(Vec<u8>, i32, i32), String> {
    if unsafe { IsClipboardFormatAvailable(CF_DIB) } == 0 {
        return Err("剪贴板里没有位图".into());
    }
    let handle = unsafe { GetClipboardData(CF_DIB) };
    if handle.is_null() {
        return Err("读取剪贴板位图失败".into());
    }
    let size = unsafe { GlobalSize(handle as *mut std::ffi::c_void) };
    if size == 0 {
        return Err("剪贴板位图大小异常".into());
    }
    if size > MAX_IMAGE_BYTES {
        return Err(format!("图片过大（{} MB）", size / 1024 / 1024));
    }
    let ptr = unsafe { GlobalLock(handle as *mut std::ffi::c_void) };
    if ptr.is_null() {
        return Err("锁定剪贴板内存失败".into());
    }
    let mut buf = vec![0u8; size];
    unsafe {
        std::ptr::copy_nonoverlapping(ptr as *const u8, buf.as_mut_ptr(), size);
        GlobalUnlock(handle as *mut std::ffi::c_void);
    }
    // 只做最低限度的合法性校验，避免把垃圾数据丢给对端。
    if buf.len() < 40 {
        return Err("位图头不完整".into());
    }
    let header = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    if header < 40 || header > buf.len() {
        return Err("位图头不合法".into());
    }
    let w = i32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
    let h = i32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]);
    if w <= 0 || h == 0 || w > 20000 || h.abs() > 20000 {
        return Err("位图尺寸不合法".into());
    }
    Ok((buf, w, h))
}

/// 把 CF_DIB 原始字节写进剪贴板。调用方保证数据来自 get_image 或对端同样的格式。
#[cfg(windows)]
pub fn set_image(dib: &[u8]) -> Result<(), String> {
    if dib.len() < 40 || dib.len() > MAX_IMAGE_BYTES {
        return Err("位图数据不合法".into());
    }
    if !open() {
        return Err("剪贴板正被其他程序占用".into());
    }
    let mut ok = false;
    unsafe {
        if EmptyClipboard() != 0 {
            let handle = GlobalAlloc(GMEM_MOVEABLE, dib.len());
            if !handle.is_null() {
                let dst = GlobalLock(handle);
                if !dst.is_null() {
                    std::ptr::copy_nonoverlapping(dib.as_ptr(), dst as *mut u8, dib.len());
                    GlobalUnlock(handle);
                    if !SetClipboardData(CF_DIB, handle as HANDLE).is_null() {
                        ok = true;
                    }
                }
            }
        }
        CloseClipboard();
    }
    if ok {
        Ok(())
    } else {
        Err("写入剪贴板位图失败".into())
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

#[cfg(not(windows))]
pub fn get_image() -> Result<(Vec<u8>, i32, i32), String> {
    Err("剪贴板同步仅支持 Windows".into())
}

#[cfg(not(windows))]
pub fn set_image(_dib: &[u8]) -> Result<(), String> {
    Err("剪贴板同步仅支持 Windows".into())
}
