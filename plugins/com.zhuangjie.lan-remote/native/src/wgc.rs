//! Windows Graphics Capture (WGC) 抓屏后端。
//!
//! WGC 走 GPU 捕获后，优先用 D3D11 VideoProcessor 在 GPU 上缩放到目标分辨率，
//! 再回读 1600×900 的 staging 纹理。旧实现回读整张 2560×1440 纹理（约 14.7MB），
//! 每帧 Map + CPU 缩放会吃掉 20~30ms，导致浏览器实际只有 20 帧左右。
//! VideoProcessor 不可用时自动回退到原来的 CPU 缩放路径。

use std::mem::ManuallyDrop;
use std::time::Instant;

use windows::core::{factory, Interface, BOOL, GUID, HRESULT};
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{HMODULE, POINT};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
    ID3D11VideoContext, ID3D11VideoDevice, ID3D11VideoProcessor, ID3D11VideoProcessorEnumerator,
    ID3D11VideoProcessorInputView, ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
    D3D11_USAGE_STAGING, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, D3D11_VIDEO_PROCESSOR_COLOR_SPACE,
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_STREAM,
    D3D11_VIDEO_USAGE_PLAYBACK_NORMAL, D3D11_VPIV_DIMENSION_TEXTURE2D,
    D3D11_VPOV_DIMENSION_TEXTURE2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_RATIONAL};
use windows::Win32::Graphics::Dxgi::{IDXGIAdapter, IDXGIDevice};
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, HMONITOR, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11DeviceFromDXGIDevice;
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

use crate::capture::{downscale_bgra_to_rgb, Capturer, Grab};

struct ScaleCtx {
    video_device: ID3D11VideoDevice,
    video_context: ID3D11VideoContext,
    enumerator: ID3D11VideoProcessorEnumerator,
    processor: ID3D11VideoProcessor,
    output: ID3D11Texture2D,
    output_view: ID3D11VideoProcessorOutputView,
    staging: ID3D11Texture2D,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
}

impl ScaleCtx {
    fn new(
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
    ) -> Result<Self, String> {
        let video_device: ID3D11VideoDevice = device
            .cast()
            .map_err(|e| format!("D3D11 设备不支持 VideoProcessor: {e}"))?;
        let video_context: ID3D11VideoContext = context
            .cast()
            .map_err(|e| format!("D3D11 上下文不支持 VideoProcessor: {e}"))?;

        let content = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: DXGI_RATIONAL {
                Numerator: 30,
                Denominator: 1,
            },
            InputWidth: src_w,
            InputHeight: src_h,
            OutputFrameRate: DXGI_RATIONAL {
                Numerator: 30,
                Denominator: 1,
            },
            OutputWidth: dst_w,
            OutputHeight: dst_h,
            Usage: D3D11_VIDEO_USAGE_PLAYBACK_NORMAL,
        };
        let enumerator = unsafe {
            video_device
                .CreateVideoProcessorEnumerator(&content)
                .map_err(|e| format!("创建 VideoProcessor 枚举器失败: {e}"))?
        };
        let processor = unsafe {
            video_device
                .CreateVideoProcessor(&enumerator, 0)
                .map_err(|e| format!("创建 VideoProcessor 失败: {e}"))?
        };

        unsafe {
            video_context.VideoProcessorSetStreamFrameFormat(
                &processor,
                0,
                D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            );
            // BGRA 输入/输出都按全范围 RGB 处理，避免 VideoProcessor 默认做 BT.601 限幅。
            let cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE::default();
            video_context.VideoProcessorSetStreamColorSpace(&processor, 0, &cs);
            video_context.VideoProcessorSetOutputColorSpace(&processor, &cs);
        }

        let mut out_desc = D3D11_TEXTURE2D_DESC::default();
        out_desc.Width = dst_w;
        out_desc.Height = dst_h;
        out_desc.MipLevels = 1;
        out_desc.ArraySize = 1;
        out_desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        out_desc.SampleDesc.Count = 1;
        out_desc.SampleDesc.Quality = 0;
        out_desc.Usage = D3D11_USAGE_DEFAULT;
        out_desc.BindFlags = D3D11_BIND_RENDER_TARGET.0 as u32;
        out_desc.CPUAccessFlags = 0;
        out_desc.MiscFlags = 0;

        let mut output: Option<ID3D11Texture2D> = None;
        unsafe {
            device
                .CreateTexture2D(&out_desc, None, Some(&mut output))
                .map_err(|e| format!("创建缩放输出纹理失败: {e}"))?;
        }
        let output = output.ok_or("缩放输出纹理为空")?;
        let output_res: ID3D11Resource = output
            .cast()
            .map_err(|e| format!("缩放输出纹理转资源失败: {e}"))?;

        let mut ov_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC::default();
        ov_desc.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D;
        ov_desc.Anonymous.Texture2D.MipSlice = 0;
        let mut output_view: Option<ID3D11VideoProcessorOutputView> = None;
        unsafe {
            video_device
                .CreateVideoProcessorOutputView(
                    &output_res,
                    &enumerator,
                    &ov_desc,
                    Some(&mut output_view as *mut _),
                )
                .map_err(|e| format!("创建 VideoProcessor 输出视图失败: {e}"))?;
        }
        let output_view = output_view.ok_or("VideoProcessor 输出视图为空")?;

        let mut st_desc = D3D11_TEXTURE2D_DESC::default();
        st_desc.Width = dst_w;
        st_desc.Height = dst_h;
        st_desc.MipLevels = 1;
        st_desc.ArraySize = 1;
        st_desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        st_desc.SampleDesc.Count = 1;
        st_desc.SampleDesc.Quality = 0;
        st_desc.Usage = D3D11_USAGE_STAGING;
        st_desc.BindFlags = 0;
        st_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        st_desc.MiscFlags = 0;

        let mut staging: Option<ID3D11Texture2D> = None;
        unsafe {
            device
                .CreateTexture2D(&st_desc, None, Some(&mut staging))
                .map_err(|e| format!("创建缩放 staging 纹理失败: {e}"))?;
        }
        let staging = staging.ok_or("缩放 staging 纹理为空")?;

        Ok(Self {
            video_device,
            video_context,
            enumerator,
            processor,
            output,
            output_view,
            staging,
            src_w,
            src_h,
            dst_w,
            dst_h,
        })
    }

    fn blit_into(
        &self,
        context: &ID3D11DeviceContext,
        texture: &ID3D11Texture2D,
        out: &mut Vec<u8>,
    ) -> Result<(), String> {
        let input_res: ID3D11Resource = texture
            .cast()
            .map_err(|e| format!("帧纹理转资源失败: {e}"))?;
        let mut iv_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC::default();
        iv_desc.FourCC = 0;
        iv_desc.ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D;
        iv_desc.Anonymous.Texture2D.MipSlice = 0;
        iv_desc.Anonymous.Texture2D.ArraySlice = 0;
        let mut input_view: Option<ID3D11VideoProcessorInputView> = None;
        unsafe {
            self.video_device
                .CreateVideoProcessorInputView(
                    &input_res,
                    &self.enumerator,
                    &iv_desc,
                    Some(&mut input_view as *mut _),
                )
                .map_err(|e| format!("创建 VideoProcessor 输入视图失败: {e}"))?;
        }
        let input_view = input_view.ok_or("VideoProcessor 输入视图为空")?;

        let mut stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: BOOL(1),
            OutputIndex: 0,
            InputFrameOrField: 0,
            PastFrames: 0,
            FutureFrames: 0,
            ppPastSurfaces: std::ptr::null_mut(),
            pInputSurface: ManuallyDrop::new(Some(input_view)),
            ppFutureSurfaces: std::ptr::null_mut(),
            ppPastSurfacesRight: std::ptr::null_mut(),
            pInputSurfaceRight: ManuallyDrop::new(None),
            ppFutureSurfacesRight: std::ptr::null_mut(),
        };
        let blt = unsafe {
            self.video_context.VideoProcessorBlt(
                &self.processor,
                &self.output_view,
                0,
                std::slice::from_ref(&stream),
            )
        };
        // pInputSurface 是 ManuallyDrop，必须手动释放，否则每帧泄漏一个 COM 引用。
        let input = unsafe { ManuallyDrop::take(&mut stream.pInputSurface) };
        drop(input);
        let right = unsafe { ManuallyDrop::take(&mut stream.pInputSurfaceRight) };
        drop(right);
        blt.map_err(|e| format!("VideoProcessorBlt 失败: {e}"))?;

        let staging_res: ID3D11Resource = self
            .staging
            .cast()
            .map_err(|e| format!("缩放 staging 转资源失败: {e}"))?;
        let output_res: ID3D11Resource = self
            .output
            .cast()
            .map_err(|e| format!("缩放输出转资源失败: {e}"))?;
        unsafe {
            context.CopyResource(&staging_res, &output_res);
        }

        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            context
                .Map(&staging_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("Map 缩放 staging 纹理失败: {e}"))?;
        }
        let result = (|| -> Result<(), String> {
            if mapped.pData.is_null() {
                return Err("缩放 Map 返回空指针".into());
            }
            let row_bytes = self.dst_w as usize * 4;
            if (mapped.RowPitch as usize) < row_bytes {
                return Err("缩放 staging 行跨度异常".into());
            }
            out.resize(self.dst_w as usize * self.dst_h as usize * 4, 0);
            for y in 0..self.dst_h as usize {
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        (mapped.pData as *const u8).add(y * mapped.RowPitch as usize),
                        out.as_mut_ptr().add(y * row_bytes),
                        row_bytes,
                    );
                }
            }
            Ok(())
        })();
        unsafe {
            context.Unmap(&staging_res, 0);
        }
        result
    }
}

pub struct WgcCapture {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    pool: Direct3D11CaptureFramePool,
    _session: GraphicsCaptureSession,
    staging: Option<ID3D11Texture2D>,
    staging_w: u32,
    staging_h: u32,
    buf: Vec<u8>,
    scale: Option<ScaleCtx>,
    scale_buf: Vec<u8>,
    scale_disabled: bool,
}

impl WgcCapture {
    pub fn new() -> Result<Self, String> {
        unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);

            let monitor: HMONITOR =
                MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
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
            // WGC 的 frame pool 尺寸就是输出尺寸：在 GPU 侧先缩到目标宽度，
            // 再回读 staging，避免每帧把 2560×1440（14.7MB）整张拷到 CPU。
            let target_w = 1600u32.min(size.Width.max(1) as u32);
            let target_h = (((size.Height as f64) * (target_w as f64) / (size.Width.max(1) as f64))
                .round()
                .max(1.0)) as u32;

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
                windows::Graphics::SizeInt32 { Width: target_w as i32, Height: target_h as i32 },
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
                scale: None,
                scale_buf: Vec::new(),
                scale_disabled: false,
            })
        }
    }

    fn ensure_staging(&mut self, desc: &D3D11_TEXTURE2D_DESC) -> Result<(), String> {
        if self.staging.is_some() && self.staging_w == desc.Width && self.staging_h == desc.Height {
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

    fn ensure_scale(
        &mut self,
        desc: &D3D11_TEXTURE2D_DESC,
        dst_w: u32,
        dst_h: u32,
    ) -> Result<(), String> {
        if let Some(s) = &self.scale {
            if s.src_w == desc.Width
                && s.src_h == desc.Height
                && s.dst_w == dst_w
                && s.dst_h == dst_h
            {
                return Ok(());
            }
        }
        self.scale = Some(ScaleCtx::new(
            &self.device,
            &self.context,
            desc.Width,
            desc.Height,
            dst_w,
            dst_h,
        )?);
        Ok(())
    }

    fn grab_scaled(
        &mut self,
        texture: &ID3D11Texture2D,
        desc: &D3D11_TEXTURE2D_DESC,
        dw: u32,
        dh: u32,
    ) -> Result<Grab, String> {
        self.ensure_scale(desc, dw, dh)?;
        let scale = self.scale.as_ref().ok_or("缩放上下文未就绪")?;
        scale.blit_into(&self.context, texture, &mut self.scale_buf)?;

        let t_conv = Instant::now();
        let rgb = bgra_to_rgb(&self.scale_buf, dw as usize, dh as usize);
        let conv_ms = t_conv.elapsed().as_millis();
        let (cx, cy, visible) = cursor_pos();

        static FRAME_DEBUG: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = FRAME_DEBUG.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if n % 20 == 1 {
            eprintln!("[ms-remote-agent] WGC GPU 缩放 {dw}x{dh} conv={conv_ms}ms");
        }

        Ok(Grab {
            rgb,
            w: dw,
            h: dh,
            cursor_x: cx,
            cursor_y: cy,
            cursor_visible: visible,
        })
    }
}

impl Capturer for WgcCapture {
    fn grab(&mut self, max_w: u32) -> Result<Option<Grab>, String> {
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

            let w = desc.Width as usize;
            let h = desc.Height as usize;
            let dw = if max_w > 0 {
                (max_w as usize).min(w)
            } else {
                w
            };
            let dh = ((h as f64) * (dw as f64) / (w as f64))
                .round()
                .max(1.0)
                .min(h as f64) as usize;

            if (dw < w || dh < h) && !self.scale_disabled {
                match self.grab_scaled(&texture, &desc, dw as u32, dh as u32) {
                    Ok(g) => return Ok(Some(g)),
                    Err(e) => {
                        // 某些虚拟机/远程桌面环境没有 VideoProcessor，禁用它并回退 CPU 缩放。
                        eprintln!("[ms-remote-agent] GPU 缩放不可用，回退 CPU: {e}");
                        self.scale = None;
                        self.scale_disabled = true;
                    }
                }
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

            let (cx, cy, visible) = cursor_pos();

            static FRAME_DEBUG: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let n = FRAME_DEBUG.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            if n % 20 == 1 {
                eprintln!(
                    "[ms-remote-agent] WGC 取帧 {dw}x{dh} map={map_ms}ms copy={copy_ms}ms down={down_ms}ms"
                );
            }

            Ok(Some(Grab {
                rgb,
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

fn bgra_to_rgb(src: &[u8], w: usize, h: usize) -> Vec<u8> {
    use rayon::prelude::*;
    let mut rgb = vec![0u8; w * h * 3];
    rgb.par_chunks_mut(w * 3)
        .enumerate()
        .for_each(|(y, row)| {
            let src_row = &src[y * w * 4..(y + 1) * w * 4];
            for (s, d) in src_row.chunks_exact(4).zip(row.chunks_exact_mut(3)) {
                d[0] = s[2];
                d[1] = s[1];
                d[2] = s[0];
            }
        });
    rgb
}

fn cursor_pos() -> (i32, i32, bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorInfo, CURSORINFO, CURSOR_SHOWING};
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
