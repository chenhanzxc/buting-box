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
    $fg = [ButingWinInput]::GetForegroundWindow().ToInt64()
    # The clipboard panel is shown with showInactive(), so once it hides, focus
    # naturally returns to the original input box. If the target is ALREADY the
    # foreground window, do NOT call SetForegroundWindow or tap Alt: both reset
    # the intra-window focus of Chromium web input boxes (caret falls back to
    # body), which makes the following Ctrl+V land nowhere. Only force-activate
    # when the target is genuinely not in the foreground.
    if ($h -ne 0 -and $fg -ne $h) {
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
