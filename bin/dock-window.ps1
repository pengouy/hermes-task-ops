# Dock the Task Ops window(s) to a screen corner, optionally always-on-top.
# NOTE: ASCII only on purpose. Windows PowerShell 5.1 reads .ps1 as ANSI when there is no BOM,
#       so non-ASCII characters here would corrupt string literals and break parsing.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File dock-window.ps1 `
#     -Title "TAST OPS" -W 460 -H 700 -Corner bottom-right -Margin 12 -Topmost 1

param(
  [string]$Title = "TAST OPS",
  [string]$AltTitle = "",
  [string]$Mode = "maximized",     # maximized | corner | probe | focus
  [int]$W = 460,
  [int]$H = 700,
  [string]$Corner = "bottom-right",
  [int]$Margin = 12,
  [int]$Topmost = 0,
  [int]$Settle = 1,
  [int]$Retries = 24
)

# Mode "probe" and "focus" must answer immediately: the caller is deciding
# whether to spawn a browser, and a 6-second retry loop would defeat the point.
if ($Mode -eq "probe" -or $Mode -eq "focus" -or $Mode -eq "dedupe") { $Retries = 1 }

$ErrorActionPreference = "SilentlyContinue"

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class TvWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  // Enumerate EVERY top-level window, not just each process's MainWindowHandle:
  // Edge hosts several app windows in one process, and MainWindowTitle only
  // reports one of them - that is how duplicate HUD windows used to pile up.
  public static IntPtr[] FindByTitle(string title, string altTitle) {
    List<IntPtr> list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      if (GetParent(h) != IntPtr.Zero) return true;
      StringBuilder sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      string text = sb.ToString();
      bool hit = text.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0;
      if (!hit && !String.IsNullOrEmpty(altTitle)) {
        hit = text.IndexOf(altTitle, StringComparison.OrdinalIgnoreCase) >= 0;
      }
      if (hit) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }

  public static void Close(IntPtr h) {
    PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);   // WM_CLOSE
  }
}
"@

[void][TvWin]::SetProcessDPIAware()
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Browser --window-size uses logical pixels, SetWindowPos uses physical pixels.
$g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
$scale = 1.0
if ($g) { $scale = $g.DpiX / 96.0 }
if ($scale -le 0) { $scale = 1.0 }

$pw = [int][Math]::Round($W * $scale)
$ph = [int][Math]::Round($H * $scale)
$pm = [int][Math]::Round($Margin * $scale)

$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea

switch ($Corner) {
  "bottom-left" { $x = $wa.X + $pm;                   $y = $wa.Y + $wa.Height - $ph - $pm }
  "top-right"   { $x = $wa.X + $wa.Width - $pw - $pm; $y = $wa.Y + $pm }
  "top-left"    { $x = $wa.X + $pm;                   $y = $wa.Y + $pm }
  default       { $x = $wa.X + $wa.Width - $pw - $pm; $y = $wa.Y + $wa.Height - $ph - $pm }
}

function Get-Targets {
  # Every top-level window whose title contains $Title (one Edge process can
  # host several such windows; see TvWin.FindByTitle).
  return @([TvWin]::FindByTitle($Title, $AltTitle))
}

# The window may not exist yet right after launching the browser.
$handles = @()
for ($i = 0; $i -lt $Retries; $i++) {
  $handles = @(Get-Targets)
  if ($handles.Count -gt 0) { break }
  Start-Sleep -Milliseconds 250
}

if ($handles.Count -eq 0) {
  Write-Output "window-not-found"
  exit 1
}

# probe: just report how many board windows exist, change nothing.
if ($Mode -eq "probe") {
  Write-Output "found=$($handles.Count)"
  exit 0
}

# dedupe: keep exactly one window, close the extras.
if ($Mode -eq "dedupe") {
  for ($i = 1; $i -lt $handles.Count; $i++) { [void][TvWin]::Close($handles[$i]) }
  Write-Output "kept=1 closed=$([Math]::Max(0, $handles.Count - 1))"
  exit 0
}

# focus: bring the existing window to the user instead of opening another one.
if ($Mode -eq "focus") {
  $SW_RESTORE_F = 9
  foreach ($h in $handles) {
    if (-not [TvWin]::IsZoomed($h)) { [void][TvWin]::ShowWindow($h, $SW_RESTORE_F) }
    [void][TvWin]::SetForegroundWindow($h)
  }
  Write-Output "focused=$($handles.Count)"
  exit 0
}

$after = [IntPtr](-2)                            # HWND_NOTOPMOST
if ($Topmost -eq 1) { $after = [IntPtr](-1) }    # HWND_TOPMOST
$SWP_SHOWWINDOW = 0x0040
$SWP_NOMOVE     = 0x0002
$SWP_NOSIZE     = 0x0001
$SW_RESTORE   = 9
$SW_MAXIMIZE  = 3

function Place($h) {
  if ($Mode -eq "maximized") {
    # Set Z-order only; move and size are handled separately, then maximize
    [void][TvWin]::SetWindowPos($h, $after, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_SHOWWINDOW)
    if (-not [TvWin]::IsZoomed($h)) { [void][TvWin]::ShowWindow($h, $SW_MAXIMIZE) }
  } else {
    # A maximized window ignores move/size; restore it first
    if ([TvWin]::IsZoomed($h)) { [void][TvWin]::ShowWindow($h, $SW_RESTORE); Start-Sleep -Milliseconds 120 }
    [void][TvWin]::SetWindowPos($h, $after, $x, $y, $pw, $ph, $SWP_SHOWWINDOW)
  }
}

# Chromium restores its own saved window bounds asynchronously for a while after
# startup, which silently undoes a single placement. Re-apply over a few seconds.
$delays = if ($Settle -eq 0) { @(0) } else { @(0, 500, 900, 1400, 2200) }
foreach ($d in $delays) {
  if ($d -gt 0) { Start-Sleep -Milliseconds $d }
  foreach ($h in @(Get-Targets)) { Place $h }
}

if ($Mode -eq "maximized") {
  Write-Output "maximized topmost=$Topmost windows=$($handles.Count)"
} else {
  Write-Output "docked $x,$y ${pw}x${ph} scale=$scale topmost=$Topmost windows=$($handles.Count)"
}
