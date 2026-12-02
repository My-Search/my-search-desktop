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
    /// 本帧 JPEG 在完整画面中的左上角；非零表示只发送变化区域。
    pub x: u32,
    pub y: u32,
    pub jpeg: Vec<u8>,
}

impl Frame {
    /// 帧头 41 字节：
    /// seq u32 | ts u64 | w u32 | h u32 | cx i32 | cy i32 | visible u8 | x u32 | y u32 | jpeg_len u32
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(41 + self.jpeg.len());
        out.extend_from_slice(&self.seq.to_le_bytes());
        out.extend_from_slice(&self.ts.to_le_bytes());
        out.extend_from_slice(&self.w.to_le_bytes());
        out.extend_from_slice(&self.h.to_le_bytes());
        out.extend_from_slice(&self.cursor_x.to_le_bytes());
        out.extend_from_slice(&self.cursor_y.to_le_bytes());
        out.push(if self.cursor_visible { 1 } else { 0 });
        out.extend_from_slice(&self.x.to_le_bytes());
        out.extend_from_slice(&self.y.to_le_bytes());
        out.extend_from_slice(&(self.jpeg.len() as u32).to_le_bytes());
        out.extend_from_slice(&self.jpeg);
        out
    }
}

pub struct EncodeJob {
    pub seq: u32,
    pub ts: u64,
    pub rgb: Arc<Vec<u8>>,
    /// 完整画面尺寸。
    pub w: u32,
    pub h: u32,
    /// 本帧 JPEG 尺寸；变化区域帧小于完整画面。
    pub enc_w: u32,
    pub enc_h: u32,
    /// 本帧 JPEG 左上角；x/y 非零表示变化区域。
    pub x: u32,
    pub y: u32,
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
    // 只编码变化区域：桌面大部分时间只有光标/局部刷新，整帧 1600×900 JPEG
    // 会把 30fps 推到 40Mbps 以上；变化区域通常只有几十 KB。
    let mut prev: Option<Arc<Vec<u8>>> = None;
    let mut prev_w: u32 = 0;
    let mut prev_h: u32 = 0;
    let mut last_cursor_x: i32 = 0;
    let mut last_cursor_y: i32 = 0;
    let mut last_cursor_visible = false;
    // 定时补一张整帧，供 MJPEG 回环被拦截时的兼容通道重建完整画面。
    let mut last_full = Instant::now();
    let mut since_key: u32 = 999;

    // JPEG 编码独立线程：抓屏线程只负责取帧/缩放，编码与下一次取帧重叠。
    // 队列长度 1，编码跟不上时丢弃新帧而不是无限积压，保证低延迟。
    let (job_tx, job_rx) = mpsc::sync_channel::<EncodeJob>(1);
    let enc_writer = writer.clone();
    std::thread::spawn(move || {
        while let Ok(job) = job_rx.recv() {
            let t_enc = Instant::now();
            match encode_jpeg(&job.rgb, job.enc_w, job.enc_h, job.quality) {
                Ok(jpeg) => {
                    let enc_ms = t_enc.elapsed().as_millis();
                    if job.seq % 20 == 1 {
                        eprintln!(
                            "[ms-remote-agent] 编码帧 {} {}x{} @{},{} {}KB enc={enc_ms}ms",
                            job.seq,
                            job.enc_w,
                            job.enc_h,
                            job.x,
                            job.y,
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
                        x: job.x,
                        y: job.y,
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
                last_cursor_x = cursor_x;
                last_cursor_y = cursor_y;
                last_cursor_visible = cursor_visible;

                let current = Arc::new(rgb);
                let area = (w as usize) * (h as usize);
                let force_key = prev.is_none()
                    || prev_w != w
                    || prev_h != h
                    || since_key >= 30
                    || last_full.elapsed() >= Duration::from_secs(2);
                let rect = if force_key {
                    Some((0u32, 0u32, w, h))
                } else {
                    match changed_rect(prev.as_ref().unwrap(), &current, w as usize, h as usize) {
                        None => {
                            // 桌面完全静止时 WGC 可能长期没有新帧；仍需按
                            // 固定间隔补整帧，否则中途接入的查看器只能拿到
                            // 一张局部补丁，兼容通道也无法重建画面。
                            if last_full.elapsed() >= Duration::from_secs(2) {
                                Some((0u32, 0u32, w, h))
                            } else {
                                None
                            }
                        }
                        Some((x, y, cw, ch)) => {
                            // 稀疏的大范围变化（拖动窗口、滚动）仍值得整帧发送：
                            // 多个小区域拼成一张大 JPEG 往往比整帧还大。
                            if (cw as usize) * (ch as usize) > area * 3 / 4 {
                                Some((0u32, 0u32, w, h))
                            } else {
                                Some((x, y, cw, ch))
                            }
                        }
                    }
                };

                if let Some((x, y, cw, ch)) = rect {
                    let pixels = if x == 0 && y == 0 && cw == w && ch == h {
                        current.clone()
                    } else {
                        Arc::new(crop_rgb(&current, w as usize, x as usize, y as usize, cw as usize, ch as usize))
                    };
                    let job = EncodeJob {
                        seq,
                        ts,
                        rgb: pixels,
                        w,
                        h,
                        enc_w: cw,
                        enc_h: ch,
                        x,
                        y,
                        quality,
                        cursor_x,
                        cursor_y,
                        cursor_visible,
                    };
                    match job_tx.try_send(job) {
                        Ok(()) => {
                            prev = Some(current);
                            prev_w = w;
                            prev_h = h;
                            if x == 0 && y == 0 && cw == w && ch == h {
                                last_full = Instant::now();
                                since_key = 0;
                            } else {
                                since_key = since_key.saturating_add(1);
                            }
                        }
                        Err(mpsc::TrySendError::Full(_)) => {
                            // 编码线程还在处理上一帧，丢掉这一帧，避免延迟越积越大。
                            // prev 保持旧值，下一次会把这次漏掉的变化一起算进去。
                        }
                        Err(mpsc::TrySendError::Disconnected(_)) => break,
                    }
                } else {
                    // 画面没有变化：不编码、不发送，prev 与 current 相同。
                    prev = Some(current);
                    prev_w = w;
                    prev_h = h;
                    since_key = since_key.saturating_add(1);
                }

                if seq % 40 == 1 {
                    eprintln!("[ms-remote-agent] 采集帧 {seq} {w}x{h}");
                }
            }
            Ok(None) => {
                // WGC 暂时没有新帧（画面未变化）。每 2 秒用上一帧补一张整帧，
                // 保证新接入的查看器和兼容通道随时能拿到完整底图。
                if let Some(pixels) = prev.as_ref() {
                    if prev_w > 0
                        && prev_h > 0
                        && last_full.elapsed() >= Duration::from_secs(2)
                    {
                        seq = seq.wrapping_add(1);
                        let ts = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0);
                        let job = EncodeJob {
                            seq,
                            ts,
                            rgb: pixels.clone(),
                            w: prev_w,
                            h: prev_h,
                            enc_w: prev_w,
                            enc_h: prev_h,
                            x: 0,
                            y: 0,
                            quality,
                            cursor_x: last_cursor_x,
                            cursor_y: last_cursor_y,
                            cursor_visible: last_cursor_visible,
                        };
                        if job_tx.try_send(job).is_ok() {
                            last_full = Instant::now();
                            since_key = 0;
                        }
                    }
                }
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

/// 返回变化像素的包围盒。逐行并行扫描，1600×900 约 1~2ms。
fn changed_rect(prev: &[u8], cur: &[u8], w: usize, h: usize) -> Option<(u32, u32, u32, u32)> {
    let rows: Vec<Option<(usize, usize)>> = (0..h)
        .into_par_iter()
        .map(|y| {
            let base = y * w * 3;
            let mut min_x = w;
            let mut max_x = 0usize;
            let mut changed = false;
            for x in 0..w {
                let i = base + x * 3;
                if prev[i].abs_diff(cur[i]) > 1
                    || prev[i + 1].abs_diff(cur[i + 1]) > 1
                    || prev[i + 2].abs_diff(cur[i + 2]) > 1
                {
                    changed = true;
                    if x < min_x {
                        min_x = x;
                    }
                    max_x = x;
                }
            }
            if !changed {
                None
            } else {
                Some((min_x, max_x))
            }
        })
        .collect();

    let mut min_x = w;
    let mut max_x = 0usize;
    let mut min_y = h;
    let mut max_y = 0usize;
    for (y, row) in rows.iter().enumerate() {
        if let Some((x0, x1)) = row {
            if *x0 < min_x {
                min_x = *x0;
            }
            if *x1 > max_x {
                max_x = *x1;
            }
            if y < min_y {
                min_y = y;
            }
            max_y = y;
        }
    }
    if min_x == w {
        return None;
    }
    // JPEG 4:2:0 的 MCU 是 16×16；把变化区域对齐到 16 像素，避免拼回整帧时出现块边界。
    let x0 = (min_x / 16) * 16;
    let y0 = (min_y / 16) * 16;
    let x1 = (((max_x + 16) / 16) * 16).min(w);
    let y1 = (((max_y + 16) / 16) * 16).min(h);
    Some((
        x0 as u32,
        y0 as u32,
        (x1 - x0) as u32,
        (y1 - y0) as u32,
    ))
}

fn crop_rgb(src: &[u8], w: usize, x: usize, y: usize, cw: usize, ch: usize) -> Vec<u8> {
    let mut out = vec![0u8; cw * ch * 3];
    for row in 0..ch {
        let src_off = (y + row) * w * 3 + x * 3;
        let dst_off = row * cw * 3;
        unsafe {
            std::ptr::copy_nonoverlapping(
                src.as_ptr().add(src_off),
                out.as_mut_ptr().add(dst_off),
                cw * 3,
            );
        }
    }
    out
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
