Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ButingAutoLogin {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public uint Length; public uint Flags; public uint ShowCmd;
    public POINT PtMinPosition; public POINT PtMaxPosition; public RECT RcNormalPosition;
  }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, out WINDOWPLACEMENT wp);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@ -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.Drawing -ErrorAction SilentlyContinue

function Get-TargetPids {
  $map = @{}
  Get-Process -Name Weixin,QQ,WeChat -ErrorAction SilentlyContinue | ForEach-Object {
    $key = if ($_.ProcessName -eq 'QQ') { 'qq' } else { 'weixin' }
    $map[[int]$_.Id] = $key
  }
  return $map
}

function Get-AppWindows {
  param([hashtable]$TargetPids)
  $rows = New-Object System.Collections.ArrayList
  $cb = [ButingAutoLogin+EnumProc]{
    param($h, $l)
    [uint32]$procId = 0
    [ButingAutoLogin]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
    if ($TargetPids.ContainsKey([int]$procId)) {
      $t = New-Object System.Text.StringBuilder 256
      [ButingAutoLogin]::GetWindowText($h, $t, 256) | Out-Null
      $title = $t.ToString()
      $kind = $TargetPids[[int]$procId]
      $match = ($kind -eq 'weixin' -and $title -eq [char]0x5FAE + [char]0x4FE1) -or ($kind -eq 'qq' -and $title -eq 'QQ')
      if ($match) {
        $wp = New-Object ButingAutoLogin+WINDOWPLACEMENT
        $wp.Length = [System.Runtime.InteropServices.Marshal]::SizeOf($wp)
        [ButingAutoLogin]::GetWindowPlacement($h, [ref]$wp) | Out-Null
        $r = $wp.RcNormalPosition
        $rows.Add([pscustomobject]@{
          Kind=$kind; Hwnd=$h.ToInt64(); Title=$title
          ShowCmd=[int]$wp.ShowCmd
          Visible=[ButingAutoLogin]::IsWindowVisible($h)
          Iconic=[ButingAutoLogin]::IsIconic($h)
          W=($r.Right-$r.Left); H=($r.Bottom-$r.Top)
          L=$r.Left; T=$r.Top
        }) | Out-Null
      }
    }
    return $true
  }
  [ButingAutoLogin]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  return $rows
}

function Test-IsLive($w) {
  return ($w.Visible -or $w.ShowCmd -eq 2 -or $w.Iconic)
}

function Get-LoginState {
  param([string]$Kind, $Windows)
  if ($Windows.Count -eq 0) { return @{ state='no-window'; window=$null } }
  if ($Kind -eq 'weixin') {
    $main = @($Windows | Where-Object { $_.W -ge 800 -and $_.H -ge 600 })
    if ($main.Count) {
      $best = $main | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1
      return @{ state='logged-in'; window=$best }
    }
    $login = @($Windows | Where-Object { $_.W -ge 250 -and $_.W -le 760 -and $_.H -ge 300 -and $_.H -le 560 })
    if ($login.Count) {
      $best = $login | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1
      return @{ state='login'; window=$best }
    }
    return @{ state='unknown'; window=($Windows | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1) }
  }
  $login = @($Windows | Where-Object { [Math]::Abs($_.W - 800) -le 20 -and [Math]::Abs($_.H - 600) -le 20 })
  # QQ 主面板是竖长条（约 320x671，H 明显大于 W）。640x424 这类横宽窗口是
  # 启动早期/过渡窗口，绝不能当主面板、更不能对它发 WM_CLOSE——会连带退出 QQ 进程
  # （12-15、12-18 两次「开机后 QQ 消失」都是这个原因）。只认 H > W 的主面板。
  $main = @($Windows | Where-Object { $_ -notin $login -and $_.H -gt $_.W -and $_.W -ge 280 -and $_.H -ge 400 })
  $mainLive = @($main | Where-Object { Test-IsLive $_ })
  if ($mainLive.Count) {
    $best = $mainLive | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1
    return @{ state='logged-in'; window=$best }
  }
  if ($main.Count) {
    $best = $main | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1
    return @{ state='logged-in'; window=$best }
  }
  $loginLive = @($login | Where-Object { Test-IsLive $_ })
  if ($loginLive.Count) { return @{ state='login'; window=$loginLive[0] } }
  if ($login.Count) { return @{ state='login'; window=$login[0] } }
  return @{ state='unknown'; window=($Windows | Sort-Object { $_.W * $_.H } -Descending | Select-Object -First 1) }
}

function Find-GreenButton {
  # WeChat 4.0 login page has a green "enter" button (RGB ~ 0,195,117).
  # Locate it by pixels so we never click the "switch account" row below it.
  param([int]$L, [int]$T, [int]$W, [int]$H)
  try {
    $bmp = New-Object System.Drawing.Bitmap $W, $H
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($L, $T, 0, 0, (New-Object System.Drawing.Size($W, $H)))
    $minX = $W; $maxX = 0; $minY = $H; $maxY = 0; $count = 0
    for ($y = 0; $y -lt $H; $y += 2) {
      for ($x = 0; $x -lt $W; $x += 2) {
        $c = $bmp.GetPixel($x, $y)
        if ($c.G -gt 150 -and $c.R -lt 60 -and $c.B -gt 100 -and $c.B -lt 140) {
          if ($x -lt $minX) { $minX = $x }
          if ($x -gt $maxX) { $maxX = $x }
          if ($y -lt $minY) { $minY = $y }
          if ($y -gt $maxY) { $maxY = $y }
          $count++
        }
      }
    }
    $gfx.Dispose(); $bmp.Dispose()
    if ($count -ge 200) {
      return @{ x = ($L + [int](($minX + $maxX) / 2)); y = ($T + [int](($minY + $maxY) / 2)); found = $true }
    }
  } catch { }
  return @{ x = 0; y = 0; found = $false }
}

function Out-Json($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 6))
  [Console]::Out.Flush()
}

$cmd = if ($args.Count -ge 1) { $args[0] } else { '' }

if ($cmd -eq 'scan') {
  # nowait：轮询模式（开机后持续检测 QQ 进主面板）用，跳过内部 20 秒等待，
  # 由调用方按固定间隔反复扫描，避免单次扫描阻塞太久、也避免被 20 秒超时误杀。
  $noWait = ($args.Count -ge 2 -and $args[1] -eq 'nowait')
  $pids = Get-TargetPids
  $wins = Get-AppWindows -TargetPids $pids
  # QQ 启动早期会先出现 640x424 过渡窗口，主面板（竖长条）要几秒后才出现。
  # 开机自启时扫得太早会把过渡窗口当目标；这里在过渡态最多等 20 秒让主面板出现。
  # 只等 QQ 有进程但没识别出主面板的情况，不影响微信判定。
  if (-not $noWait) {
    $qqPids = @($pids.GetEnumerator() | Where-Object { $_.Value -eq 'qq' } | ForEach-Object { $_.Key })
    if ($qqPids.Count -gt 0) {
      $qqWins0 = @($wins | Where-Object { $_.Kind -eq 'qq' })
      $judged0 = Get-LoginState -Kind 'qq' -Windows $qqWins0
      if ($judged0.state -ne 'logged-in') {
        for ($i = 0; $i -lt 10; $i++) {
          Start-Sleep -Seconds 2
          $wins2 = Get-AppWindows -TargetPids $pids
          $qqWins2 = @($wins2 | Where-Object { $_.Kind -eq 'qq' })
          $judged2 = Get-LoginState -Kind 'qq' -Windows $qqWins2
          if ($judged2.state -eq 'logged-in') {
            $wins = $wins2
            break
          }
          # 进程已不在，停止等待
          $alive = @(Get-Process -Id $qqPids -ErrorAction SilentlyContinue)
          if ($alive.Count -eq 0) { break }
        }
      }
    }
  }
  $result = @{}
  foreach ($kind in @('weixin','qq')) {
    $kindPids = @($pids.GetEnumerator() | Where-Object { $_.Value -eq $kind } | ForEach-Object { $_.Key })
    $kindWins = @($wins | Where-Object { $_.Kind -eq $kind })
    $judged = Get-LoginState -Kind $kind -Windows $kindWins
    $w = $judged.window
    $result[$kind] = @{
      process = ($kindPids.Count -gt 0)
      pids = $kindPids
      state = $judged.state
      window = if ($w) { @{ hwnd=$w.Hwnd; rect=@($w.L,$w.T,$w.W,$w.H); visible=$w.Visible; iconic=$w.Iconic; showCmd=$w.ShowCmd } } else { $null }
    }
  }
  Out-Json @{ ok=$true; apps=$result }
}
elseif ($cmd -eq 'login-weixin' -and $args.Count -ge 2) {
  $h = [IntPtr][int64]$args[1]
  if (-not [ButingAutoLogin]::IsWindow($h)) { Out-Json @{ ok=$false; error='invalid window handle' }; return }
  if ([ButingAutoLogin]::IsIconic($h)) { [ButingAutoLogin]::ShowWindow($h, 9) | Out-Null; Start-Sleep -Milliseconds 300 }
  [ButingAutoLogin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [ButingAutoLogin]::SetForegroundWindow($h) | Out-Null
  [ButingAutoLogin]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 350
  $wp = New-Object ButingAutoLogin+WINDOWPLACEMENT
  $wp.Length = [System.Runtime.InteropServices.Marshal]::SizeOf($wp)
  [ButingAutoLogin]::GetWindowPlacement($h, [ref]$wp) | Out-Null
  $r = $wp.RcNormalPosition
  $w = $r.Right - $r.Left
  $h = $r.Bottom - $r.Top
  $btn = Find-GreenButton -L $r.Left -T $r.Top -W $w -H $h
  if ($btn.found) {
    $x = $btn.x; $y = $btn.y
  } else {
    # Fallback: green "enter" button center measured at ~76% height on WeChat 4.0 login window
    $x = [int]($r.Left + $w * 0.50)
    $y = [int]($r.Top + $h * 0.76)
  }
  [ButingAutoLogin]::SetCursorPos($x, $y) | Out-Null
  Start-Sleep -Milliseconds 150
  [ButingAutoLogin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 80
  [ButingAutoLogin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  Out-Json @{ ok=$true; clicked=@($x,$y); rect=@($r.Left,$r.Top,$w,$h); greenFound=$btn.found }
}
elseif ($cmd -eq 'minimize' -and $args.Count -ge 2) {
  $h = [IntPtr][int64]$args[1]
  if (-not [ButingAutoLogin]::IsWindow($h)) { Out-Json @{ ok=$false; error='invalid window handle' }; return }
  [ButingAutoLogin]::ShowWindow($h, 6) | Out-Null
  Out-Json @{ ok=$true }
}
elseif ($cmd -eq 'close-to-tray' -and $args.Count -ge 2) {
  # WM_CLOSE is exactly what clicking the window X button does.
  # WeChat/QQ default behavior: hide the window into the tray, keep process alive.
  $h = [IntPtr][int64]$args[1]
  if (-not [ButingAutoLogin]::IsWindow($h)) { Out-Json @{ ok=$false; error='invalid window handle' }; return }
  [ButingAutoLogin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
  Start-Sleep -Milliseconds 600
  $stillVisible = [ButingAutoLogin]::IsWindow($h) -and [ButingAutoLogin]::IsWindowVisible($h)
  Out-Json @{ ok=$true; hidden=(-not $stillVisible) }
}
else {
  Out-Json @{ ok=$false; error='unknown command' }
}
