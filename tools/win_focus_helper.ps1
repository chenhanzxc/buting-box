Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ButingWinInput {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@

$reader = [Console]::In
while (($line = $reader.ReadLine()) -ne $null) {
  $line = $line.Trim()
  if ($line -eq 'focus') {
    [Console]::Out.WriteLine([ButingWinInput]::GetForegroundWindow().ToInt64())
  } elseif ($line.StartsWith('paste ')) {
    $h = [int64]$line.Substring(6)
    if ($h -ne 0) {
      # 先按一下 Alt，绕过 Windows 的前台窗口激活限制
      [ButingWinInput]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
      [ButingWinInput]::SetForegroundWindow([IntPtr]$h) | Out-Null
      [ButingWinInput]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 80
    }
    [ButingWinInput]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
    [ButingWinInput]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
    [ButingWinInput]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
    [ButingWinInput]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
    [Console]::Out.WriteLine('ok')
  } elseif ($line -eq 'quit') {
    break
  }
  [Console]::Out.Flush()
}
