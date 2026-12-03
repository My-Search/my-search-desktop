/**
 * 远端落点解析：把远控画面里的归一化坐标换成「那个位置下面是什么文件夹」。
 *
 * 拖拽场景里查看器只说“我松手在 62%,48%”，被控端要知道该往哪儿写。
 * Node 没有窗口 API，这里借用系统自带的 Shell.Application（COM）：
 * 枚举资源管理器窗口，命中包含该点的窗口，取它的当前文件夹。
 * 找到就返回绝对路径，找不到（桌面/别的程序/权限不足）返回空——
 * 调用方再回落到默认接收目录或让用户选。
 */
import { execFile } from "node:child_process";

const SCRIPT = (x, y) => `
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$x = ${x}
$y = ${y}
$dir = ''
$win = ''
$sub = ''
$shell = New-Object -ComObject Shell.Application
foreach ($w in @($shell.Windows())) {
  $l = 0; $t = 0; $wd = 0; $ht = 0
  try { $l = [int]$w.Left; $t = [int]$w.Top; $wd = [int]$w.Width; $ht = [int]$w.Height } catch { continue }
  if ($wd -le 0 -or $ht -le 0) { continue }
  if ($x -lt $l -or $x -gt ($l + $wd) -or $y -lt $t -or $y -gt ($t + $ht)) { continue }
  $p = ''
  try { $p = [string]$w.Document.Folder.Self.Path } catch { $p = '' }
  if ($p) { $dir = $p; try { $win = [string]$w.LocationName } catch { $win = '' } }
}
# 光标正压着某个文件夹图标时，按 UI Automation 读它的名字，拼成子目录。
# 拿不到/不是文件夹就忽略，回落到窗口当前目录。
if ($dir) {
  try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $pt = New-Object System.Windows.Point([double]$x, [double]$y)
    $el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
    if ($el) {
      $ct = [string]$el.Current.ControlType.ProgrammaticName
      $nm = [string]$el.Current.Name
      if ($nm -and ($ct -eq 'ControlType.ListItem' -or $ct -eq 'ControlType.TreeItem')) {
        $cand = Join-Path $dir $nm
        if (Test-Path -LiteralPath $cand -PathType Container) { $sub = $nm; $dir = $cand }
      }
    }
  } catch {}
}
if ($dir) {
  [pscustomobject]@{ ok = $true; dir = $dir; window = $win; sub = $sub } | ConvertTo-Json -Compress
} else {
  '{"ok":false,"dir":""}'
}
`;

/**
 * @param {number} nx 0..1
 * @param {number} ny 0..1
 * @param {{x:number,y:number,w:number,h:number}} display 被控端当前采集的显示器（物理像素）
 */
export function dropDirAt(nx, ny, display) {
  const dx = Number(display && display.x) || 0;
  const dy = Number(display && display.y) || 0;
  const dw = Number(display && display.w) || 0;
  const dh = Number(display && display.h) || 0;
  if (!dw || !dh) return Promise.resolve({ ok: false, dir: "", x: 0, y: 0 });
  const x = Math.round(dx + Math.max(0, Math.min(1, Number(nx) || 0)) * dw);
  const y = Math.round(dy + Math.max(0, Math.min(1, Number(ny) || 0)) * dh);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT(x, y)],
      { windowsHide: true, timeout: 8000, maxBuffer: 256 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, dir: "", x, y, message: "落点解析超时" });
          return;
        }
        const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean);
        const last = lines.length ? lines[lines.length - 1] : "";
        try {
          const j = JSON.parse(last);
          resolve({
            ok: j && j.ok === true,
            dir: String((j && j.dir) || ""),
            window: String((j && j.window) || ""),
            sub: String((j && j.sub) || ""),
            x,
            y,
            message: j && j.ok === true ? "" : "落点不在资源管理器窗口里",
          });
        } catch {
          resolve({ ok: false, dir: "", x, y, message: "落点解析没有输出" });
        }
      }
    );
  });
}
