//! Windows Graphics Capture (WGC) 抓屏后端。
//!
//! GDI BitBlt 在 2560x1440 下每帧约 100ms，无法满足远控帧率；
//! WGC 走 GPU 捕获 + staging texture 回读，通常能到 20~60fps。
//! 初始化失败时由 capture_loop 自动回退到 GDI。

use std::time::Instant;

use windows::core::{factory, GUID, HRESULT, Interface};
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{HMODULE, POINT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Dxgi::{IDXGIAdapter, IDXGIDevice};
use windows::Win32::Graphics::Gdi::{
    MonitorFromPoint, HMONITOR, MONITOR_DEFAULTTOPRIMARY,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11DeviceFromDXGIDevice;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

use crate::capture::{downscale_bgra_to_rgb, Capturer, Grab};

pub struct WgcCapture {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    pool: Direct3D11CaptureFramePool,
    _session: GraphicsCaptureSession,
    staging: Option<ID3D11Texture2D>,
    staging_w: u32,
    staging_h: u32,
    buf: Vec<u8>,
}

impl WgcCapture {
    pub fn new() -> Result<Self, String> {
        unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);

            let monitor: HMONITOR = MonitorFromPoint(
                POINT { x: 0, y: 0 },
                MONITOR_DEFAULTTOPRIMARY,
            );
            if monitor.is_invalid() {
                return Err("取主显示器句柄失败".into());
            }

            let interop: IGraphicsCaptureItemInterop =
                factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                    .map_err(|e| format!("取 WGC 工厂失败: {e}"))?;
            let item: GraphicsCaptureItem = interop
                .CreateForMonitor(monitor)
                .map_err(|e| format!("WGC 创建显示器捕获项失败: {e}"))?;
            let size = item.Size().map_err(|e| format!("WGC 取尺寸失败: {e}"))?;

            let mut d3d_device: Option<ID3D11Device> = None;
            let mut d3d_context: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                None::<&IDXGIAdapter>,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut d3d_device),
                None,
                Some(&mut d3d_context),
            )
            .map_err(|e| format!("D3D11CreateDevice 失败: {e}"))?;

            let d3d_device = d3d_device.ok_or("D3D11 设备为空")?;
            let d3d_context = d3d_context.ok_or("D3D11 上下文为空")?;
            let dxgi_device: IDXGIDevice = d3d_device
                .cast()
                .map_err(|e| format!("D3D11 设备转 IDXGIDevice 失败: {e}"))?;
            let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device)
                .map_err(|e| format!("创建 WinRT D3D 设备失败: {e}"))?;
            let winrt_device: IDirect3DDevice = inspectable
                .cast()
                .map_err(|e| format!("WinRT D3D 设备类型转换失败: {e}"))?;

            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &winrt_device,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                2,
                size,
            )
            .map_err(|e| format!("创建 WGC 帧池失败: {e}"))?;
            let session = pool
                .CreateCaptureSession(&item)
                .map_err(|e| format!("创建 WGC 会话失败: {e}"))?;
            // 让 WGC 直接把系统光标绘进画面，查看器看到的指针位置就是对方真实位置。
            let _ = session.SetIsCursorCaptureEnabled(true);
            let _ = session.SetIsBorderRequired(false);
            session
                .StartCapture()
                .map_err(|e| format!("启动 WGC 捕获失败: {e}"))?;

            Ok(Self {
                device: d3d_device,
                context: d3d_context,
                pool,
                _session: session,
                staging: None,
                staging_w: 0,
                staging_h: 0,
                buf: Vec::new(),
            })
        }
    }

    fn ensure_staging(&mut self, desc: &D3D11_TEXTURE2D_DESC) -> Result<(), String> {
        if self.staging.is_some()
            && self.staging_w == desc.Width
            && self.staging_h == desc.Height
        {
            return Ok(());
        }

        let mut sd = D3D11_TEXTURE2D_DESC::default();
        sd.Width = desc.Width;
        sd.Height = desc.Height;
        sd.MipLevels = 1;
        sd.ArraySize = 1;
        sd.Format = desc.Format;
        sd.SampleDesc.Count = 1;
        sd.SampleDesc.Quality = 0;
        sd.Usage = D3D11_USAGE_STAGING;
        sd.BindFlags = 0;
        sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        sd.MiscFlags = 0;

        let mut texture: Option<ID3D11Texture2D> = None;
        unsafe {
            self.device
                .CreateTexture2D(&sd, None, Some(&mut texture))
                .map_err(|e| format!("创建 staging 纹理失败: {e}"))?;
        }
        self.staging = Some(texture.ok_or("staging 纹理为空")?);
        self.staging_w = desc.Width;
        self.staging_h = desc.Height;
        Ok(())
    }
}

impl Capturer for WgcCapture {
    fn grab(&mut self, max_w: u32, quality: u8) -> Result<Option<Grab>, String> {
        let frame = match self.pool.TryGetNextFrame() {
            Ok(frame) => frame,
            // 没有新帧时 WGC 会返回空；不是致命错误。
            Err(_) => return Ok(None),
        };

        let result = (|| -> Result<Option<Grab>, String> {
            let surface = frame.Surface().map_err(|e| format!("取帧表面失败: {e}"))?;
            let texture = dxgi_texture_from_surface(&surface)?;

            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { texture.GetDesc(&mut desc) };
            if desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM {
                return Err(format!("WGC 帧格式不是 BGRA: {:?}", desc.Format));
            }

            self.ensure_staging(&desc)?;
            let staging = self.staging.as_ref().ok_or("staging 纹理未就绪")?;
            let staging_res: ID3D11Resource = staging
                .cast()
                .map_err(|e| format!("staging 转 ID3D11Resource 失败: {e}"))?;
            let texture_res: ID3D11Resource = texture
                .cast()
                .map_err(|e| format!("帧纹理转 ID3D11Resource 失败: {e}"))?;

            unsafe {
                self.context.CopyResource(&staging_res, &texture_res);
            }

            let w = desc.Width as usize;
            let h = desc.Height as usize;
            let t_map = Instant::now();
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe {
                self.context
                    .Map(&staging_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(|e| format!("Map staging 纹理失败: {e}"))?;
            }
            let map_ms = t_map.elapsed().as_millis();

            let t_copy = Instant::now();
            let copy_result = (|| -> Result<(), String> {
                if mapped.pData.is_null() {
                    return Err("Map 返回空指针".into());
                }
                if (mapped.RowPitch as usize) < w * 4 {
                    return Err("staging 行跨度异常".into());
                }
                self.buf.resize(w * h * 4, 0);
                for y in 0..h {
                    unsafe {
                        std::ptr::copy_nonoverlapping(
                            (mapped.pData as *const u8).add(y * mapped.RowPitch as usize),
                            self.buf.as_mut_ptr().add(y * w * 4),
                            w * 4,
                        );
                    }
                }
                Ok(())
            })();
            let copy_ms = t_copy.elapsed().as_millis();

            unsafe {
                self.context.Unmap(&staging_res, 0);
            }
            copy_result?;

            let dw = if max_w > 0 { (max_w as usize).min(w) } else { w };
            let dh = ((h as f64) * (dw as f64) / (w as f64))
                .round()
                .max(1.0)
                .min(h as f64) as usize;

            let t_down = Instant::now();
            let rgb = if dw == w && dh == h {
                let mut rgb = vec![0u8; w * h * 3];
                for (src, dst) in self.buf.chunks_exact(4).zip(rgb.chunks_exact_mut(3)) {
                    dst[0] = src[2];
                    dst[1] = src[1];
                    dst[2] = src[0];
                }
                rgb
            } else {
                downscale_bgra_to_rgb(&self.buf, w, h, dw, dh)
            };
            let down_ms = t_down.elapsed().as_millis();

            let t_enc = Instant::now();
            let mut jpeg = Vec::with_capacity(dw * dh / 2);
            let encoder = jpeg_encoder::Encoder::new(&mut jpeg, quality);
            encoder
                .encode(&rgb, dw as u16, dh as u16, jpeg_encoder::ColorType::Rgb)
                .map_err(|e| format!("JPEG 编码失败: {e}"))?;
            let enc_ms = t_enc.elapsed().as_millis();

            let (cx, cy, visible) = cursor_pos();

            static FRAME_DEBUG: std::sync::atomic::AtomicU32 =
                std::sync::atomic::AtomicU32::new(0);
            let n = FRAME_DEBUG.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if n % 2 == 0 {
                eprintln!(
                    "[ms-remote-agent] WGC 帧 {dw}x{dh} {}KB map={map_ms}ms copy={copy_ms}ms down={down_ms}ms enc={enc_ms}ms",
                    jpeg.len() / 1024
                );
            }

            Ok(Some(Grab {
                jpeg,
                w: dw as u32,
                h: dh as u32,
                cursor_x: cx,
                cursor_y: cy,
                cursor_visible: visible,
            }))
        })();

        let _ = frame.Close();
        result
    }
}

fn cursor_pos() -> (i32, i32, bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CURSORINFO, CURSOR_SHOWING, GetCursorInfo,
    };
    let mut ci = CURSORINFO::default();
    ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
    let ok = unsafe { GetCursorInfo(&mut ci) };
    let visible = ok != 0 && (ci.flags & CURSOR_SHOWING) != 0;
    if visible {
        (ci.ptScreenPos.x, ci.ptScreenPos.y, true)
    } else {
        (0, 0, false)
    }
}

/// `IDirect3DDxgiInterfaceAccess` 的 IID。windows crate 没有投影这个 Win32
/// 互操作接口，只能手写 QI + vtable 调用。
const DXGI_ACCESS_IID: GUID = GUID::from_u128(0xA9B3D012_3DF2_4EE3_B8D1_8695F457D3C1);

fn dxgi_texture_from_surface(
    surface: &windows::Graphics::DirectX::Direct3D11::IDirect3DSurface,
) -> Result<ID3D11Texture2D, String> {
    unsafe {
        let raw = surface.as_raw();
        if raw.is_null() {
            return Err("帧表面为空".into());
        }

        let vtbl = *(raw as *mut *mut usize);
        let query_interface: unsafe extern "system" fn(
            *mut core::ffi::c_void,
            *const GUID,
            *mut *mut core::ffi::c_void,
        ) -> HRESULT = std::mem::transmute(*vtbl);

        let mut access: *mut core::ffi::c_void = std::ptr::null_mut();
        query_interface(raw, &DXGI_ACCESS_IID, &mut access)
            .ok()
            .map_err(|e| format!("查询 DxgiInterfaceAccess 失败: {e}"))?;
        if access.is_null() {
            return Err("DxgiInterfaceAccess 为空".into());
        }

        let access_vtbl = *(access as *mut *mut usize);
        let get_interface: unsafe extern "system" fn(
            *mut core::ffi::c_void,
            *const GUID,
            *mut *mut core::ffi::c_void,
        ) -> HRESULT = std::mem::transmute(*access_vtbl.add(3));
        let release: unsafe extern "system" fn(*mut core::ffi::c_void) -> u32 =
            std::mem::transmute(*access_vtbl.add(2));

        let mut texture_raw: *mut core::ffi::c_void = std::ptr::null_mut();
        let hr = get_interface(access, &ID3D11Texture2D::IID, &mut texture_raw);
        release(access);

        hr.ok()
            .map_err(|e| format!("GetInterface(ID3D11Texture2D) 失败: {e}"))?;
        if texture_raw.is_null() {
            return Err("GetInterface 返回空纹理".into());
        }
        Ok(ID3D11Texture2D::from_raw(texture_raw))
    }
}