# 局域网远控插件（com.zhuangjie.lan-remote）技术方案

> 版本：v0.1（评审稿）
> 日期：2026-12-01
> 目标：Windows 10/11，主程序 7.10.3+
> 结论：**需求可实现**，但必须补齐平台当前没有的两块能力（实时屏幕采集、键鼠注入）。
> 建议路线：**插件 + 插件自带原生辅助进程**，不改宿主 API；首版不做公网、不做跨平台、不做文件传输。
>
> 实现状态（2026-12-02，v1.0.11）：v1.0.11 新增画质档位：流畅 1280/q70、高清 1600/q85、原画原生分辨率/q92，默认高清，连接前和会话中均可切换；原画不再缩放到 1280，直接使用被控端显示器原生分辨率。v1.0.10 修两个根因：①WGC 帧池此前固定 1600×900，被控端 1920×1080/2560×1440 时 WGC 不缩放，只截取左上角，再缩到 1280×720，导致“画面不完整”。现帧池按显示器完整尺寸创建，GPU 不可用时用 CPU 完整区域缩放，实测本机 2560×1440 完整帧 26.2fps。②固定密码偶发 `E_BAD_PASSWORD`：服务端 fixed 校验误用了当前临时密码 epoch，改为挑战发出时的 epoch，临时密码轮换不再影响 fixed。v1.0.9 修 1.0.8 的三个可用性问题：WGC 抓帧后旧帧未 Close，6 帧池很快耗尽，实测动画场景只有约 3.8fps；每次取帧显式释放旧帧后恢复到约 27fps。画面默认 1280×720，canvas 改为 width/height 100% + object-fit:contain；解码去掉 `premultiplyAlpha` 等额外参数。历史记录用临时密码失败时自动用同一密码重试固定模式；密码弹窗可切换临时/固定。被控端新增全局快捷键 Ctrl+Alt+Shift+X 结束远控。v1.0.8 修键鼠手感：键盘从扫描码改为虚拟键注入，会话窗口主动抢焦点；鼠标移动约 60Hz 且单飞只保留最新坐标。v1.0.7 修“控制中”状态和 CPU；v1.0.6 解 30fps 限制；v1.0.5 完成 WGC 缩放、变化区域 JPEG、canvas 增量绘制、MJPEG 单帧背压；v1.0.4 修复“画面卡住但鼠标仍能动”，临时密码改为连续 8 位；v1.0.3 提升到 1600×900/q80；v1.0.2 修 Logo 图裂；v1.0.1 修目标机无 Node 时后台无法启动。市场条目为 official-plugins/com.zhuangjie.lan-remote/1.0.11。审批/守护条、多显示器、剪贴板、文件传输、H.264 未实现，仍属于后续范围。

---

## 0. 一句话结论

可以做，而且你列的六件事都能做到：

| 需求 | 能否实现 | 实现方式 | 备注 |
|---|---|---|---|
| 看对方桌面 | ✅ | 辅助进程 WGC/GDI 采集 → JPEG/MJPEG | 当前 WGC 优先，GDI 回退 |
| 控制鼠标键盘 | ✅ | 辅助进程 `SendInput` | UAC 安全桌面 / 锁屏除外 |
| 控制码 + 密码 | ✅ | 9 位控制码 + 固定密码 + 临时密码 | 自研认证，不依赖外网 |
| 固定密码 | ✅ | 本机设置，DPAPI 保护派生密钥 | 可关闭，默认与临时密码并存 |
| 历史 + 一键连接 | ✅ | 本地历史 + 凭据库 + 自动发现 | 在线/离线状态可见 |
| 在线但临时密码已变 → 重新输入 | ✅ | 握手携带 `passwordEpoch`，先比对再认证 | 精确提示，不是笼统“密码错误” |

**但有三条硬约束必须先接受：**

1. 插件平台**没有**实时屏幕采集 API，也**明确不做**模拟键鼠 API（`docs/plugin-platform-upgrade-plan.md` P8 / 第 251 行）。因此采集和注入必须由插件自带的原生辅助进程完成，安装时会触发 `backend.spawn`（critical，“等同于安装并运行一个本机软件”）。
2. 被控端**主程序必须在运行**，插件后台才能监听；主程序退出 = 设备离线。平台不提供系统服务/自启动项能力，本插件也不做。
3. 首版**仅 Windows**；UAC 提权窗口、锁屏/登录界面、部分 DRM 全屏画面不可控（用户态程序权限边界）。

---

## 1. 需求拆解与验收口径

### 1.1 功能需求

- R1 同一局域网内，A 机器看到并操作 B 机器桌面（鼠标、键盘、滚轮）。
- R2 B 机器展示“控制码”，A 输入控制码 + 密码才能连；密码错误有次数限制。
- R3 B 可以设置一个长期固定密码，A 可反复使用。
- R4 A 连接过的 B 自动进入历史列表，下次点“立即连接”即可，不必重新输码。
- R5 历史列表显示 B 当前在线/离线。
- R6 B 在线但临时密码已经轮换时，A 点“立即连接”应提示重新输入密码，而不是只报“连接失败”。

### 1.2 非目标（首版明确不做）

- 公网穿透 / 中转服务器 / 打洞（只做局域网）。
- macOS / Linux 被控端（Windows 优先）。
- 文件传输（已有 `com.zhuangjie.lan-transfer`）。
- 远程声音、摄像头、打印机重定向。
- 隐藏式后台监控：默认每次连接都要被控端可见确认，连接中显示横幅，可一键断开。

### 1.3 验收指标（首版）

| 指标 | 目标 |
|---|---|
| 画面 | 流畅 1280 宽 ≥ 25 fps；高清 1600 宽 ≥ 20 fps；原画 1920×1080 ≥ 15 fps（LAN 有线/5GHz Wi-Fi） |
| 端到端延迟 | 鼠标/键盘操作 P95 ≤ 120 ms（LAN） |
| 带宽 | 720p@20fps ≤ 12 Mbps；1080p@15fps ≤ 20 Mbps |
| CPU | 被控端辅助进程 ≤ 15%（i5 级别，720p）；控制端 ≤ 10% |
| 在线状态 | 心跳 4 s；掉线判定 ≤ 15 s；重连成功 ≤ 3 s |
| 认证 | scrypt 校验 + 网络往返 ≤ 300 ms；连续错 5 次进入退避 |
| 会话 | 单被控端最多 1 路活动控制；异常断开 15 s 内释放 |

---

## 2. 平台现状核对（先判断现状，再谈方案）

### 2.1 已经具备、可以直接复用的能力

| 能力 | 现状 | 证据 |
|---|---|---|
| 插件常驻后台 | ✅ Node 后台以 stdio JSON-RPC（NDJSON）运行，`autostart` 缺省 `always`，随主程序启动常驻 | `packages/plugin-types/plugin.schema.json`；`src/lib/plugins/manifest.ts:56` |
| 后台进程托管 | ✅ 宿主 `Command::new(argv[0])` 直接 CreateProcess、`CREATE_NO_WINDOW`、Job Object 随宿主退出、崩溃重启 | `src-tauri/src/plugin_host.rs`（`spawn_backend` / `resolve_backend_argv`） |
| 插件独立窗口 | ✅ `ms.ui.openWindow`：可调整大小、可置顶、单插件最多 4 个窗口 | `src-tauri/src/plugin_host.rs:1863-1930`；`packages/plugin-types/ms.d.ts` |
| 局域网发现/传输 | ✅ 已有 UDP 组播 + 逐网卡广播 + HTTP 流式传输的成熟实现 | `plugins/com.zhuangjie.lan-transfer/backend/discovery.mjs`、`server.mjs` |
| 口令加密/校验 | ✅ 已有 scrypt + HKDF + AES-256-GCM + HMAC 的实现范式 | `plugins/com.zhuangjie.lan-transfer/backend/crypto.mjs` |
| 配置/历史落盘 | ✅ 插件私有目录 `MS_PLUGIN_DATA_DIR`，原子写、权限 0600 | `plugins/com.zhuangjie.lan-transfer/backend/config.mjs` |
| 主程序开机自启 | ✅ 默认开启（`DEFAULT_AUTOSTART_ENABLED = true`） | `src-tauri/src/lib.rs:227` |

### 2.2 当前平台没有的能力（本方案要补的缺口）

| 缺口 | 说明 | 后果 |
|---|---|---|
| G1 实时屏幕采集 | 宿主只有一次性 `ms.screenshot.capture`（GDI BitBlt + PNG）。源码里明确记录“整屏 PNG 编码 1.1 s” | 无法做视频流，只能 ~1 fps |
| G2 键鼠注入 | 权限目录无 input 类能力；插件平台升级方案明确“模拟键鼠一律不做” | 插件无法直接控制桌面 |
| G3 低延迟媒体通道 | 插件 UI 与后台只有 JSON-RPC（base64/JSON），没有二进制流 API | 走 JSON-RPC 传帧会非常慢，需要本机回环通道 |
| G4 后台拉起 UI | 插件后台不能创建窗口，只有插件页面能调用 `ms.ui.openWindow` | 主程序在托盘时，无法弹“是否允许连接”的确认窗 |
| G5 系统服务级可用性 | 插件后台是主程序子进程，不能注册 Windows 服务/自启项 | 主程序退出 = 离线；重启后需用户打开守护窗 |
| G6 安全桌面/提权窗口 | 用户态 `SendInput` 受 UIPI 限制；UAC、锁屏、登录界面属于 Secure Desktop | 这些界面看得到黑屏/无法操作 |

### 2.3 关键约束的原文依据

- P8 原则：“模拟键鼠、shell、浏览器自动化、支付一律不做，除非出现明确插件场景；每开一个 critical 能力都要配权限 + 审计 + 撤销文案。”（`docs/plugin-platform-upgrade-plan.md:33`）
- 同一文档第 251 行再次列为 ❌：“模拟键鼠 / 任意 shell / 浏览器自动化 / 支付：每一项都是 critical 级攻击面……”
- `backend.spawn` 权限文案：“在后台运行插件自带的可执行文件——等同于安装并运行一个本机软件，请仅安装可信来源的插件”（`src/lib/plugins/permissions.ts:236`）
- 插件独立窗口是 sandbox iframe（`allow-scripts allow-modals allow-downloads`，无 `allow-same-origin`），见 `src/plugin-window.ts` 的 `bootIsolated`。
- 插件窗口上限 4 个，尺寸夹在 240–1920 × 160–1200，见 `plugin_host.rs:1898-1918`。

**判断：** 这个需求不是“在现有 API 上写个页面”就能完成的；它本质是一个**自带本机程序的插件**。平台允许（`backend.spawn` 就是为这种插件准备的），但必须在安装授权、可见确认、审计上做足。

---

## 3. 方案对比与选型

| 方案 | 采集/注入实现 | 性能 | 安全/权限边界 | 工期 | 平台改动 | 主要风险 |
|---|---|---|---|---|---|---|
| **A. 纯插件 + PowerShell/.NET 辅助** | 长驻 PowerShell，`System.Drawing.CopyFromScreen` 采集，`Add-Type` P/Invoke `SendInput` | 720p 8–15 fps；延迟 150–300 ms；启动慢 | 仍走 `backend.spawn`；隐藏的 powershell 进程极易被 EDR 拦 | 3–5 天 demo | 无 | 杀软误报、执行策略、稳定性差、CPU 高 |
| **B. 插件 + 自带 Rust 辅助进程（推荐）** | 独立 `ms-remote-agent.exe`：GDI/DXGI 采集 + JPEG 编码 + `SendInput` + DPAPI，经命名管道与 Node 通信 | 720p 20–30 fps；1080p 15–20 fps；延迟 60–120 ms | `backend.spawn` 一次授权；辅助进程只做本机采集/注入，不监听网络 | 5–6 周 | 无 | 未签名 exe 可能被 SmartScreen/AV 提示；需构建链；两进程 |
| **C. 扩展宿主原生远控 API** | 在 `src-tauri` 新增 `remote` 模块与 `ms.remote.*`，新增 critical 权限，Rust 直接采集/注入 | 最佳（可做 DXGI + MF H.264） | 平台级权限、审计、测试、撤销文案都要补；扩大宿主攻击面 | 6–8 周 + 平台评审 | 大 | 与 P8 冲突；核心稳定性和评审成本高 |
| **D. 复用第三方远控引擎** | 集成 RustDesk / UltraVNC / TigerVNC | 成熟 | 许可证（AGPL/GPL）、体积、品牌、安全模型不匹配 | 1–2 周集成 | 无 | 许可证传染、市场不接受、难以做控制码/固定密码的产品化 |

**选型结论：B。**

理由：

1. 它满足平台“插件可以带自己的本机程序”的既有设计，不需要把远控能力塞进宿主、违背 P8。
2. 采集与注入是性能/稳定性问题，Rust 辅助进程比 PowerShell 可靠一个量级；仓库已有 Rust 工具链（`cargo 1.97.1`）与 `windows` crate 使用经验（`mouse_gesture.rs` 已用过 `SendInput`）。
3. Node 后台负责网络、认证、加密、历史、发现——这些恰好是 `lan-transfer` 已验证过的强项；Rust 只做“本机外设”，职责清晰，攻击面小。
4. 后续要升级 H.264/DXGI/多屏，只改辅助进程，不动宿主和插件协议。

A 只作为 M0 的对照实验；C 等产品化后再评估；D 不采用。

---

## 4. 总体架构

### 4.1 角色与进程

```
┌───────────────────────────── 被控端（B 机器） ─────────────────────────────┐
│                                                                            │
│  [守护条 guard.html]  ← 审批 / 横幅 / 停止 / 控制码与临时密码              │
│        │ ms.backend.call                                                   │
│        ▼                                                                   │
│  [插件后台 node backend/index.mjs]                                         │
│    ├─ UDP 发现（45930） + TCP 控制服务（45931） + 认证/加密/历史/审计       │
│    └─ stdio / 命名管道                                                     │
│        ▼                                                                   │
│  [ms-remote-agent.exe]  WGC/GDI 采集 + JPEG 增量编码 + SendInput + DPAPI 保管│
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘
                                   ▲
                                   │ TCP 45931（X25519 + AES-256-GCM）
                                   ▼
┌───────────────────────────── 控制端（A 机器） ─────────────────────────────┐
│  [主面板 index.html] 历史 / 在线状态 / 添加设备 / 设置                      │
│  [会话窗 session.html]  <canvas> MJPEG + 键鼠事件 + 工具栏                 │
│        │ ms.backend.call / 本机 HTTP 127.0.0.1:<随机端口>                  │
│        ▼                                                                   │
│  [插件后台 node backend/index.mjs]                                         │
│    ├─ UDP 发现监听 + 历史状态机                                            │
│    ├─ 本机 MJPEG/输入 HTTP 服务（只绑 127.0.0.1，随机 token）               │
│    └─ 到被控端的加密客户端                                                 │
└────────────────────────────────────────────────────────────────────────────┘
```

两端装的是**同一个插件**：后台同时具备 server 与 client 角色；守护条只出现在被控端，会话窗只出现在控制端。

### 4.2 数据流

```
采集循环（辅助进程，目标 15–30 fps）
  BitBlt 选中屏幕区域 → RGB → JPEG(quality 55–70) → 长度前缀帧
        │ 命名管道
        ▼
被控端 Node：帧 → AES-256-GCM 记录 → TCP
        │
        ▼
控制端 Node：解密 → 写入本机 MJPEG 响应（最新帧优先，旧帧丢弃）
        │ HTTP multipart/x-mixed-replace
        ▼
session.html：<img src="http://127.0.0.1:53211/stream?token=...">
        │ 鼠标/键盘事件
        ▼
控制端 Node → INPUT 消息 → TCP → 被控端 Node → 辅助进程 SendInput
```

### 4.3 端口与发现

- UDP 发现：`239.255.77.89:45930`（组播）+ 逐网卡定向广播；避开 `lan-transfer` 的 `239.255.77.88:45920/45921`。
- TCP 控制：`45931`（可配置）。
- 本机 UI 通道：`127.0.0.1:0`（系统分配随机端口），仅本机，不暴露局域网。
- 心跳：每 4 s 一次；15 s 无心跳判离线；手动 IP 兜底。

---

## 5. 安全设计（控制码 / 固定密码 / 临时密码）

### 5.1 设备身份与控制码

- 设备首次运行生成：
  - `deviceId`：UUID v4，内部稳定标识；
  - `code`：9 位数字控制码，8 位随机 + 1 位 Luhn 校验，首位非 0，展示为 `123 456 789`；
  - Ed25519 身份密钥对（私钥 DPAPI 加密保存在插件数据目录）；
  - X25519 静态密钥对（可选，用于身份指纹；会话密钥用临时 ECDH）。
- 控制码**不是秘密**（和主流远控一样，它只是寻址标识）；密码才是。
- 控制码可“刷新”，刷新后旧历史记录需要重新添加（UI 明确提示）。
- 发现心跳里带控制码与设备名，因此同网段可见；这是局域网直连的代价，文档与 UI 都要说清楚。

### 5.2 密码体系

被控端有两类密码，可同时开启，至少保留一个：

1. **固定密码**
   - 用户设置 8–32 字符；可随时修改/关闭。
   - 服务端不存明文，存 `authKey = scrypt(password, salt, N=16384, r=8, p=1, 32)` 的 DPAPI 加密副本。
   - 用途：长期无人值守、固定设备互联。
2. **临时密码**
   - 8 位，字符集为 `2–9 + A–Z`（去掉 `I/L/O/U`，共 32 个），展示为 `AB2C-D3EF`。
   - 默认每 30 分钟轮换，且每次主程序启动重新生成；可在 10–120 分钟调整，也可手动“换一个”。
   - 只存在内存 + 守护条展示，不落盘。

每次轮换/修改密码，`passwordEpoch` 加 1。这个数字是 R6 的关键：**客户端在发认证之前就知道对方的凭据是否过期**。

密码规则：

- 固定密码至少 8 位；弱密码（纯数字 ≤ 8 位、常见口令）在设置页直接拦下。
- 临时密码 8 位（不采用 6 位纯数字，理由见 12.5：可离线爆破）。
- 连续失败限流：同一 `viewerId+IP` 5 次/5 分钟 → 指数退避（5 s/30 s/5 min）；10 次 → 锁 30 分钟；全局并发握手 ≤ 8。
- 固定密码连续失败 5 次后，强制回落到“临时密码 + 人工确认”模式 10 分钟（防止被在线穷举）。

### 5.3 握手与传输加密

不依赖外网证书，不用 TLS-PSK；用 Node 内置密码学做一套轻量、可审计的握手：

```
Viewer（控制端）                                Agent（被控端）
  │ TCP connect ───────────────────────────────▶│
  │◀── HELLO {proto, deviceId, code, name, os,  │
  │         epoch, authKind, accept, nonceA,    │
  │         ephPubA, idPub, sig}                │
  │  ① 用已 pin 的 idPub 验签；首次连接则显示     │
  │     6 位安全码（两个身份公钥的哈希）          │
  │  ② 比对 epoch 与本地保存的凭据：              │
  │     - 一致 → 直接 AUTH                       │
  │     - 不一致 → 本地先弹“密码已变更”，不发 AUTH │
  │── AUTH {viewerId, name, nonceV, ephPubV,     │
  │          proof = HMAC(authKey,              │
  │          nonceA|nonceV|viewerId|epoch)} ───▶│
  │                                             │ ③ 服务端用保存的 authKey /
  │                                             │   内存临时密码派生值，
  │                                             │   timingSafeEqual 校验
  │◀── AUTH_OK {approval: pending|granted|     │
  │            not_required, safetyCode}        │
  │        （pending 时被控端守护条弹审批；      │
  │          控制端只收 APPROVAL_STATE）         │
  │◀── APPROVAL_STATE {pending|allowed|denied}  │
  │── SESSION_START {display, maxW, fps, q} ───▶│
  │◀── SESSION_READY {w, h, scale, displays}    │
  │◀── FRAME（加密记录，连续）                    │
  │── INPUT（加密记录）──────────────────────────▶│
```

- 会话密钥：临时 X25519 ECDH → `HKDF-SHA256(shared, salt=nonceA|nonceV, info="ms-remote-v1")`，再拆成 `c2a` / `a2c` 双向密钥（前向保密）。
- 记录层：AES-256-GCM；12 字节 nonce = 4 字节随机前缀 + 8 字节计数器；AAD = `type|seq|sessionId`；序号严格递增，重放直接丢弃。
- 认证：`authKey` 只用于 HMAC 证明，不在网络上传输；密码明文永不出本机。
- 身份：Ed25519 签名 `HELLO`；控制端首次成功认证后把 `idPub` pin 进历史记录；之后公钥变化 → `E_IDENTITY_CHANGED`，阻止静默重连（防重装/中间人冒充）。
- 首次安全码：`SHA256(min(idPubA,idPubV) || max(...))` 取前 6 位，显示在被控端守护条和会话窗；用户可口头核对（可选，不强制）。
- 说明：这是自研协议，不是 TLS；安全目标限于局域网被动窃听、主动篡改、重放、冒充。若要公网，必须换成成熟 TLS/Noise + 证书体系。

### 5.4 被控端“守护条”与审批（关键产品设计）

平台缺口 G4：插件后台不能自己弹窗。解决办法是**被控端常驻一个小的 always-on-top 守护窗**：

- 用户在远控主面板点“开启被控”后，`ms.ui.openWindow({entry:"ui/guard.html", width:320, height:160, alwaysOnTop:true})` 打开守护条（宿主最小窗口高度就是 160，不能再矮；更矮的悬浮条需要平台加参数，见 13.3）；
- 守护条每 3 s 调 `ms.backend.call("guard.hello")`；后台记录 `lastGuardAt`；
- **没有守护条心跳时，后台拒绝新连接**（`E_GUARD_CLOSED`），除非用户显式开启“无人值守模式”（仅允许固定密码 + 已信任设备）；
- 守护条展示：控制码、临时密码（默认打码，点击显示）、在线状态、当前控制者、`[设置] [停止]`；
- 收到连接请求时，守护条弹出审批：`DESKTOP-B（viewerId 末 4 位）请求控制` + 安全码 + IP，按钮 `允许一次 / 始终允许 / 拒绝`，30 s 超时自动拒绝；
- 连接中守护条变红：“正在被 DESKTOP-B 控制” + `[立即断开]`；关闭守护条 = 结束当前会话（fail-closed）；
- 主程序重启后，守护条不会自动恢复（平台缺口 G4），需要用户重新打开远控面板并开启被控；这是首版已知限制，平台侧可选改动见 13.3。

> 这个守护条同时承担“安全可见性”职责：任何人控制这台电脑时，本机屏幕上必须有不可忽略的提示；这是本方案与“隐藏监控”工具的分界线。

### 5.5 威胁模型

| 威胁 | 防护 | 说明 |
|---|---|---|
| 同网段被动抓包 | X25519 临时 ECDH + AES-256-GCM | 密码、画面、输入均不进明文 |
| 中间人（首次） | 6 位安全码 + 被控端人工确认 | 首次连接本来就需要对方点“允许” |
| 中间人（后续） | Ed25519 身份 pin | 公钥变化即拒绝，提示重新配对 |
| 重放 / 篡改 | nonce、seq、GCM AAD、时间窗 | 序号不递增直接丢弃 |
| 在线穷举密码 | scrypt + 限流 + 退避 + 锁定时段 | 临时密码改为 8 位，提高离线成本 |
| 冒充在线设备 | 心跳 Ed25519 签名（已 pin 时验证） | 未 pin 时只显示“未验证”，仍要密码 |
| 未授权控制 | 默认每次人工确认 + 守护条 + 横幅 + 审计 | “始终允许”只对已 pin 的 viewer 生效 |
| 本机文件被读走 | DPAPI 保护 authKey/身份私钥；目录 ACL | 仍无法防“同一用户下的恶意软件” |
| 插件后台作恶 | 只授予 `backend.spawn` 一次；辅助进程能力清单公开；无持久化/无服务 | 平台权限模型对原生子进程只有这一道闸，安装页必须讲清楚 |

### 5.6 审计

- `audit.jsonl` 追加写，最多 200 条；字段：`ts, event, viewerId, viewerName, ip, result, detail`。
- 事件：`auth_fail`、`auth_ok`、`approval_allow/deny`、`session_start/end`、`password_rotate`、`config_change`、`guard_open/close`。
- 守护条“安全日志”页可查看；不上传、不导出（避免把访问记录带走）。
- 会话结束原因（本地断开/对方断开/网络断开/被守护条停止）要写清楚，便于排障。

---

## 6. 连接、历史与在线状态

### 6.1 在线状态机

心跳（每 4 s，UDP 组播 + 广播，带 Ed25519 签名）：

```json
{
  "t": "hb",
  "v": 1,
  "deviceId": "…",
  "code": "123456789",
  "name": "DESKTOP-8KPFHCH",
  "os": "win32",
  "port": 45931,
  "accept": "confirm|trusted|open",
  "epoch": 12,
  "authKind": "temp|fixed|both",
  "ts": 1764560000000,
  "sig": "…"
}
```

控制端状态归约（纯函数，便于单测）：

| 条件 | 展示 |
|---|---|
| 心跳 < 15 s，`epoch` 与已存凭据一致，trusted / accept 允许 | `在线 · 可立即连接` |
| 心跳 < 15 s，`epoch` 不一致 | `在线 · 临时密码已变更` |
| 心跳 < 15 s，需要人工确认且未信任 | `在线 · 需对方确认` |
| 心跳超时，但单播 HELLO 探测成功 | `在线（单播）` |
| 心跳超时且探测失败 | `离线 · 最后在线 2 小时前` |
| 当前有活动会话 | `已连接` / `控制中` |
| 身份 pin 不匹配 | `设备身份已变化`（红色，禁止一键连接） |

历史列表按“在线优先、最近连接时间倒序”排序。

### 6.2 历史记录与“立即连接”

历史记录（控制端本地，最多 50 条）：

```json
{
  "id": "h_…",
  "code": "123456789",
  "name": "DESKTOP-B",
  "os": "win32",
  "lastAddress": "192.168.1.23:45931",
  "lastSeenAt": 1764560000000,
  "lastConnectedAt": 1764559000000,
  "identityPub": "base64…",
  "identityVerified": true,
  "safetyCode": "482913",
  "credential": { "kind": "temp", "epoch": 12, "ref": "cred:h_…" },
  "autoConnect": false,
  "note": ""
}
```

- `credential.ref` 指向 DPAPI 保险箱里的 `authKey`，**不存明文密码**；用户勾“记住此设备”时才写入。
- 点“立即连接”：
  1. 有 `lastAddress` 先直连；失败则用控制码在局域网重新发现 3 s；
  2. 发 HELLO，比对 `epoch`；
  3. 一致且有 `authKey` → 直接 AUTH；
  4. 不一致 → 弹“对方临时密码已变更，请输入新密码”，只预填设备名/控制码，不预填密码；
  5. 认证通过 → 需要时等对方确认；
  6. 成功后更新 `lastConnectedAt` / `epoch` / 新 `authKey`。
- “自动重连”：仅在当前会话网络闪断时尝试 3 次（1 s/2 s/4 s），凭据过期则停止并提示；不做后台无限重连。
- 离线时按钮置灰，提供“重试”和“删除记录”；首版不做 Wake-on-LAN。

### 6.3 临时密码变更（R6 的核心流程）

```
控制端                                        被控端
  │ 点“立即连接”                                 │
  │── TCP connect ─────────────────────────────▶│
  │◀── HELLO {epoch:13, authKind:"temp"} ───────│
  │                                              │
  │ 本地保存的是 {epoch:12}                      │
  │ → UI 状态 NEED_PASSWORD                      │
  │ → 弹窗：“DESKTOP-B 的临时密码已更换（12 → 13）”
  │ → 输入新密码                                  │
  │── AUTH(proof=HMAC(scrypt(新密码), …)) ──────▶│
  │◀── AUTH_OK ──────────────────────────────────│
  │ → 更新本地凭据 {epoch:13}                     │
```

要点：

- **先比 epoch，再发认证**；不要拿旧 `authKey` 去撞密码，避免把“密码过期”误报成“密码错误”，也避免触发对方限流。
- 被控端轮换密码时，已建立的会话**不中断**（主流远控行为）；只影响“下一次新建连接”。
- 若控制端正在会话中，收到 `PASSWORD_ROTATED` 通知，只在历史项标记“下次连接需重新输入”，不踢掉当前会话。
- 固定密码修改同样 `epoch+1`，提示语改为“对方固定密码已修改”。

### 6.4 错误码与用户文案

| 错误码 | 触发 | 用户看到的文案 |
|---|---|---|
| `E_OFFLINE` | 发现/探测都失败 | “设备离线，最后在线 2 小时前” |
| `E_PASSWORD_STALE` | HELLO epoch 与本地凭据不一致 | “对方临时密码已更换，请输入新密码” |
| `E_BAD_PASSWORD` | HMAC 校验失败 | “密码错误，还可尝试 4 次” |
| `E_RATE_LIMITED` | 退避/锁定 | “尝试过于频繁，请 5 分钟后再试” |
| `E_APPROVAL_TIMEOUT` | 30 s 未确认 | “对方未在 30 秒内确认” |
| `E_APPROVAL_DENIED` | 对方点拒绝 | “对方拒绝了本次连接” |
| `E_GUARD_CLOSED` | 被控端未开守护条 | “对方未开启被控守护，无法确认连接” |
| `E_DEVICE_BUSY` | 已有活动会话 | “对方正在被其他设备控制” |
| `E_IDENTITY_CHANGED` | pin 的公钥变化 | “设备身份已变化（可能重装或中间人），请重新配对” |
| `E_CODE_CHANGED` | 对方刷新了控制码 | “对方已更换控制码，请重新添加设备” |
| `E_VERSION` | 协议版本不兼容 | “版本不兼容，请升级插件” |

---

## 7. 画面与输入

### 7.1 采集 → 编码 → 传输 → 渲染

**采集（辅助进程）**

- 当前实现（v1.0.11）用 Windows Graphics Capture 的 `CreateFreeThreaded` 帧池，帧池按显示器完整尺寸创建；抓屏后按画质档位缩放：流畅 1280、高清 1600、原画不缩放（`maxW=0`）。优先 D3D11 VideoProcessor 在 GPU 缩放，当前机器不支持 `0x80004002` 时回退 CPU 完整区域缩放。
- 帧池缓冲从 1.0.5 的 2 个提高到 6 个：2 个缓冲时，抓屏线程处理一帧期间的新帧会被 WGC 丢弃，整链路实测被压在约 30fps；6 个缓冲可吸收处理抖动，实测约 45fps。4 个缓冲在同一测试机只有约 30–35fps，因此最终保留 6 个。
- WGC 不可用时回退 GDI `BitBlt`。D3D11 VideoProcessor 路径保留为后备，但当前机器返回 `0x80004002`，会自动禁用并回退 CPU 缩放。
- 多屏：`displays.list` 返回每屏 `{id, x, y, w, h, scale, primary}`；默认主屏，可选“全部屏幕”。画质档位对主屏生效，原画按主屏原生分辨率发送；4K 原画带宽/编码压力较大，建议改用高清或流畅。

**编码**

- JPEG quality 按档位为 70 / 85 / 92（流畅 / 高清 / 原画）。每帧按 16×16 块顺序比较 RGB（块内发现 `abs_diff > 1` 即早退），得到变化包围盒并按 16px 对齐（JPEG 4:2:0 MCU）；变化面积超过整帧 3/4 时发整帧，否则只裁剪并编码变化区域。不再用 rayon 逐行并行扫描，避免每帧唤醒整池线程导致低端机 CPU 打满。
- 整帧 keyframe 只在三种时机发送：会话首帧、新查看器接入 / 链路丢帧排空后按需补、以及 10 秒兜底。不再按“每 30 帧 / 每 2 秒”周期补整帧，避免 60fps 下每半秒一次 100–200KB 整帧造成的规律性尖峰。动画窗口实测每帧 8–16KB，静态/光标移动约 2–4KB；整帧约 95–200KB，只在滚动、切屏等大面积变化时发送。
- 不做 H.264：专利/授权复杂，Media Foundation 硬编码跨机器兼容性要验证；当前 JPEG 增量在 LAN 已足够。

**传输**

- TCP 单连接多路复用：JSON 控制消息 + 画面二进制，统一 `[body_len u32][type u8][flags u8][payload]`，认证后 AES-256-GCM 加密。画面 payload 为 41 字节帧头 + JPEG：`seq u32 | ts u64 | w u32 | h u32 | cx i32 | cy i32 | visible u8 | x u32 | y u32 | jpeg_len u32`，`x/y` 是变化区域在整帧中的偏移。
- 背压：每个 MJPEG 客户端最多排队一帧，上一帧写完后只补最新帧；旧帧丢弃，保证低延迟而不是补帧。
- MJPEG part 头携带 `X-LR-X`、`X-LR-Y`、`X-LR-W`、`X-LR-H`，供会话窗按变化区域增量绘制。

**渲染（会话窗）**

- v1.0.7 继续保留 v1.0.6 的 `<canvas>` + `createImageBitmap(blob, { imageOrientation: "none", premultiplyAlpha: "none" })` 后台线程解码，再 `drawImage` 到 canvas；`pendingFrame` 只保留最新一帧，绘制串行。
- 按帧头 `x/y` 只画变化区域；新查看器接入时服务端立即请求整帧底图，丢帧后等 socket 缓冲排空再补整帧，10 秒兜底。MJPEG 不可达时走 JSON-RPC 兼容画面通道，用整帧重建。
- canvas 通过 CSS `max-width/max-height: 100%; width/height: auto` 适配窗口，保持宽高比；坐标换算按 canvas 实际内容区域与缩放比计算，不按窗口尺寸。
- 光标随 WGC 帧一起捕获；本地同时保留 CSS 光标反馈。

### 7.2 输入注入

- 鼠标：
  - 移动：`MOUSEEVENTF_MOVE | ABSOLUTE | VIRTUALDESK`，坐标归一化到 0–65535（按选中屏幕的虚拟桌面矩形换算）。
  - 按键：左/右/中键 down/up；双击由 UI 自然产生两次 down/up，不特殊处理。
  - 滚轮：`MOUSEEVENTF_WHEEL`，按 120 的整数倍发送；触控板平滑滚动做累积。
- 键盘：
  - UI 捕获 `keydown/keyup`，按 `event.code` 映射到 Windows VK + 扫描码；`KEYEVENTF_SCANCODE` / `KEYEVENTF_EXTENDEDKEY`。
  - 修饰键（Ctrl/Alt/Shift/Win）单独维护状态，断线时统一释放，避免“粘键”。
  - 拦截 `Ctrl+Alt+Del`（SendInput 无法产生 SAS）、默认拦截 `Win+L`（会把对方锁屏）；可在设置里放开 Win+L 并警告。
  - 中文输入：直接把拼音字母以扫描码发给对方，让对方输入法自己组词/出候选；需要整段文本时用“发送文本”（辅助进程写对方剪贴板 + `Ctrl+V`，用完恢复原剪贴板）。
- 焦点：不强制 `SetForegroundWindow`；输入进入对方当前前台窗口。若对方正在本机操作，会出现“抢输入”，这是远控固有行为；守护条提供“立即断开”。
- 本地输入屏蔽（可选，第二阶段）：`BlockInput` 需要管理员权限，首版不做。

### 7.3 性能目标与降级顺序

1. 优先降分辨率（1080p → 720p → 960×540）。
2. 再降 JPEG 质量（70 → 55 → 45）。
3. 再降帧率（30 → 20 → 15 → 10）。
4. 最后降色彩/灰度（仅极端弱网，首版不做）。

任何降级都要在会话工具栏显示当前 `fps / 码率 / 延迟`，不要静默变糊。

---

## 8. 工程结构

### 8.1 目录

```
plugins/com.zhuangjie.lan-remote/
├─ plugin.json
├─ meta.json
├─ icon.svg
├─ README.md
├─ backend/
│  ├─ index.mjs          # JSON-RPC 入口、生命周期、状态汇总
│  ├─ config.mjs         # config/history/audit 原子读写
│  ├─ identity.mjs       # deviceId/code/Ed25519/X25519、epoch
│  ├─ crypto.mjs         # scrypt/HKDF/AES-GCM/HMAC/常量时间比较
│  ├─ protocol.mjs       # 分帧、消息类型、错误码
│  ├─ discovery.mjs      # UDP 心跳/监听/手动 IP 探测
│  ├─ server.mjs         # TCP 服务、握手、审批、会话
│  ├─ client.mjs         # 控制端连接、重连、凭据状态
│  ├─ stream.mjs         # 127.0.0.1 MJPEG + 输入 HTTP
│  ├─ helper.mjs         # 辅助进程 spawn/命名管道/重启
│  ├─ history.mjs        # 历史状态归约（纯函数）
│  ├─ audit.mjs
│  ├─ vault.mjs          # 调辅助进程 DPAPI 存取
│  ├─ run.cmd
│  └─ bin/ms-remote-agent.exe   # 构建产物（打包时带入）
├─ native/                # Rust 辅助进程（源码不进 .mspp）
│  ├─ Cargo.toml
│  └─ src/{main,wire,capture,encode,input,cursor,displays,vault,clipboard,dpi}.rs
├─ ui/
│  ├─ index.html / index.js / index.css      # 主面板（inlay）
│  ├─ session.html / session.js / session.css# 会话窗（独立窗口）
│  ├─ guard.html / guard.js / guard.css      # 守护条（被控端）
│  └─ shared.css
├─ test/
│  ├─ remote-crypto.test.mjs
│  ├─ remote-protocol.test.mjs
│  ├─ remote-history.test.mjs
│  ├─ remote-e2e.test.mjs
│  └─ remote-perf.test.mjs
└─ .msppignore            # 排除 native/、test/、target/
```

### 8.2 清单草案

```json
{
  "$schema": "../../packages/plugin-types/plugin.schema.json",
  "id": "com.zhuangjie.lan-remote",
  "name": "局域网远控",
  "version": "1.0.0",
  "apiVersion": 1,
  "minAppVersion": "7.10.3",
  "autoUpdate": true,
  "author": "zhuangjie",
  "description": "同一局域网内的桌面远程控制：控制码 + 固定/临时密码、连接历史、在线状态，默认每次连接需被控端确认",
  "changelog": "首个版本：GDI 采集 + SendInput 注入；控制码/固定密码/临时密码；UDP 发现与在线状态；历史一键连接；临时密码变更提示。",
  "icon": "icon.svg",
  "permissions": ["ui.inlay", "ui.window", "ui.notify", "backend.spawn"],
  "contributes": {
    "searchItem": {
      "title": "局域网远控",
      "desc": "控制同一局域网内的另一台电脑，或用本机接受控制",
      "keyword": "远控",
      "icon": "icon.svg",
      "subSearch": false
    },
    "detailView": {
      "entry": "ui/index.html",
      "script": "ui/index.js",
      "mode": "inlay",
      "closeBehavior": "minimize",
      "theme": "inherit"
    }
  },
  "backend": {
    "entry": "backend/run.cmd",
    "command": ["node", "backend/index.mjs"],
    "protocol": "jsonrpc-stdio",
    "autostart": "always",
    "closeBehavior": "minimize",
    "startupTimeoutMs": 8000,
    "callTimeoutMs": 30000,
    "idleExitSec": 0,
    "graceSec": 5,
    "maxRestarts": 2
  }
}
```

权限说明：不需要 `screenshot.capture`（宿主截图不适合视频流）；不需要 `store`（后台直接用 `MS_PLUGIN_DATA_DIR`）；剪贴板由辅助进程在“用户点按钮”时处理，不申请 `clipboard.read`，但必须在 README 与守护条里明说辅助进程具备该能力。`backend.spawn` 是安装时唯一的 critical 闸门。

### 8.3 辅助进程接口（Node ↔ Rust，命名管道）

管道名：`\\.\pipe\ms-remote-<pid>-<random>`；ACL 仅当前用户；启动参数带一次性 token。

命令（JSON 行）：

| 命令 | 参数 | 返回 |
|---|---|---|
| `hello` | `{token, version}` | `{ok, version, displays}` |
| `displays.list` | — | `{displays:[{id,x,y,w,h,scale,primary}]}` |
| `capture.start` | `{display:"all"|id, maxW, fps, quality}` | `{ok, w, h}` |
| `capture.stop` | — | `{ok}` |
| `input.mouse` | `{action:"move|down|up|wheel", x, y, button, delta}` | `{ok}` |
| `input.key` | `{action:"down|up", vk, scan, extended}` | `{ok}` |
| `input.text` | `{text}` | `{ok}` |
| `cursor.get` | — | `{visible,x,y,shape}` |
| `clipboard.get` | — | `{text}` |
| `clipboard.set` | `{text}` | `{ok}` |
| `vault.put` | `{key, value}` | `{ok}` |
| `vault.get` | `{key}` | `{value|null}` |
| `shutdown` | — | `{ok}` |

事件（Rust → Node）：

- `frame {seq, ts, w, h, jpeg}`：二进制帧，长度前缀；
- `cursor {visible, x, y, shape}`：60 Hz；
- `error {code, message}`；
- `bye`。

约束：

- 辅助进程**不监听任何网络端口**；只通过命名管道接受 Node 命令。
- 启动时 `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`；无控制台窗口。
- 崩溃由 Node 重启（最多 3 次/5 分钟）；管道关闭即退出；不留孤儿进程。
- 编译产物带版本号，Node 启动时校验；不一致提示“辅助进程版本不匹配，请重装插件”。

### 8.4 本机 UI 通道（session.html ↔ Node）

- 控制端后台启动 `127.0.0.1:0` HTTP 服务，随机 32 字节 token。
- `ms.backend.call("session.open", {historyId})` 返回 `{sessionId, baseUrl, token, width, height}`。
- `GET /stream?token=…&sid=…`：`multipart/x-mixed-replace; boundary=msframe`，帧分隔行为 `--msframe`，每帧 `Content-Type: image/jpeg`，`Cache-Control: no-store`。
- `POST /input?token=…&sid=…`：JSON body；为避开 CORS 预检，用 `Content-Type: text/plain`，服务端仍按 JSON 解析。
- `OPTIONS`：`Access-Control-Allow-Origin: *`、`Access-Control-Allow-Headers: *`、`Access-Control-Allow-Methods: GET,POST,OPTIONS`。
- 服务端只接受 `127.0.0.1` 来源；token 错/缺 → 403；断开后立刻销毁 token。
- **M0 必须验证**：sandbox iframe（opaque origin）能否加载 `http://127.0.0.1` 的 MJPEG/发 POST；若被 Chromium 的 Private Network Access 拦住，退回 `ms.ui.openWindow({isolated:false})` 或 JSON-RPC base64 低帧率方案。

---

## 9. 数据结构与协议

### 9.1 `config.json`

```json
{
  "version": 1,
  "device": {
    "id": "uuid",
    "code": "123456789",
    "name": "DESKTOP-8KPFHCH",
    "os": "win32",
    "createdAt": 1764500000000
  },
  "security": {
    "fixed": { "enabled": true, "authKeyRef": "fixed-authkey", "updatedAt": 1764500000000 },
    "temp": { "enabled": true, "length": 8, "rotateMinutes": 30, "rotateOnStart": true },
    "acceptMode": "confirm",
    "requireApproval": true,
    "unattended": false,
    "allowLanOnly": true,
    "maxSessions": 1,
    "allowlist": []
  },
  "trusted": [
    {
      "viewerId": "…",
      "name": "DESKTOP-A",
      "identityPub": "base64…",
      "addedAt": 1764500000000,
      "lastSeenAt": 1764560000000
    }
  ],
  "history": [],
  "audit": []
}
```

临时密码、`authKey` 明文都不进 `config.json`；`authKey` 在 `vault.bin`（DPAPI）。

### 9.2 控制协议消息

| 类型 | 方向 | 关键字段 | 说明 |
|---|---|---|---|
| `HELLO` | S→C | `proto, deviceId, code, name, os, epoch, authKind, accept, nonceA, ephPubA, idPub, sig` | 身份签名，客户端 pin 校验 |
| `AUTH` | C→S | `viewerId, name, nonceV, ephPubV, proof` | HMAC 证明，不发密码 |
| `AUTH_OK` | S→C | `approval, safetyCode, sessionId` | `approval=pending` 时等审批 |
| `AUTH_FAIL` | S→C | `code, epoch, retryAfterMs` | `E_PASSWORD_STALE` / `E_BAD_PASSWORD` 等 |
| `APPROVAL_STATE` | S→C | `state: pending|allowed|denied, timeoutMs` | 控制端显示“等待对方确认” |
| `APPROVAL_REQ` | S→守护条（本机） | `viewerName, viewerId, ip, safetyCode, timeoutMs` | 不经网络；守护条展示 |
| `APPROVAL_RES` | 守护条→S（本机） | `allow, remember` | `remember=true` 写入 trusted |
| `SESSION_START` | C→S | `display, maxW, fps, quality` | |
| `SESSION_READY` | S→C | `w, h, scale, displays` | |
| `FRAME` | S→C | `seq, ts, w, h, jpeg` | 加密二进制 |
| `CURSOR` | S→C | `visible, x, y, shape` | 加密记录，60 Hz |
| `INPUT` | C→S | `kind, action, …` | 加密 JSON |
| `CLIP` | 双向 | `text` | 仅用户点按钮时 |
| `QUALITY` | C→S | `fps, q, maxW` | 自适应 |
| `PING/PONG` | 双向 | `ts` | 5 s 一次；15 s 超时断开 |
| `BYE` | 双向 | `reason` | 主动结束 |
| `ERROR` | 双向 | `code, message` | |

### 9.3 错误码

见 6.4；协议层再加 `E_PROTO`, `E_DECRYPT`, `E_REPLAY`, `E_HELPER`, `E_INTERNAL`。

---

## 10. 首次使用流程（产品视角）

1. 安装插件，安装页会看到 `backend.spawn` 的 critical 提示（“等同于安装并运行一个本机软件”），确认安装。
2. 打开“远控”面板 → 设置设备名 → 设置固定密码（可选但推荐）→ 记下 9 位控制码。
3. 点“开启被控” → 守护条出现（always-on-top），显示控制码 + 临时密码。
4. 对方在同一局域网安装同一插件 → 输入控制码（或从“附近设备”选择）→ 点“立即连接”。
5. 首次连接：双方核对 6 位安全码（可选）→ 被控端守护条弹“允许/拒绝” → 允许。
6. 进入会话窗；可最大化（首版不做真全屏，见 13.3）、调画质、发送剪贴板、断开。
7. 下次：历史列表点“立即连接”；若对方临时密码已轮换 → 弹“密码已变更，请输入新密码”。
8. 被控端随时可在守护条点“停止”，会话立即结束并记审计。

---

## 11. 里程碑与工作量

| 里程碑 | 内容 | 交付物 | 工期（单人） |
|---|---|---|---|
| **M0 技术验证** | Rust 辅助进程最小闭环：GDI 采集 + JPEG + 命名管道 + SendInput；Node 本机 MJPEG；sandbox iframe 访问 127.0.0.1；`.mspp` 带 exe 安装 | `spike/` 原型 + 实测数据 | 3 天 |
| **M1 单机闭环** | 辅助进程完整命令；被控端 TCP 服务 + 控制端客户端；手动 IP 连接；固定密码；会话窗画面与鼠标键盘；断开 | 可在一台机器上“自己连自己”操作记事本 | 7 天 |
| **M2 安全体系** | 控制码/临时密码/epoch；X25519+HMAC+AES-GCM；身份 pin；守护条审批；限流；审计；DPAPI 保险箱 | 两台机器安全连接，错误码完整 | 7 天 |
| **M3 体验完善** | UDP 发现 + 在线状态；历史 + 一键连接 + 临时密码变更提示；断线重连；多屏/DPI；剪贴板文本；工具栏 | 满足 R1–R6 的全部验收 | 7 天 |
| **M4 打包与测试** | `.mspp` 打包（含 exe）、e2e/性能测试、README 安全模型、安装说明、版本校验 | `dist/com.zhuangjie.lan-remote-1.0.0.mspp` | 5 天 |
| 缓冲 | 兼容性/性能/杀软问题 | — | 3–5 天 |

合计约 **32–34 人日（5–6 周）**。

可裁剪的“最小可用”版本（3 周）：只做 M1 + M2 核心 + 单显示器 + 固定/临时密码 + 手动添加 + 历史，不做 UDP 发现、多屏、剪贴板。

工作量拆分：

| 模块 | 人日 |
|---|---|
| 辅助进程采集/编码 | 5 |
| 辅助进程输入/光标/多屏/DPI | 4 |
| 辅助进程管道/DPAPI/剪贴板 | 3 |
| Node 协议/加密/认证 | 5 |
| Node 服务/会话/审批/限流 | 4 |
| Node 发现/历史/状态机 | 3 |
| 三个 UI（主面板/会话/守护条） | 6 |
| 测试/打包/文档 | 4 |
| 合计 | 34（含缓冲） |

---

## 12. 测试与验收

### 12.1 安全测试

- 抓包：密码、画面、输入无明文；GCM 篡改任一字节 → 解密失败。
- 重放：重发旧 `FRAME`/`INPUT` → `E_REPLAY`，连接不受影响。
- 暴力破解：连续错 5 次 → 退避；10 次 → 锁 30 分钟；审计有记录。
- 临时密码轮换：控制端保存的 `authKey` 立即失效；点连接 → `E_PASSWORD_STALE`；输入新密码成功。
- 身份变化：重建被控端密钥 → `E_IDENTITY_CHANGED`；不能静默通过。
- 审批：拒绝/超时/关闭守护条 → 均不能建立会话。
- 并发：同一被控端第二路连接 → `E_DEVICE_BUSY`。

### 12.2 功能验收用例（对应你的原始需求）

| # | 场景 | 期望 |
|---|---|---|
| 1 | A 首次连接 B：输控制码 + 临时密码 | B 守护条弹审批；允许后 A 看到 B 桌面并能操作 |
| 2 | B 设置固定密码，A 用固定密码连接 | 通过；历史记录“固定密码” |
| 3 | A 断开后重开面板 | 历史里出现 B，显示“在线 · 可立即连接” |
| 4 | A 点“立即连接” | 无需再输码/密码（凭据有效时）直接进会话 |
| 5 | B 轮换临时密码，A 点“立即连接” | 提示“对方临时密码已更换，请输入新密码”，不误报“密码错误” |
| 6 | B 关闭主程序 | A 历史 15 s 内变“离线 · 最后在线…”；“立即连接”提示离线 |
| 7 | B 守护条点“停止” | A 会话立即断开；B 审计记录“被控端停止” |
| 8 | A 输错密码 5 次 | 第 5 次后提示退避时间；B 审计有 5 条失败 |
| 9 | 两台机器重启（主程序自启） | 插件后台启动；B 需重新打开守护条才能被控（首版限制） |
| 10 | 双屏 + 150% 缩放 | 画面比例正确；鼠标落点准确；可切换屏幕 |
| 11 | 中文输入 | 拼音经对方输入法组词；或“发送文本”粘贴成功 |
| 12 | 拔网线 10 s 再插回 | 会话在 15 s 内断开；提示重连；不无限重试 |

### 12.3 兼容性矩阵

- Windows 10 22H2 / Windows 11 23H2 / Windows 11 24H2+。
- 100% / 125% / 150% / 200% DPI。
- 单屏 / 双屏（横排、竖排、不同缩放）。
- 有线 / 5GHz Wi-Fi / 2.4GHz Wi-Fi（弱网降级）。
- 无组播（AP 隔离）→ 手动 IP。
- 普通窗口 / 管理员窗口（预期：管理员窗口不可控，UI 要说明）。
- 锁屏 / UAC（预期：黑屏或不可操作，UI 要说明）。

### 12.4 性能测试

- 720p@20fps、1080p@15fps 连续 30 分钟：fps、P95 延迟、CPU、内存、带宽。
- 静止画面：帧率降到 0–2 fps，CPU 接近 0。
- 4K 屏：降到 720p 后仍满足 20 fps。
- 8 小时挂机：内存无持续增长（辅助进程与 Node 各自 RSS 曲线）。

### 12.5 为什么临时密码默认 8 位（而不是 6 位）

- 6 位纯数字只有 `10^6` 种组合；攻击者只要抓到一次握手，就能离线用 scrypt 逐个验证——单机数分钟到数十分钟，GPU 更快，6 位不足以抵抗。
- 8 位、32 字符集（`2–9 + A–Z`，去掉 `I/L/O/U`）有 `32^8 ≈ 1.1×10^12` 种组合；在同样的 scrypt 成本下，离线枚举不可行。
- 代价只是多输两位；可用复制/粘贴缓解（扫码配对放二期）。
- 若你坚持 6 位，必须加限制：只允许“可信设备 + 固定密码”模式使用，临时密码 TTL 缩到 5 分钟并严格限流；否则不建议。

---

## 13. 风险、限制与待评审决策

### 13.1 风险表

| 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|
| 未签名 exe 被 SmartScreen/AV 拦截 | 中 | 安装失败/被隔离 | 代码签名（后期）；开源辅助进程源码；安装说明；不做壳/混淆 |
| 插件市场对 `.mspp` 内含 exe 的审核/签名政策未确认 | 中 | 无法上架 | 已按官方托管归档上架，市场构建可正常解析；平台仍不做逐包签名，完整性由索引签名 + sha256 保证 |
| 隐藏进程 + 键鼠注入被 EDR 判定为远控木马 | 中 | 企业环境不可用 | 明确用户授权、可见守护条、无持久化、无隐藏模式；提供哈希与源码 |
| sandbox iframe 访问 127.0.0.1 被拦 | 中 | 画面通道不可用 | M0 验证；备选 legacy 窗口 / JSON-RPC 低帧率 |
| 主程序退出即离线 | 高 | 不能 7×24 被控 | 明确文档；主程序默认开机自启；后续可做 Windows 服务（平台级） |
| 守护条未自动恢复 | 高 | 重启后需手动开 | 首版文档说明；平台可加 `statusWindow` 自动恢复（见 13.3） |
| UAC/锁屏不可控 | 高 | 部分场景失败 | UI 明确提示；不做虚假承诺；后续可评估提权 helper/服务 |
| 杀软拦截命名管道/全局钩子 | 低-中 | 启动失败 | 不用全局钩子；命名管道 ACL；错误可见 |
| JPEG 带宽在 2.4G Wi-Fi 不够 | 中 | 卡顿 | 自适应降档；默认 720p |
| 多显示器/DPI 坐标错位 | 中 | 点不准 | 纯函数单测 + 真机矩阵 |
| 单会话窗口限制 | 低 | 不能同时看两台 | 首版一次一个会话；后续多窗口需宿主支持 key |
| 临时密码 8 位 vs 6 位用户不习惯 | 低 | 体验 | 可配置 6 位，但默认 8 位并提示风险 |

### 13.2 已知限制（必须写进 README）

- 仅 Windows；被控端需 Node（插件平台既有要求）与主程序运行。
- 不能控制 UAC 安全桌面、锁屏/登录界面、部分 DRM/独占全屏。
- 不能发送 `Ctrl+Alt+Del`；`Win+L` 默认拦截。
- 管理员权限窗口：非提权进程无法注入（UIPI）。
- 插件后台及其辅助进程拥有当前用户权限（可读写剪贴板/文件/网络）；`backend.spawn` 是唯一闸门，安装需信任。
- 会话不录制、不上传；审计仅本机保留 200 条。
- 局域网发现依赖组播/广播；AP 隔离时手动 IP。

### 13.3 平台侧可选小改动（不改也能做首版）

| 改动 | 价值 | 估算 |
|---|---|---|
| `plugin_open_window` 增加 `decorations:false`、`skipTaskbar`、`minSize`、`fullscreen`、`key` | 守护条更像“悬浮条”；会话窗可全屏；同 entry 可开多会话 | 0.5–1 天 |
| `contributes.statusWindow`（后台常驻插件在应用启动时自动打开一个声明窗口） | 重启后守护条自动恢复，解决 G4 | 1–2 天 |
| 清单增加 `native.capabilities`（声明辅助进程会读写剪贴板/注入输入/采集屏幕） | 安装页透明展示，弥补 `backend.spawn` 文案过粗 | 0.5–1 天 |
| 新增 `remote.control` 权限（仅展示/审计，能力仍在插件） | 用户能一眼看到“远控”授权 | 0.5 天 |

建议：首版不改宿主；如果目标用户要求“重启后无需手动开守护条也能被控”，优先做第 2 项。

### 13.4 待评审决策

| # | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | 技术路线 | A 纯脚本 / B 自带 Rust 辅助 / C 宿主原生 | **B** |
| D2 | 临时密码长度 | 6 位纯数字（兼容主流习惯） / 8 位字母数字 | **8 位**；可配置 6 位但默认 8 位 |
| D3 | 固定密码是否免审批 | 永远要审批 / 仅信任设备免审批 / 全部免审批 | **仅信任设备免审批**；默认仍要审批 |
| D4 | 首版视频 | JPEG/MJPEG 720p / H.264 1080p | **JPEG/MJPEG**，H.264 放二期 |
| D5 | 守护条形态 | always-on-top 小窗 / 宿主托盘集成 | **小窗**（首版不改宿主） |
| D6 | 是否做平台小改动 | 不改 / 做 statusWindow / 做 native.capabilities | 先不改；有明确需求再做 |
| D7 | 跨平台 | 仅 Windows / 加 macOS | **仅 Windows** |
| D8 | 凭据保存 | 存明文密码 / 存 scrypt authKey | **authKey**（DPAPI 加密） |

---

## 14. 附录：M0 技术验证清单（3 天）

必须先验证这 6 件事，任何一件失败都要调整方案，不要直接进入 M1：

1. **辅助进程采集**：Rust + `windows` crate，GDI `BitBlt` 抓 1920×1080，`jpeg-encoder` q60；记录 capture/encode 各多少 ms，能否稳定 20 fps。
2. **输入注入**：`SendInput` 鼠标绝对坐标（双屏 + 150% DPI）与键盘扫描码；在记事本/浏览器/Excel 中验证；管理员窗口预期失败。
3. **命名管道吞吐**：Node ↔ Rust 传 720p JPEG 20 fps（约 1.5 MB/s）不阻塞、不丢帧、CPU 可接受。
4. **本机 MJPEG**：Node 起 127.0.0.1 HTTP，`<img>` 连续播放 30 分钟；测量端到端延迟（采集时间戳 → 页面 `onload`）。
5. **sandbox iframe 访问 127.0.0.1**：在真实插件隔离窗口里加载 MJPEG + POST；若被 PNA/CORS 拦，验证 `isolated:false` 或 JSON-RPC 回退。
6. **打包与安装**：`.mspp` 带 `backend/bin/*.exe` 安装后能启动；确认杀死主程序后辅助进程随之退出（Job Object）；确认 Windows 防火墙弹窗归属（node.exe / 辅助 exe）。

M0 通过标准：

- 720p ≥ 20 fps，CPU ≤ 20%，端到端 ≤ 150 ms；
- 鼠标落点误差 ≤ 2 px（150% DPI 双屏）；
- 连续 10 分钟无崩溃、无孤儿进程；
- `.mspp` 可安装、可卸载、可重装。

---

## 15. 参考实现与可复用代码

- `plugins/com.zhuangjie.lan-transfer/backend/discovery.mjs`：UDP 组播 + 逐网卡广播 + 心跳过期。
- `plugins/com.zhuangjie.lan-transfer/backend/crypto.mjs`：scrypt 派生、HKDF、AES-GCM 分块、HMAC 请求签名。
- `plugins/com.zhuangjie.lan-transfer/backend/config.mjs`：配置/历史原子写、0600 权限。
- `plugins/com.zhuangjie.lan-transfer/backend/index.mjs`：stdio JSON-RPC、通知、init/deactivate 生命周期。
- `src-tauri/src/mouse_gesture.rs:887-915`：`SendInput` 的 Rust 调用范例。
- `src-tauri/src/screenshot.rs:95-190`：GDI `BitBlt` 抓屏与 DPI/虚拟屏幕处理范例。
- `src-tauri/src/plugin_host.rs:1863-1930`：插件独立窗口参数与限制。

