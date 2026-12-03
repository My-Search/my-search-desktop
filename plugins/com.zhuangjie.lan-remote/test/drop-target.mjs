/**
 * 落点解析回归（真实资源管理器窗口，非 mock）。
 *
 * 复现用户报的问题：资源管理器在 A 目录，把文件拖到 A 下 B 子目录上松手，
 * 期望存进 B，实际存进了 A。
 *
 * 断言两件事：
 *   1. dropDirAt(悬停在 B 图标上) → dir 是 A\B（而不是 A）；
 *   2. itemAt(悬停在文件 c.txt 上) → path 是 A\c.txt，用来做“拖回本机”。
 *
 * 会短暂打开一个资源管理器窗口，结束时关掉；不影响已有窗口。
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { dropDirAt, itemAt } from "../backend/droptarget.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const A = path.join(root, "test/.tmp-drop-a");
const B = path.join(A, "B 子目录");

rmSync(A, { recursive: true, force: true });
mkdirSync(B, { recursive: true });
writeFileSync(path.join(A, "c.txt"), "drop target test");

const PS = `
$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$target = '${A.replace(/'/g, "''")}'
$shell = New-Object -ComObject Shell.Application
foreach ($w in @($shell.Windows())) {
  $p = ''
  try { $p = [string]$w.Document.Folder.Self.Path } catch { $p = '' }
  if ($p -ne $target) { continue }
  try { $w.Visible = $true } catch {}
  $hwnd = [int64]$w.HWND
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  if (-not $root) { continue }
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::ListItem)
  $items = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  foreach ($it in $items) {
    $r = $it.Current.BoundingRectangle
    if ($r.Width -le 0) { continue }
    [pscustomobject]@{
      name = [string]$it.Current.Name
      cx = [int]($r.X + $r.Width / 2)
      cy = [int]($r.Y + $r.Height / 2)
      left = [int]$w.Left; top = [int]$w.Top; width = [int]$w.Width; height = [int]$w.Height
      sw = [int]$b.Width; sh = [int]$b.Height
    } | ConvertTo-Json -Compress
  }
}
`;

function probe() {
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS], {
    encoding: "utf8",
    timeout: 15000,
  });
  return out
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitItems(timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const items = probe();
    if (items.some((i) => i.name === "B 子目录") && items.some((i) => i.name === "c.txt")) return items;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("资源管理器窗口里没有等到测试条目（可能被最小化或窗口未打开）");
}

let exitCode = 0;
let launched = false;
try {
  if (!existsSync(A)) throw new Error("测试目录创建失败");
  // 已存在同目录窗口就复用，否则新开一个。
  let items = probe();
  if (!items.some((i) => i.name === "B 子目录")) {
    // explorer.exe 自己会返回 1，不能当失败看；只要窗口起来就行。
    spawn("explorer.exe", [A], { detached: true, stdio: "ignore" }).unref();
    launched = true;
    items = await waitItems();
  }

  const win = items[0];
  const display = { x: 0, y: 0, w: win.sw || 1920, h: win.sh || 1080 };
  const sub = items.find((i) => i.name === "B 子目录");
  const file = items.find((i) => i.name === "c.txt");

  const hoverDir = await dropDirAt(sub.cx / display.w, sub.cy / display.h, display);
  if (!hoverDir.ok || path.normalize(hoverDir.dir) !== path.normalize(B) || hoverDir.sub !== "B 子目录") {
    throw new Error("悬停在子文件夹上没有命中子目录: " + JSON.stringify(hoverDir));
  }
  console.log("PASS 悬停子文件夹命中", hoverDir.dir);

  const blank = await dropDirAt((win.left + 24) / display.w, (win.top + 90) / display.h, display);
  if (!blank.ok || path.normalize(blank.dir) !== path.normalize(A) || blank.sub) {
    throw new Error("空白处没有回落到窗口目录: " + JSON.stringify(blank));
  }
  console.log("PASS 空白处回落当前目录", blank.dir);

  const picked = await itemAt(file.cx / display.w, file.cy / display.h, display);
  if (!picked.ok || path.normalize(picked.path) !== path.normalize(path.join(A, "c.txt")) || picked.isDir) {
    throw new Error("光标取件没有命中文件: " + JSON.stringify(picked));
  }
  console.log("PASS 光标取件命中文件", picked.path);
} catch (e) {
  console.error("FAIL", e?.message || e);
  exitCode = 1;
} finally {
  if (launched) {
    try {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `$s = New-Object -ComObject Shell.Application; foreach ($w in @($s.Windows())) { try { if ([string]$w.Document.Folder.Self.Path -eq '${A.replace(/'/g, "''")}') { $w.Quit() } } catch {} }`,
        ],
        { timeout: 10000 }
      );
    } catch {
      /* ignore */
    }
  }
  rmSync(A, { recursive: true, force: true });
  process.exit(exitCode);
}
