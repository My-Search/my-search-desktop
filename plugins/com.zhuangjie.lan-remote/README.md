# 局域网远控（com.zhuangjie.lan-remote）

Windows 局域网内的远程桌面插件：同一网段内输入对方的**控制码 + 临时/固定密码**即可查看并控制桌面。适合家庭、实验室、办公室内网使用，不经过公网服务器。

## 功能

- 控制码：9 位数字（末位 Luhn 校验，展示为 `123 456 789`），可一键更换。
- 双密码：
  - **临时密码**：连续 8 位英文数字（32 字符易读字符集，不含分隔符），默认每 30 分钟自动轮换；被控端可手动更换。
  - **固定密码**：8–32 位，自己设置后长期使用；被控端可随时改。
- 发现与连接：UDP 组播自动发现在线设备；也可手动输入 `IP + 端口 + 控制码`。
- 历史设备：连接成功后自动记录，显示在线/离线，点击即连。
- 临时密码变更：查看端用历史派生凭据先尝试；对方轮换后返回 `E_PASSWORD_STALE`，界面会弹窗要求输入新临时密码并更新历史凭据。
- 端到端加密：Ed25519 身份签名 + X25519 ECDH + HKDF-SHA256 双向密钥 + AES-256-GCM；控制码和密码不落在网络明文里。
- 安全审计：记录连接、认证失败、密码变更、断开等事件；支持清空。
- 远程画面：Rust 辅助进程优先 Windows Graphics Capture（WGC），失败回退 GDI；WGC 会优先选择真正驱动目标显示器的显卡适配器，避免 ToDesk/Oray/GameViewer 等虚拟显示器驱动导致 GPU 缩放大面积回退 CPU；JPEG/MJPEG 传输，画质提供流畅（1280 宽 / JPEG 70）、高清（1600 宽 / JPEG 85）和原画（显示器原生分辨率 / JPEG 92）三档，1.0.19 起默认原画（老配置里遗留的旧默认“高清”会一次性迁到“原画”，用户明确选过“流畅”的保留）；帧率独立提供 30/45/60/90/120/144fps，默认 60fps，可在连接前、会话中和被控设置里切换。实际帧率受被控端显示器刷新率、编码能力、画面变化量和网络带宽限制。1.0.15 起支持多显示器：被控端枚举物理屏幕，查看端会话标题栏出现“屏幕”下拉框，切换后 WGC 按对应 `HMONITOR` 重建捕获，GDI 回退按该屏虚拟桌面坐标抓取，鼠标绝对坐标通过 `MOUSEEVENTF_VIRTUALDESK` 映射到选中屏（副屏负坐标也可用）。1.0.14 起被控端默认不再把系统光标绘入视频帧，查看端按本地鼠标位置实时绘制独立指针，指针移动不再受 JPEG 帧率限制；旧版查看器或旧版被控端会自动回退到画面内光标。WGC 帧池按显示器完整尺寸创建（不会再把画面截成左上角），再按档位缩放；每次取帧会关闭并释放旧帧后再处理最新帧，避免帧池耗尽导致画面只有几帧/秒；变化区域按 16×16 块单线程检测，BGRA→RGB 顺序转换，避免每帧唤醒 rayon 线程池占满 CPU；JPEG 编码放在独立线程与下一次取帧重叠。键盘走虚拟键注入，不依赖对方键盘布局；会话窗口还支持“键盘接管”：窗口聚焦时用低级键盘钩子把本机按键全部转发到被控端，不再输入到本机，点击顶部状态可随时释放。1.0.19 起接管只在窗口处于前台时生效：窗口失焦（切到后台或点到其他应用）会立即停钩并补发抬键，同时接管期间每 2s 向后台续租，窗口崩溃或被系统冻结时后台 6s 内自动释放，绝不会留在后台继续吞本机按键。鼠标移动约 60Hz 且只保留最新坐标，慢链路不会堆积旧位置。会话窗口自行读取 MJPEG 流并只保留最新帧，canvas 用 contain 完整显示；转发链按单帧背压，避免网络/解码慢时旧帧堆积导致“画面卡住但鼠标能动”。被控端按 Ctrl+Alt+Shift+X 可立即结束远控。
- 控制状态：顶部横幅、历史设备与附近设备的“控制中”只依据当前存活的远控会话；会话结束或会话窗口关闭会自动清理残留状态。历史/附近设备处于控制中时，按钮直接变为可点击的“断开”。
- 多设备标签（1.0.18）：同一个远控窗口内可以同时保持多台被控设备的连接，每台设备一个标签，标签上显示设备名与连接状态。切标签即把画面、键鼠、屏幕选择、画质与帧率切到对应设备；`Ctrl+Tab` 循环切换，`Ctrl+1..8` 直达第 N 个标签。后台标签暂停 MJPEG 渲染但保持连接，切回时重新取流；某台设备断开只关闭它的标签，全部结束才关闭窗口。同一台设备不会重复建会话，最多同时连接 8 台。
- 自动更新：插件默认声明 `autoUpdate: true`，由宿主在后台静默更新；插件在前台打开时宿主会跳过本轮更新，用户也可在插件设置里关闭。
- 键鼠注入：Windows `SendInput`，支持移动、左右/中键、滚轮、常用按键与组合键。
- 主面板：左侧导航 + 右侧工作区（远程控制 / 设备列表 / 安全日志 / 设置），远控为独立沉浸式窗口。

## 安装

### 方式 A：安装 `.mspp`（推荐）

1. 在应用「设置 → 插件」中安装 `dist/com.zhuangjie.lan-remote-1.0.19.mspp`（或从插件市场搜索「局域网远控」）。
2. 搜索「远控」或「局域网远控」打开插件。
3. 首次使用会请求 `ui.inlay`、`ui.window`、`ui.notify`、`backend.spawn` 权限，请允许。

### 方式 B：开发期从目录挂载

在应用「设置 → 插件 → 从目录挂载」选择本目录 `plugins/com.zhuangjie.lan-remote`。

## 使用

两台 Windows 电脑都安装插件，并处于同一局域网。

1. 两台都打开「局域网远控」，在首页打开「允许控制本设备」。
2. 被控端记下首页的**控制码**和**临时密码**（或提前在设置里设好固定密码）。
3. 查看端在「连接到远程设备」输入对方 IP、端口（默认 `45931`）、控制码和密码，点「立即连接」。
4. 连接成功后弹出远控窗口，可查看画面并操作鼠标键盘。
5. 之后可直接在「最近连接」或「设备列表」点历史设备：
   - 固定密码/临时密码未变：一键连接；
   - 临时密码已轮换：提示重新输入新密码。
6. 如果不在同一网段或 UDP 发现被防火墙拦截，仍可手动填 IP 直连。

### 网络与防火墙

- TCP `45931`：控制通道（可改）。
- UDP `45930`：组播发现 `239.255.77.89`（可改）。
- 首次启动如 Windows 防火墙弹窗，请允许插件的 `ms-remote-backend.exe` 在**专用网络**通信。
- 1.0.1 起后台编译为独立 `backend/ms-remote-backend.exe`（内嵌 Node 运行时，MIT 许可），目标机无需预装 Node。
- 仅限局域网使用；不要直接把端口映射到公网。需要公网访问请叠加 VPN/WireGuard/Tailscale 等。

## 安全说明

- 密码不会明文保存到历史：历史保存的是 `scrypt` 派生密钥，再用 Windows DPAPI 加密；临时密码轮换后旧密钥自然失效。
- 被控端身份用 Ed25519 私钥签名，查看端会 pin 首次见到的 `identityPub`；身份变化会报 `E_IDENTITY_CHANGED`。
- 每次会话的 AES-GCM 收发密钥按方向分开派生，避免 nonce 复用。
- 认证失败有按 IP 限流（60 秒 6 次），失败会写审计。
- 当前版本只有「允许控制本设备」总开关，没有每次连接的人工确认/守护条；在不可信环境使用时请保持临时密码短周期轮换，或只在可信局域网开启。
- 远控端可看到对方桌面内容，请只在授权设备上使用。

## 目录

```text
plugins/com.zhuangjie.lan-remote/
├─ plugin.json / meta.json / icon.svg
├─ NODE-LICENSE.txt       后台 exe 内嵌 Node 运行时的许可证
├─ backend/                独立后台进程（stdio JSON-RPC）
│  ├─ ms-remote-backend.exe 由 backend/*.mjs 编译的独立可执行文件
│  ├─ index.mjs             生命周期、RPC、通知、历史/审计（源码）
│  ├─ config.mjs            配置、身份、历史、审计
│  ├─ codes.mjs             控制码/临时密码/scrypt
│  ├─ wire.mjs              外层帧 + AES-GCM
│  ├─ auth.mjs              Ed25519/X25519/HKDF
│  ├─ discovery.mjs         UDP 组播发现
│  ├─ server.mjs            被控端 TCP 服务
│  ├─ client.mjs            查看端连接
│  ├─ hub.mjs               本机 MJPEG/输入 HTTP
│  ├─ helper.mjs            Rust helper stdio 客户端
│  └─ bin/ms-remote-agent.exe
├─ native/                  Rust 辅助进程
│  └─ src/{main,capture,wgc,input,vault}.rs
├─ ui/                      主面板与远控窗口
└─ test/                    冒烟、认证、联调、UI 预览
```

## 构建独立后台 exe

后台用 `@yao-pkg/pkg` 把 `backend/index.mjs` 及其静态依赖编译成单文件，目标机不需要 Node：

```powershell
cd plugins/com.zhuangjie.lan-remote
npx --yes @yao-pkg/pkg@latest backend/index.mjs --target node22-win-x64 --output backend/ms-remote-backend.exe
```

`backend/run.cmd` 与 `plugin.json` 的 `backend.command` 都指向这个 exe；修改后台源码后需要重新编译再打包。

## 构建 Rust 辅助进程

需要 Rust 工具链与 MSVC：

```powershell
cd plugins/com.zhuangjie.lan-remote/native
cargo build --release
Copy-Item target/release/ms-remote-agent.exe ../backend/bin/ms-remote-agent.exe -Force
```

## 测试

```powershell
cd plugins/com.zhuangjie.lan-remote
node test/helper-smoke.mjs
node test/helper-fps.mjs
node test/bundled-runtime.mjs
node test/auth-scenarios.mjs
node test/integration.mjs
node test/session-live.mjs
node test/ui-preview.mjs
node test/session-preview.mjs
```

- `auth-scenarios`：固定密码、DPAPI 免密重连、临时密码未轮换免密重连、轮换后 `E_PASSWORD_STALE`、新密码连接、错误密码。
- `bundled-runtime`：把 `PATH` 收窄到 `System32`，只用包内 `ms-remote-backend.exe` 启动后台，覆盖“目标机没有 Node”的场景。
- `integration`：双后台实例认证、MJPEG 首包、鼠标注入、断开通知。
- `session-live`：真实后台 + 浏览器加载 `session.html`，验证默认画质为原画、MJPEG、跨端口 POST 输入、键盘接管 RPC 启停与租约超时自动释放、模拟 MJPEG 不可达时自动切 JSON-RPC 兼容画面，以及多会话并发、按会话断开、两标签切换与 `disconnectAll`。
- `ui-preview/session-preview`：Chrome 无头截图，检查主面板与会话页。

## 已知限制

- 多设备标签只需要升级**查看端**到 1.0.18；被控端保持旧版仍可被连，只是它自己不会同时被两台查看设备控制。
- 仅 Windows；支持枚举并切换物理显示器，但多屏与混合 DPI 只完成代码路径，尚未做真机多屏验证；虚拟显示器/显示拓扑变化时的恢复也待实测。
- 多屏切换需要两端都升级到 1.0.15 或更新；被控端更旧时查看端只显示主屏，不会出现“屏幕”下拉框。
- 画面是 JPEG/MJPEG，不是 H.264；带宽占用高于主流远控。原画档是原生分辨率 + JPEG 92，不是无损；4K 大屏或弱网络下原画可能掉帧，建议改用高清或流畅。
- 帧率是目标上限，不等于一定达到：被控端显示器刷新率、WGC 更新、画面变化量、JPEG 编码和网络带宽都会限制实际帧率。高刷屏可选择 90/120/144fps，但 120/144fps 建议搭配“流畅”或“高清”档，原画档在 4K 大屏上很容易被编码和带宽拖回 60fps 以下；60fps 仍是大多数局域网场景的稳定默认。
- 帧率协商需要两端都升级到 1.0.13 或更新；高帧率档位需要两端都升级到 1.0.16 或更新，旧被控端会回退到 60fps。
- 1.0.11 的画质协商和完整帧池修复都在**被控端**的 Rust helper 中；查看端升级、被控端仍是 1.0.10 或更早时，画质档位不会生效，且仍可能截取左上角。两端都升级并重启插件后才会看到对应画质和完整画面。
- 帧率协商需要两端都升级到 1.0.13 或更新；被控端更旧时会忽略 fps，继续使用它原本的 45fps。
- 独立光标层需要两端都升级到 1.0.14 或更新；旧版查看器仍使用画面内光标。为降低协议复杂度，当前光标层统一显示箭头，暂不单独传输 I 型/手型等远端光标形状。
- 键盘接管用 Windows `WH_KEYBOARD_LL` 低级钩子，会一并吞掉本机系统组合键（含 Alt+Tab、Win 键），因此接管期间不能再用键盘切换本机窗口；点击会话顶部“键盘接管中”可释放，窗口失焦、鼠标点到本机其他窗口、断开或关窗会自动释放并补发抬键（1.0.19 起失焦/崩溃都会在秒级释放，不再留在后台吞键）。极少数需要 Unicode/输入法的字符不能直接输入。
- 未实现剪贴板、文件传输、音频、隐私屏、开机自启、公网穿透、UAC 安全桌面。
- 被控端没有每次连接的确认弹窗/守护条，只有总开关。
- 在线状态依赖 UDP 发现；若组播被防火墙拦截，历史可能显示离线，但手动 IP 仍可连接。
- `ms-remote-backend.exe` 与 Rust 辅助进程未做代码签名，部分安全软件可能提示。
- 会话窗口使用 `isolated:false` 的插件窗口访问本机 `127.0.0.1` MJPEG/POST；宿主 WebView2 若升级 PNA 策略，可能需要重新验证。

## 故障排查

- 连不上：确认双方在同一网段、被控端「允许控制本设备」开启、TCP 端口未被防火墙拦截。
- 能发现不能连：手动填 IP 直连；检查被控端端口与路由器 AP 隔离。
- 临时密码错误/过期：让对方重新读首页临时密码，或在设置里手动更换后重试。
- 画面黑屏/无法输入：查看应用「插件日志」是否有 `helper` 或 `E_HELPER`；确认 `backend/bin/ms-remote-agent.exe` 存在且可运行。
- 身份变化：如果对方重装插件或删除插件数据，`identityPub` 会变，需要在历史里删除旧设备后重新连接。


