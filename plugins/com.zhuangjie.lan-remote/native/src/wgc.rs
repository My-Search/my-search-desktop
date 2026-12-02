//! Windows Graphics Capture (WGC) 抓屏后端。
//!
//! WGC 走 GPU 捕获后，优先用 D3D11 VideoProcessor 在 GPU 上缩放到目标分辨率，
//! 再回读 1280×720 的 staging 纹理。帧池必须保持显示器完整尺寸；WGC 不会自动
//! 把画面缩放到帧池，帧池小于显示器时只会截取左上角。
//! VideoProcessor 不可用时自动回退到 CPU 缩放路径。

use std::mem::ManuallyDrop;

use windows::core::{factory, Interface, BOOL, GUID, HRESULT};
use windows::Foundation::TimeSpan;
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{HMODULE, POINT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Resource, ID3D11Texture2D,
    ID3D11VideoContext, ID3D11VideoDevice, ID3D11VideoProcessor, ID3D11VideoProcessorEnumerator,
    ID3D11VideoProcessorInputView, ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
    D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT,
    D3D11_USAGE_STAGING, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, D3D11_VIDEO_PROCESSOR_COLOR_SPACE,
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC, D3D11_VIDEO_PROCESSOR_STREAM,
    D3D11_VIDEO_USAGE_PLAYBACK_NORMAL, D3D11_VPIV_DIMENSION_TEXTURE2D,
    D3D11_VPOV_DIMENSION_TEXTURE2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_RATIONAL};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1, IDXGIDevice,
};
use windows::Win32::Graphics::Gdi::{MonitorFromPoint, HMONITOR, MONITOR_DEFAULTTOPRIMARY};
use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11DeviceFromDXGIDevice;
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

use crate::capture::{downscale_bgra_to_rgb, Capturer, Grab};
use crate::displays::DisplayInfo;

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
    session: GraphicsCaptureSession,
    staging: Option<ID3D11Texture2D>,
    staging_w: u32,
    staging_h: u32,
    buf: Vec<u8>,
    scale: Option<ScaleCtx>,
    scale_buf: Vec<u8>,
    scale_disabled: bool,
    origin_x: i32,
    origin_y: i32,
}

impl WgcCapture {
    pub fn new(display: &DisplayInfo) -> Result<Self, String> {
        unsafe {
            let _ = RoInitialize(RO_INIT_MULTITHREADED);

            let monitor: HMONITOR = if display.monitor == 0 {
                MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY)
            } else {
                HMONITOR(display.monitor as *mut std::ffi::c_void)
            };
            if monitor.is_invalid() {
                return Err("取显示器句柄失败".into());
            }

            let interop: IGraphicsCaptureItemInterop =
                factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                    .map_err(|e| format!("取 WGC 工厂失败: {e}"))?;
            let item: GraphicsCaptureItem = interop
                .CreateForMonitor(monitor)
                .map_err(|e| format!("WGC 创建显示器捕获项失败: {e}"))?;
            let size = item.Size().map_err(|e| format!("WGC 取尺寸失败: {e}"))?;
            // 帧池尺寸必须是显示器的完整尺寸。WGC 不会把画面缩放到帧池：
            // 帧池小于显示器时只会截取左上角一块（用户看到的就是“画面不完整”）。
            // 缩放放到 grab() 里做：GPU 可用时用 VideoProcessor，否则回退 CPU。
            let target_w = size.Width.max(1) as u32;
            let target_h = size.Height.max(1) as u32;

            // D3D11CreateDevice(None, ...) 在装有 ToDesk/Oray/GameViewer 等
            // 虚拟显示器驱动的机器上可能选中虚拟适配器，该适配器没有
            // VideoProcessor，导致 GPU 缩放大面积回退 CPU。这里优先选择
            // 「有输出连接到目标显示器」的硬件适配器；找不到就保持默认。
            let factory: IDXGIFactory1 = CreateDXGIFactory1::<IDXGIFactory1>()
                .map_err(|e| format!("创建 DXGI 工厂失败: {e}"))?;
            let mut best_adapter: Option<IDXGIAdapter> = None;
            let mut best_memory = 0usize;
            let mut adapter_index = 0u32;
            loop {
                let Ok(adapter) = factory.EnumAdapters(adapter_index) else {
                    break;
                };
                adapter_index += 1;
                let Ok(desc) = adapter.GetDesc() else {
                    continue;
                };
                let mut output_index = 0u32;
                let mut drives_target = false;
                loop {
                    let Ok(output) = adapter.EnumOutputs(output_index) else {
                        break;
                    };
                    output_index += 1;
                    if let Ok(output_desc) = output.GetDesc() {
                        if output_desc.Monitor == monitor {
                            drives_target = true;
                            break;
                        }
                    }
                }
                let memory = desc.DedicatedVideoMemory;
                if drives_target && (best_adapter.is_none() || memory > best_memory) {
                    best_memory = memory;
                    best_adapter = Some(adapter);
                    let name = String::from_utf16_lossy(&desc.Description)
                        .trim_end_matches('\0')
                        .to_string();
                    eprintln!(
                        "[ms-remote-agent] 选择显卡适配器: {name} ({} MB)",
                        memory / (1024 * 1024)
                    );
                }
            }

            let mut d3d_device: Option<ID3D11Device> = None;
            let mut d3d_context: Option<ID3D11DeviceContext> = None;
            // 传入显式 IDXGIAdapter 时，D3D11 要求 DriverType 为 UNKNOWN，
            // 否则会在有独显的机器上直接返回 E_INVALIDARG 并回退默认设备。
            let driver_type = if best_adapter.is_some() {
                D3D_DRIVER_TYPE_UNKNOWN
            } else {
                D3D_DRIVER_TYPE_HARDWARE
            };
            let create_result = D3D11CreateDevice(
                best_adapter.as_ref(),
                driver_type,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut d3d_device),
                None,
                Some(&mut d3d_context),
            );
            if create_result.is_err() && best_adapter.is_some() {
                // 选中的显卡和当前桌面输出不兼容时，退回系统默认设备。
                d3d_device = None;
                d3d_context = None;
                D3D11CreateDevice(
                    None::<&IDXGIAdapter>,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut d3d_device),
                    None,
                    Some(&mut d3d_context),
                )
                .map_err(|e| format!("D3D11CreateDevice 失败: {e}"))?;
            } else {
                create_result.map_err(|e| format!("D3D11CreateDevice 失败: {e}"))?;
            }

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
                6,
                windows::Graphics::SizeInt32 {
                    Width: target_w as i32,
                    Height: target_h as i32,
                },
            )
            .map_err(|e| format!("创建 WGC 帧池失败: {e}"))?;
            let session = pool
                .CreateCaptureSession(&item)
                .map_err(|e| format!("创建 WGC 会话失败: {e}"))?;
            // WGC 默认 MinUpdateInterval 可能被系统按省电策略压到 30fps。显式请求
            // 1/60 秒，否则抓屏循环再快也只能拿到约 30 帧/秒。
            match session.SetMinUpdateInterval(TimeSpan { Duration: 16_667 }) {
                Ok(()) => {}
                Err(e) => eprintln!("[ms-remote-agent] WGC 设置 MinUpdateInterval 失败: {e}"),
            }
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
                session,
                staging: None,
                staging_w: 0,
                staging_h: 0,
                buf: Vec::new(),
                scale: None,
                scale_buf: Vec::new(),
                scale_disabled: false,
                origin_x: display.x,
                origin_y: display.y,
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

        let rgb = bgra_to_rgb(&self.scale_buf, dw as usize, dh as usize);
        let (cx, cy, visible) = cursor_pos();
        let (cx, cy) = if visible {
            (cx - self.origin_x, cy - self.origin_y)
        } else {
            (0, 0)
        };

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
        let mut frame = match self.pool.TryGetNextFrame() {
            Ok(frame) => frame,
            // 没有新帧时 WGC 会返回空；不是致命错误。
            Err(_) => return Ok(None),
        };
        // WGC 帧池按队列返回：如果池里积了多帧，TryGetNextFrame 拿到的是最旧
        // 那一帧，直接处理会让画面和鼠标落后几十到上百毫秒。这里把队列里的
        // 帧全部取出，只保留最新一帧，旧帧立即释放——宁可少画几帧，也不让
        // 操作看到“过去”的桌面。
        loop {
            match self.pool.TryGetNextFrame() {
                Ok(next) => {
                    // 旧帧必须显式 Close 才会把缓冲区还给 WGC 帧池；只赋值不关闭会
                    // 让 6 帧池很快耗尽，表现为抓屏只有几帧/秒、画面卡顿。
                    let _ = frame.Close();
                    frame = next;
                }
                Err(_) => break,
            }
        }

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

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe {
                self.context
                    .Map(&staging_res, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(|e| format!("Map staging 纹理失败: {e}"))?;
            }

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

            unsafe {
                self.context.Unmap(&staging_res, 0);
            }
            copy_result?;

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

            let (cx, cy, visible) = cursor_pos();
            let (cx, cy) = if visible {
                (cx - self.origin_x, cy - self.origin_y)
            } else {
                (0, 0)
            };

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

    fn set_cursor(&mut self, enabled: bool) {
        if let Err(e) = self.session.SetIsCursorCaptureEnabled(enabled) {
            eprintln!("[ms-remote-agent] 切换画面光标失败: {e}");
        }
    }
}

fn bgra_to_rgb(src: &[u8], w: usize, h: usize) -> Vec<u8> {
    // 单线程顺序转换。4.3MB 的 1600×900 帧在内存带宽内约 1ms，
    // 旧实现的 rayon 每帧唤醒整池线程反而会占用多个核心，低端机直接打满 CPU。
    let mut rgb = vec![0u8; w * h * 3];
    for (s, d) in src.chunks_exact(4).zip(rgb.chunks_exact_mut(3)) {
        d[0] = s[2];
        d[1] = s[1];
        d[2] = s[0];
    }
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
