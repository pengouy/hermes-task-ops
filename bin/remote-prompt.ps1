param(
  [Parameter(Mandatory=$true)][string]$RequestId,
  [string]$Device = '手机端',
  [string]$Ip = '',
  [string]$BaseUrl = 'http://127.0.0.1:7318',
  [int]$Seconds = 60
)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class HermesTopWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@
[System.Windows.Forms.Application]::EnableVisualStyles()
$deadline = (Get-Date).AddSeconds($Seconds)
$script:action = 'deny'
$script:closingByTimer = $false
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Hermes助手 · 远程控制请求'
$form.ClientSize = New-Object System.Drawing.Size(392, 210)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.ShowInTaskbar = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(8, 22, 34)
$form.ForeColor = [System.Drawing.Color]::White
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

$title = New-Object System.Windows.Forms.Label
$title.Text = '远程控制请求'
$title.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 15, [System.Drawing.FontStyle]::Bold)
$title.ForeColor = [System.Drawing.Color]::FromArgb(57, 208, 255)
$title.AutoSize = $true
$title.Location = New-Object System.Drawing.Point(24, 18)
$form.Controls.Add($title)

$dev = New-Object System.Windows.Forms.Label
$dev.Text = [string]$Device
$dev.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 13, [System.Drawing.FontStyle]::Bold)
$dev.AutoSize = $false
$dev.Size = New-Object System.Drawing.Size(344, 30)
$dev.Location = New-Object System.Drawing.Point(24, 60)
$form.Controls.Add($dev)

$iptxt = New-Object System.Windows.Forms.Label
$iptxt.Text = if ($Ip) { '来源地址：' + $Ip } else { '来源地址：手机端已登录设备' }
$iptxt.ForeColor = [System.Drawing.Color]::FromArgb(159, 196, 216)
$iptxt.AutoSize = $false
$iptxt.Size = New-Object System.Drawing.Size(344, 22)
$iptxt.Location = New-Object System.Drawing.Point(24, 92)
$form.Controls.Add($iptxt)

$cnt = New-Object System.Windows.Forms.Label
$cnt.ForeColor = [System.Drawing.Color]::FromArgb(255, 200, 90)
$cnt.AutoSize = $false
$cnt.Size = New-Object System.Drawing.Size(344, 22)
$cnt.Location = New-Object System.Drawing.Point(24, 118)
$form.Controls.Add($cnt)

$allow = New-Object System.Windows.Forms.Button
$allow.Text = '允许远程控制'
$allow.FlatStyle = 'Flat'
$allow.BackColor = [System.Drawing.Color]::FromArgb(24, 92, 72)
$allow.ForeColor = [System.Drawing.Color]::FromArgb(210, 255, 236)
$allow.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10, [System.Drawing.FontStyle]::Bold)
$allow.Size = New-Object System.Drawing.Size(164, 40)
$allow.Location = New-Object System.Drawing.Point(24, 154)
$allow.Add_Click({
  $script:action = 'allow'
  $script:closingByTimer = $true
  $form.Close()
})
$form.Controls.Add($allow)

$deny = New-Object System.Windows.Forms.Button
$deny.Text = '拒绝'
$deny.FlatStyle = 'Flat'
$deny.BackColor = [System.Drawing.Color]::FromArgb(34, 48, 62)
$deny.ForeColor = [System.Drawing.Color]::White
$deny.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10, [System.Drawing.FontStyle]::Bold)
$deny.Size = New-Object System.Drawing.Size(164, 40)
$deny.Location = New-Object System.Drawing.Point(204, 154)
$deny.Add_Click({
  $script:action = 'deny'
  $script:closingByTimer = $true
  $form.Close()
})
$form.Controls.Add($deny)

$form.Add_Shown({
  $form.TopMost = $false
  $form.TopMost = $true
  [HermesTopWin]::ShowWindow($form.Handle, 9) | Out-Null
  [HermesTopWin]::BringWindowToTop($form.Handle) | Out-Null
  [HermesTopWin]::SetForegroundWindow($form.Handle) | Out-Null
  $allow.Focus() | Out-Null
})

$form.Add_FormClosing({
  param($sender, $e)
  if (-not $script:closingByTimer) { $script:action = 'deny' }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
  $left = [math]::Max(0, [int][math]::Ceiling(($deadline - (Get-Date)).TotalSeconds))
  $cnt.Text = '剩余 ' + $left + ' 秒自动拒绝'
  if ($left -le 0) {
    $script:action = 'deny'
    $script:closingByTimer = $true
    $form.Close()
  }
})
$timer.Start()

$poll = New-Object System.Windows.Forms.Timer
$poll.Interval = 1200
$poll.Add_Tick({
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ($BaseUrl + '/api/remote/status') -TimeoutSec 2
    $j = $r.Content | ConvertFrom-Json
    if ($j.state -ne 'pending' -or $null -eq $j.pending -or $j.pending.id -ne $RequestId) {
      $script:action = 'observed'
      $script:closingByTimer = $true
      $form.Close()
    }
  } catch { }
})
$poll.Start()

[void]$form.ShowDialog()
$timer.Stop(); $poll.Stop()
if ($script:action -eq 'allow' -or $script:action -eq 'deny') {
  try {
    $path = if ($script:action -eq 'allow') { '/api/remote/approve' } else { '/api/remote/deny' }
    $body = @{ id = $RequestId } | ConvertTo-Json -Compress
    Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($BaseUrl + $path) -ContentType 'application/json' -Headers @{ 'x-hermes-local' = '1' } -Body $body -TimeoutSec 4 | Out-Null
  } catch { }
}
