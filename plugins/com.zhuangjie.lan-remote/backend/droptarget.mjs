/**
 * 远端落点解析：把远控画面里的归一化坐标换成「那个位置下面是什么」。
 *
 * 两个用途：
 *   1. 拖文件进远端（本机 → 远端）：只说“我松手在 62%,48%”，要知道该往哪个目录写；
 *      命中文件夹子项就用子文件夹 B，否则用窗口当前目录 A。
 *   2. 从远端把文件拖回来（远端 → 本机）：要知道按下点下面那个文件的完整路径。
 *
 * 这里借用系统自带的 Shell.Application（COM）枚举资源管理器窗口找到候选目录，
 * 再用 UI Automation 枚举该窗口的列表项、按矩形命中光标下的条目。
 *
 * 为什么不用 AutomationElement.FromPoint：它取的是屏幕最顶层的元素，
 * 只要有任何窗口（包括别的程序、或另一个资源管理器窗口）压在目标窗口上，
 * 就会读到别人的元素，表现为“明明 hover 在 B 上却存到了 A”。
 * 按候选窗口自己的 UI 树做矩形命中，不受遮挡顺序影响。
 */
import { execFile } from "node:child_process";

const SCRIPT = (mode, x, y) => `
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$x = ${x}
$y = ${y}
$wantItem = ${mode === "item" ? "$true" : "$false"}
$dir = ''
$win = ''
$sub = ''
$item = ''
$isDir = $false
$shell = New-Object -ComObject Shell.Application

function Test-Point($r) {
  if (-not $r) { return $false }
  if ($r.Width -le 0 -or $r.Height -le 0) { return $false }
  # 图标/文字边缘留 2px 容差，避免“差一像素”判不中。
  return ($x -ge ($r.X - 2) -and $x -le ($r.X + $r.Width + 2) -and $y -ge ($r.Y - 2) -and $y -le ($r.Y + $r.Height + 2))
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

foreach ($w in @($shell.Windows())) {
  $l = 0; $t = 0; $wd = 0; $ht = 0
  try { $l = [int]$w.Left; $t = [int]$w.Top; $wd = [int]$w.Width; $ht = [int]$w.Height } catch { continue }
  if ($wd -le 0 -or $ht -le 0) { continue }
  if ($x -lt $l -or $x -gt ($l + $wd) -or $y -lt $t -or $y -gt ($t + $ht)) { continue }
  $p = ''
  try { $p = [string]$w.Document.Folder.Self.Path } catch { $p = '' }
  if (-not $p) { continue }
  if (-not $dir) { $dir = $p; try { $win = [string]$w.LocationName } catch { $win = '' } }

  # 光标压着的条目：按这个窗口自己的 UI 树做矩形命中（List / Tree / Data 项）。
  $hwnd = 0
  try { $hwnd = [int64]$w.HWND } catch { $hwnd = 0 }
  if ($hwnd -eq 0) { continue }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  } catch { continue }
  if (-not $root) { continue }
  foreach ($ct in @('ListItem', 'DataItem', 'TreeItem')) {
    if ($item -or $sub) { break }
    try {
      $cond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::$ct)
      $items = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      foreach ($it in $items) {
        $r = $null
        try { $r = $it.Current.BoundingRectangle } catch { $r = $null }
        if (-not (Test-Point $r)) { continue }
        $nm = ''
        try { $nm = [string]$it.Current.Name } catch { $nm = '' }
        if (-not $nm -or $nm -match '[\\\\/:*?"<>|]') { continue }
        $cand = Join-Path $p $nm
        if ($wantItem) {
          if (Test-Path -LiteralPath $cand) {
            $item = $cand
            $isDir = (Test-Path -LiteralPath $cand -PathType Container)
            $dir = $p
            break
          }
        } else {
          if (Test-Path -LiteralPath $cand -PathType Container) {
            $sub = $nm
            $dir = $cand
            break
          }
        }
      }
    } catch { }
  }
  if ($item -or $sub) { break }
}

if ($wantItem) {
  if ($item) {
    [pscustomobject]@{ ok = $true; path = $item; isDir = $isDir; window = $win; dir = $dir } | ConvertTo-Json -Compress
  } else {
    '{"ok":false,"path":""}'
  }
} elseif ($dir) {
  [pscustomobject]@{ ok = $true; dir = $dir; window = $win; sub = $sub } | ConvertTo-Json -Compress
} else {
  '{"ok":false,"dir":""}'
}
`;

function runScript(mode, nx, ny, display, timeoutMs) {  const dx = Number(display && display.x) || 0;
  const dy = Number(display && display.y) || 0;
  const dw = Number(display && display.w) || 0;
  const dh = Number(display && display.h) || 0;
  if (!dw || !dh) return Promise.resolve({ ok: false });
  const x = Math.round(dx + Math.max(0, Math.min(1, Number(nx) || 0)) * dw);
  const y = Math.round(dy + Math.max(0, Math.min(1, Number(ny) || 0)) * dh);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT(mode, x, y)],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, x, y, message: "落点解析超时" });
          return;
        }
        const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean);
        const last = lines.length ? lines[lines.length - 1] : "";
        try {
          resolve({ ...JSON.parse(last), x, y });
        } catch {
          resolve({ ok: false, x, y, message: "落点解析没有输出" });
        }
      }
    );
  });
}

/**
 * 拖拽保存目录：光标压在文件夹图标上就返回该子目录，否则返回窗口当前目录。
 * @param {number} nx 0..1
 * @param {number} ny 0..1
 * @param {{x:number,y:number,w:number,h:number}} display 被控端当前采集的显示器（物理像素）
 */
export async function dropDirAt(nx, ny, display) {
  const r = await runScript("dir", nx, ny, display, 9000);
  return {
    ok: r.ok === true,
    dir: String(r.dir || ""),
    window: String(r.window || ""),
    sub: String(r.sub || ""),
    x: r.x || 0,
    y: r.y || 0,
    message: r.ok === true ? "" : r.message || "落点不在资源管理器窗口里",
  };
}

/**
 * 取回文件：光标下面那个条目的完整路径（文件或文件夹）。
 * 用于“从远端画面把文件拖回本机”。
 */
export async function itemAt(nx, ny, display) {
  const r = await runScript("item", nx, ny, display, 9000);
  return {
    ok: r.ok === true,
    path: String(r.path || ""),
    isDir: r.isDir === true,
    window: String(r.window || ""),
    dir: String(r.dir || ""),
    x: r.x || 0,
    y: r.y || 0,
    message: r.ok === true ? "" : r.message || "光标下面不是资源管理器里的文件",
  };
}

/* ---------- 查看器本机：按屏幕坐标找落点 ---------- */

const SCREEN_SCRIPT = (x, y) => `
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$x = ${x}
$y = ${y}
$dir = ''
$win = ''
$sub = ''
$desktop = $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WT {
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public struct POINT { public int X; public int Y; }
}
"@
function ClassOf($h) {
  $sb = New-Object System.Text.StringBuilder 256
  [WT]::GetClassName($h, $sb, 256) | Out-Null
  return $sb.ToString()
}
function TitleOf($h) {
  $sb = New-Object System.Text.StringBuilder 512
  [WT]::GetWindowText($h, $sb, 512) | Out-Null
  return $sb.ToString()
}
function Test-Point($r) {
  if (-not $r) { return $false }
  if ($r.Width -le 0 -or $r.Height -le 0) { return $false }
  return ($x -ge ($r.X - 2) -and $x -le ($r.X + $r.Width + 2) -and $y -ge ($r.Y - 2) -and $y -le ($r.Y + $r.Height + 2))
}

# 先看光标处最顶层的窗口是谁：只有它本身是资源管理器窗口（或桌面）才算数，
# 不能因为某个资源管理器窗口恰好铺满屏幕、被别的窗口压着就把文件丢进去。
$pt = New-Object WT+POINT
$pt.X = $x
$pt.Y = $y
$top = [WT]::WindowFromPoint($pt)
$rootH = [WT]::GetAncestor($top, 2)
$rootCls = ClassOf $rootH
$topCls = ClassOf $top

if ($rootCls -eq 'Progman' -or $rootCls -eq 'WorkerW' -or
    $topCls -eq 'Progman' -or $topCls -eq 'WorkerW' -or
    $topCls -eq 'SHELLDLL_DefView') {
  $desktop = $true
  $dir = [Environment]::GetFolderPath('Desktop')
  $win = '桌面'
} else {
  $shell = New-Object -ComObject Shell.Application
  $title = TitleOf $rootH
  $pick = $null
  # Windows 11 的多标签资源管理器：多个标签共享同一个 HWND，用窗口标题对上当前标签。
  foreach ($w in @($shell.Windows())) {
    $hwnd = 0
    try { $hwnd = [int64]$w.HWND } catch { $hwnd = 0 }
    if ($hwnd -eq 0 -or $hwnd -ne [int64]$rootH) { continue }
    if (-not $pick) { $pick = $w }
    $ln = ''
    try { $ln = [string]$w.LocationName } catch { $ln = '' }
    if ($ln -and $title -and ($title -eq $ln -or $title.StartsWith($ln))) { $pick = $w; break }
  }
  if ($pick) {
    $p = ''
    try { $p = [string]$pick.Document.Folder.Self.Path } catch { $p = '' }
    if ($p) {
      $dir = $p
      try { $win = [string]$pick.LocationName } catch { $win = '' }
      try { $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][int64]$pick.HWND) } catch { $root = $null }
      if ($root) {
        foreach ($ct in @('ListItem', 'DataItem', 'TreeItem')) {
          if ($sub) { break }
          try {
            $cond = New-Object System.Windows.Automation.PropertyCondition(
              [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
              [System.Windows.Automation.ControlType]::$ct)
            foreach ($it in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
              $r = $null
              try { $r = $it.Current.BoundingRectangle } catch { $r = $null }
              if (-not (Test-Point $r)) { continue }
              $nm = ''
              try { $nm = [string]$it.Current.Name } catch { $nm = '' }
              if (-not $nm -or $nm -match '[\\\\/:*?"<>|]') { continue }
              $cand = Join-Path $p $nm
              if (Test-Path -LiteralPath $cand -PathType Container) { $sub = $nm; $dir = $cand; break }
            }
          } catch { }
        }
      }
    }
  }
}

[pscustomobject]@{ ok = [bool]$dir; dir = $dir; window = $win; sub = $sub; desktop = $desktop } | ConvertTo-Json -Compress
`;

/**
 * 本机落点：屏幕物理坐标下面是哪个文件夹。
 * 资源管理器窗口里优先取“光标压着的子文件夹”，否则取该窗口当前目录；桌面返回桌面目录。
 * @param {number} x 屏幕物理像素
 * @param {number} y 屏幕物理像素
 */
export async function dropDirAtScreen(x, y) {
  const px = Math.round(Number(x) || 0);
  const py = Math.round(Number(y) || 0);
  const r = await new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCREEN_SCRIPT(px, py)],
      { windowsHide: true, timeout: 9000, maxBuffer: 256 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, message: "落点解析超时" });
          return;
        }
        const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean);
        const last = lines.length ? lines[lines.length - 1] : "";
        try {
          resolve({ ...JSON.parse(last), x: px, y: py });
        } catch {
          resolve({ ok: false, message: "落点解析没有输出" });
        }
      }
    );
  });
  return {
    ok: r.ok === true && Boolean(r.dir),
    dir: String(r.dir || ""),
    window: String(r.window || ""),
    sub: String(r.sub || ""),
    desktop: r.desktop === true,
    x: px,
    y: py,
    message: r.ok === true ? "" : r.message || "光标下不是资源管理器窗口或桌面",
  };
}
