//! Windows 抓屏与 JPEG 编码。
//!
//! 首版只抓主屏（物理像素，进程已设为 Per-Monitor DPI Aware V2）。
//! 用 GDI BitBlt + Rust 面积平均缩放：兼容性最好，也避免每帧重建 14MB 位图。
//! DXGI Desktop Duplication / Windows Graphics Capture 放到二期。

use rayon::prelude::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::Writer;

pub const MAX_CAPTURE_EDGE: i32 = 8192;

#[derive(Clone)]
pub struct CaptureSettings {
    pub max_w: u32,
    pub quality: u8,
    pub fps: u32,
}

impl Default for CaptureSettings {
    fn default() -> Self {
        Self {
            max_w: 1600,
            quality: 80,
            fps: 30,
        }
    }
}

pub struct Frame {
    pub seq: u32,
    pub ts: u64,
    pub w: u32,
    pub h: u32,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub cursor_visible: bool,
    pub jpeg: Vec<u8>,
}

impl Frame {
    /// 帧头 33 字节：
    /// seq u32 | ts u64 | w u32 | h u32 | cx i32 | cy i32 | visible u8 | jpeg_len u32
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(33 + self.jpeg.len());
        out.extend_from_slice(&self.seq.to_le_bytes());
        out.extend_from_slice(&self.ts.to_le_bytes());
        out.extend_from_slice(&self.w.to_le_bytes());
        out.extend_from_slice(&self.h.to_le_bytes());
        out.extend_from_slice(&self.cursor_x.to_le_bytes());
        out.extend_from_slice(&self.cursor_y.to_le_bytes());
        out.push(if self.cursor_visible { 1 } else { 0 });
        out.extend_from_slice(&(self.jpeg.len() as u32).to_le_bytes());
        out.extend_from_slice(&self.jpeg);
        out
    }
}

pub struct EncodeJob {
    pub seq: u32,
    pub ts: u64,
    pub rgb: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub quality: u8,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub cursor_visible: bool,
}

fn encode_jpeg(rgb: &[u8], w: u32, h: u32, quality: u8) -> Result<Vec<u8>, String> {
    let mut jpeg = Vec::with_capacity((w as usize) * (h as usize) / 2);
    let encoder = jpeg_encoder::Encoder::new(&mut jpeg, quality);
    encoder
        .encode(rgb, w as u16, h as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| format!("JPEG 编码失败: {e}"))?;
    Ok(jpeg)
}

pub struct Grab {
    pub rgb: Vec<u8>,
    pub w: u32,
    pub h: u32,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub cursor_visible: bool,
}

pub trait Capturer {
    fn grab(&mut self, max_w: u32) -> Result<Option<Grab>, String>;
}

#[cfg(windows)]
pub fn init_process() -> Result<(), String> {
    use windows_sys::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    unsafe {
        // 失败通常意味着进程已设置过 DPI 感知，不影响抓屏，忽略返回值。
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn init_process() -> Result<(), String> {
    Err("当前平台未实现".into())
}

#[cfg(windows)]
pub fn screen_size() -> (i32, i32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
}

#[cfg(not(windows))]
pub fn screen_size() -> (i32, i32) {
    (0, 0)
}

#[cfg(windows)]
pub fn cursor_info() -> Value {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorInfo, CURSORINFO, CURSOR_SHOWING};
    let mut ci = CURSORINFO::default();
    ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
    let ok = unsafe { GetCursorInfo(&mut ci) };
    let visible = ok != 0 && (ci.flags & CURSOR_SHOWING) != 0;
    json!({
        "visible": visible,
        "x": if visible { ci.ptScreenPos.x } else { 0 },
        "y": if visible { ci.ptScreenPos.y } else { 0 }
    })
}

#[cfg(not(windows))]
pub fn cursor_info() -> Value {
    json!({ "visible": false, "x": 0, "y": 0 })
}

#[cfg(windows)]
pub fn capture_loop(
    settings: Arc<Mutex<CaptureSettings>>,
    running: Arc<AtomicBool>,
    writer: Writer,
) {
    let mut seq: u32 = 0;
    let mut last_error: Option<Instant> = None;
    let mut was_running = false;
    let mut ctx: Option<Box<dyn Capturer>> = None;

    // JPEG 编码独立线程：抓屏线程只负责取帧/缩放，编码与下一次取帧重叠。
    // 队列长度 1，编码跟不上时丢弃新帧而不是无限积压，保证低延迟。
    let (job_tx, job_rx) = mpsc::sync_channel::<EncodeJob>(1);
    let enc_writer = writer.clone();
    std::thread::spawn(move || {
        while let Ok(job) = job_rx.recv() {
            let t_enc = Instant::now();
            match encode_jpeg(&job.rgb, job.w, job.h, job.quality) {
                Ok(jpeg) => {
                    let enc_ms = t_enc.elapsed().as_millis();
                    if job.seq % 20 == 1 {
                        eprintln!(
                            "[ms-remote-agent] 编码帧 {} {}x{} {}KB enc={enc_ms}ms",
                            job.seq,
                            job.w,
                            job.h,
                            jpeg.len() / 1024
                        );
                    }
                    enc_writer.frame(Frame {
                        seq: job.seq,
                        ts: job.ts,
                        w: job.w,
                        h: job.h,
                        cursor_x: job.cursor_x,
                        cursor_y: job.cursor_y,
                        cursor_visible: job.cursor_visible,
                        jpeg,
                    });
                }
                Err(e) => enc_writer.event("encode_error", &e),
            }
        }
    });

    loop {
        if !running.load(Ordering::SeqCst) {
            was_running = false;
            std::thread::sleep(Duration::from_millis(60));
            continue;
        }
        if !was_running {
            was_running = true;
            eprintln!("[ms-remote-agent] 抓屏循环启动");
        }

        let (max_w, quality, fps) = {
            let s = match settings.lock() {
                Ok(s) => s,
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
            };
            (s.max_w, s.quality, s.fps)
        };

        let started = Instant::now();
        let result = match ctx.as_mut() {
            Some(c) => c.grab(max_w),
            None => match new_capturer() {
                Ok(mut c) => {
                    let r = c.grab(max_w);
                    ctx = Some(c);
                    r
                }
                Err(e) => Err(e),
            },
        };

        match result {
            Ok(Some(g)) => {
                seq = seq.wrapping_add(1);
                let ts = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let crate::capture::Grab {
                    rgb,
                    w,
                    h,
                    cursor_x,
                    cursor_y,
                    cursor_visible,
                } = g;
                let job = EncodeJob {
                    seq,
                    ts,
                    rgb,
                    w,
                    h,
                    quality,
                    cursor_x,
                    cursor_y,
                    cursor_visible,
                };
                match job_tx.try_send(job) {
                    Ok(()) => {}
                    Err(mpsc::TrySendError::Full(_)) => {
                        // 编码线程还在处理上一帧，丢掉这一帧，避免延迟越积越大。
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => break,
                }
                if seq % 40 == 1 {
                    eprintln!("[ms-remote-agent] 采集帧 {seq} {w}x{h}");
                }
            }
            Ok(None) => {
                // WGC 暂时没有新帧（画面未变化），短暂让出 CPU。
                std::thread::sleep(Duration::from_millis(2));
                continue;
            }
            Err(e) => {
                let should_log = last_error
                    .map(|t| t.elapsed() > Duration::from_secs(1))
                    .unwrap_or(true);
                if should_log {
                    last_error = Some(Instant::now());
                    eprintln!("[ms-remote-agent] 抓屏失败: {e}");
                    writer.event("capture_error", &e);
                }
                ctx = None;
            }
        }

        let target = Duration::from_millis(1000 / fps.max(1) as u64);
        let elapsed = started.elapsed();
        if elapsed < target {
            std::thread::sleep(target - elapsed);
        }
    }
}

#[cfg(windows)]
fn new_capturer() -> Result<Box<dyn Capturer>, String> {
    match crate::wgc::WgcCapture::new() {
        Ok(c) => {
            eprintln!("[ms-remote-agent] 使用 Windows Graphics Capture");
            Ok(Box::new(c))
        }
        Err(e) => {
            eprintln!("[ms-remote-agent] WGC 初始化失败，回退 GDI: {e}");
            let c = CaptureCtx::new()?;
            Ok(Box::new(c))
        }
    }
}

#[cfg(not(windows))]
pub fn capture_loop(
    _settings: Arc<Mutex<CaptureSettings>>,
    _running: Arc<AtomicBool>,
    _writer: Writer,
) {
    eprintln!("[ms-remote-agent] 当前平台未实现抓屏");
}

#[cfg(windows)]
struct CaptureCtx {
    screen_dc: windows_sys::Win32::Graphics::Gdi::HDC,
    mem_dc: windows_sys::Win32::Graphics::Gdi::HDC,
    bmp: windows_sys::Win32::Graphics::Gdi::HBITMAP,
    old: windows_sys::Win32::Graphics::Gdi::HGDIOBJ,
    sw: i32,
    sh: i32,
    buf: Vec<u8>,
}

#[cfg(windows)]
impl CaptureCtx {
    fn new() -> Result<Self, String> {
        use windows_sys::Win32::Graphics::Gdi::{
            CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, GetDC, SelectObject,
        };

        let (sw, sh) = screen_size();
        if sw <= 0 || sh <= 0 {
            return Err("屏幕尺寸无效".into());
        }
        if sw > MAX_CAPTURE_EDGE || sh > MAX_CAPTURE_EDGE {
            return Err(format!("主屏过大（{sw}x{sh}）"));
        }

        unsafe {
            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() {
                return Err("GetDC 失败".into());
            }
            let mem_dc = CreateCompatibleDC(screen_dc);
            if mem_dc.is_null() {
                windows_sys::Win32::Graphics::Gdi::ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleDC 失败".into());
            }
            let bmp = CreateCompatibleBitmap(screen_dc, sw, sh);
            if bmp.is_null() {
                DeleteDC(mem_dc);
                windows_sys::Win32::Graphics::Gdi::ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("CreateCompatibleBitmap 失败".into());
            }
            let old = SelectObject(mem_dc, bmp);
            Ok(Self {
                screen_dc,
                mem_dc,
                bmp,
                old,
                sw,
                sh,
                buf: vec![0u8; (sw as usize) * (sh as usize) * 4],
            })
        }
    }

    fn release(&mut self) {
        use windows_sys::Win32::Graphics::Gdi::{DeleteDC, DeleteObject, ReleaseDC, SelectObject};
        unsafe {
            if !self.mem_dc.is_null() && !self.old.is_null() {
                SelectObject(self.mem_dc, self.old);
                self.old = std::ptr::null_mut();
            }
            if !self.bmp.is_null() {
                DeleteObject(self.bmp);
                self.bmp = std::ptr::null_mut();
            }
            if !self.mem_dc.is_null() {
                DeleteDC(self.mem_dc);
                self.mem_dc = std::ptr::null_mut();
            }
            if !self.screen_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), self.screen_dc);
                self.screen_dc = std::ptr::null_mut();
            }
        }
    }

    fn ensure_size(&mut self) -> Result<(), String> {
        let (sw, sh) = screen_size();
        if sw == self.sw && sh == self.sh && !self.mem_dc.is_null() {
            return Ok(());
        }
        self.release();
        let fresh = Self::new()?;
        *self = fresh;
        Ok(())
    }

    fn grab_frame(&mut self, max_w: u32) -> Result<(Vec<u8>, u32, u32, i32, i32, bool), String> {
        use windows_sys::Win32::Graphics::Gdi::{
            GetDIBits, SetStretchBltMode, StretchBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            COLORONCOLOR, DIB_RGB_COLORS, SRCCOPY,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetCursorInfo, CURSORINFO, CURSOR_SHOWING,
        };

        self.ensure_size()?;

        let sw = self.sw;
        let sh = self.sh;
        let dw = if max_w > 0 {
            (max_w as i32).min(sw)
        } else {
            sw
        };
        let dh = (((sh as f64) * (dw as f64) / (sw as f64)).round() as i32)
            .max(1)
            .min(sh);

        unsafe {
            let t_blit = Instant::now();
            SetStretchBltMode(self.mem_dc, COLORONCOLOR);
            let blit_ok = StretchBlt(
                self.mem_dc,
                0,
                0,
                dw,
                dh,
                self.screen_dc,
                0,
                0,
                sw,
                sh,
                SRCCOPY,
            );
            let blit_ms = t_blit.elapsed().as_millis();
            if blit_ok == 0 {
                return Err("StretchBlt 失败".into());
            }

            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = dw;
            info.bmiHeader.biHeight = -dh;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB as u32;

            let t_dib = Instant::now();
            let lines = GetDIBits(
                self.mem_dc,
                self.bmp,
                0,
                dh as u32,
                self.buf.as_mut_ptr() as *mut _,
                &mut info,
                DIB_RGB_COLORS,
            );
            let dib_ms = t_dib.elapsed().as_millis();
            if lines == 0 {
                return Err("GetDIBits 失败".into());
            }

            let t_conv = Instant::now();
            let rgb = {
                let mut rgb = vec![0u8; (dw as usize) * (dh as usize) * 3];
                for (src, dst) in self
                    .buf
                    .chunks_exact(4)
                    .take((dw as usize) * (dh as usize))
                    .zip(rgb.chunks_exact_mut(3))
                {
                    dst[0] = src[2];
                    dst[1] = src[1];
                    dst[2] = src[0];
                }
                rgb
            };
            let conv_ms = t_conv.elapsed().as_millis();

            static FRAME_DEBUG: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let n = FRAME_DEBUG.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if n % 20 == 0 {
                eprintln!(
                    "[ms-remote-agent] 耗时 blit={blit_ms}ms dib={dib_ms}ms conv={conv_ms}ms size={dw}x{dh}"
                );
            }

            let mut ci = CURSORINFO::default();
            ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
            let cursor_ok = GetCursorInfo(&mut ci);
            let visible = cursor_ok != 0 && (ci.flags & CURSOR_SHOWING) != 0;
            let (cx, cy) = if visible {
                (ci.ptScreenPos.x, ci.ptScreenPos.y)
            } else {
                (0, 0)
            };

            Ok((rgb, dw as u32, dh as u32, cx, cy, visible))
        }
    }
}

#[cfg(windows)]
impl Drop for CaptureCtx {
    fn drop(&mut self) {
        self.release();
    }
}

#[cfg(windows)]
impl Capturer for CaptureCtx {
    fn grab(&mut self, max_w: u32) -> Result<Option<Grab>, String> {
        self.grab_frame(max_w).map(|(rgb, w, h, cx, cy, visible)| {
            Some(Grab {
                rgb,
                w,
                h,
                cursor_x: cx,
                cursor_y: cy,
                cursor_visible: visible,
            })
        })
    }
}

/// BGRA 面积平均缩放到 RGB。2560x1440 -> 1280x720 时每像素只采样 4 个点，
/// 比逐像素双线性快得多，同时避免直接丢点造成的文字锯齿。
pub(crate) fn downscale_bgra_to_rgb(
    src: &[u8],
    sw: usize,
    sh: usize,
    dw: usize,
    dh: usize,
) -> Vec<u8> {
    let mut dst = vec![0u8; dw * dh * 3];

    // 最常见的是 2560x1440 -> 1280x720（精确 2x），单独走无除法的 2x2 平均。
    if sw == dw * 2 && sh == dh * 2 {
        dst.par_chunks_mut(dw * 3)
            .enumerate()
            .for_each(|(dy, out_row)| {
                let row0 = (dy * 2) * sw * 4;
                let row1 = row0 + sw * 4;
                for dx in 0..dw {
                    let i0 = row0 + dx * 8;
                    let i1 = row1 + dx * 8;
                    let o = dx * 3;
                    let b =
                        (src[i0] as u32 + src[i0 + 4] as u32 + src[i1] as u32 + src[i1 + 4] as u32)
                            / 4;
                    let g = (src[i0 + 1] as u32
                        + src[i0 + 5] as u32
                        + src[i1 + 1] as u32
                        + src[i1 + 5] as u32)
                        / 4;
                    let r = (src[i0 + 2] as u32
                        + src[i0 + 6] as u32
                        + src[i1 + 2] as u32
                        + src[i1 + 6] as u32)
                        / 4;
                    out_row[o] = r as u8;
                    out_row[o + 1] = g as u8;
                    out_row[o + 2] = b as u8;
                }
            });
        return dst;
    }

    // 非整数倍缩放：先把每个目标像素对应的源区间算好，再按行并行采样。
    // 面积平均比双线性更能保住文字边缘，但单线程在 2560x1440 上要 40~60ms，
    // 这里把行拆到 rayon 线程池，8 核通常能压到 5~10ms。
    let x_ranges: Vec<(usize, usize)> = (0..dw)
        .map(|dx| {
            let x0 = dx * sw / dw;
            let x1 = ((dx + 1) * sw / dw).max(x0 + 1).min(sw);
            (x0, x1)
        })
        .collect();

    dst.par_chunks_mut(dw * 3)
        .enumerate()
        .for_each(|(dy, out_row)| {
            let y0 = dy * sh / dh;
            let y1 = ((dy + 1) * sh / dh).max(y0 + 1).min(sh);
            for dx in 0..dw {
                let (x0, x1) = x_ranges[dx];
                let mut r: u32 = 0;
                let mut g: u32 = 0;
                let mut b: u32 = 0;
                let mut n: u32 = 0;
                for y in y0..y1 {
                    let row = y * sw * 4;
                    for x in x0..x1 {
                        let i = row + x * 4;
                        b += src[i] as u32;
                        g += src[i + 1] as u32;
                        r += src[i + 2] as u32;
                        n += 1;
                    }
                }
                let o = dx * 3;
                out_row[o] = (r / n.max(1)) as u8;
                out_row[o + 1] = (g / n.max(1)) as u8;
                out_row[o + 2] = (b / n.max(1)) as u8;
            }
        });
    dst
}
