param([Parameter(Mandatory=$true)][string]$FlagPath, [string]$CancelPath = '')

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ButingHotkeyNative {
  public delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct KBDLLHOOKSTRUCT {
    public uint vkCode;
    public uint scanCode;
    public uint flags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

  [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  public static extern bool UnhookWindowsHookEx(IntPtr hhk);

  [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
  public static extern IntPtr GetModuleHandle(string lpModuleName);
}
'@

$script:enabled = $false
$script:ctrl = 0
$script:alt = 0
$script:win = 0

$callback = [ButingHotkeyNative+LowLevelKeyboardProc] {
  param([int]$nCode, [IntPtr]$wParam, [IntPtr]$lParam)

  if ($nCode -ge 0) {
    $k = [Runtime.InteropServices.Marshal]::PtrToStructure($lParam, [type][ButingHotkeyNative+KBDLLHOOKSTRUCT])
    $vk = [int]$k.vkCode
    $msg = [int]$wParam
    $down = ($msg -eq 0x0100 -or $msg -eq 0x0104)
    $up = ($msg -eq 0x0101 -or $msg -eq 0x0105)

    if ($down) {
      switch ($vk) {
        0x11 { $script:ctrl++ }
        0xA2 { $script:ctrl++ }
        0xA3 { $script:ctrl++ }
        0x12 { $script:alt++ }
        0xA4 { $script:alt++ }
        0xA5 { $script:alt++ }
        0x5B { $script:win++ }
        0x5C { $script:win++ }
      }
    } elseif ($up) {
      switch ($vk) {
        0x11 { if ($script:ctrl -gt 0) { $script:ctrl-- } }
        0xA2 { if ($script:ctrl -gt 0) { $script:ctrl-- } }
        0xA3 { if ($script:ctrl -gt 0) { $script:ctrl-- } }
        0x12 { if ($script:alt -gt 0) { $script:alt-- } }
        0xA4 { if ($script:alt -gt 0) { $script:alt-- } }
        0xA5 { if ($script:alt -gt 0) { $script:alt-- } }
        0x5B { if ($script:win -gt 0) { $script:win-- } }
        0x5C { if ($script:win -gt 0) { $script:win-- } }
      }
    }

    # Always pass Escape through. Also signal the main process so cancel works
    # even when the overlay lost keyboard focus to another window.
    if ($vk -eq 0x1B) {
      if ($script:enabled -and $CancelPath -and $down) {
        try { Set-Content -LiteralPath $CancelPath -Value '1' -Encoding ASCII -Force } catch { }
      }
      return [ButingHotkeyNative]::CallNextHookEx([IntPtr]::Zero, $nCode, $wParam, $lParam)
    }

    if ($script:enabled -and ($down -or $up)) {
      $modifiers = @(0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5)
      $isModifier = $modifiers -contains $vk
      $modified = ($script:ctrl -gt 0 -or $script:alt -gt 0 -or $script:win -gt 0)
      # Never swallow modifier key-ups, or Windows keeps Ctrl/Alt/Win stuck down.
      # Only block ordinary keys pressed together with a modifier.
      if ($modified -and -not $isModifier) {
        return [IntPtr]1
      }
    }
  }

  return [ButingHotkeyNative]::CallNextHookEx([IntPtr]::Zero, $nCode, $wParam, $lParam)
}

$hook = [ButingHotkeyNative]::SetWindowsHookEx(13, $callback, [ButingHotkeyNative]::GetModuleHandle($null), 0)
if ($hook -eq [IntPtr]::Zero) {
  Write-Error 'SetWindowsHookEx failed'
  exit 1
}

# No hidden Form: WH_KEYBOARD_LL only needs a message pump on this thread,
# not a window. A Form (even ShowInTaskbar=false + Opacity=0) still shows up
# as a blank thumbnail on the taskbar because DWM ignores layered alpha.
# Application.Run() without arguments pumps messages without creating any window.
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 80
$timer.Add_Tick({
  $now = Test-Path -LiteralPath $FlagPath
  # When the capture ends (flag removed), reset modifier counters. Otherwise a
  # Ctrl/Alt/Win key-up that arrived late or was swallowed leaves the counter > 0,
  # and once re-armed the hook blocks ordinary keys / reports stuck modifiers.
  if ($script:enabled -and -not $now) {
    $script:ctrl = 0
    $script:alt = 0
    $script:win = 0
  }
  $script:enabled = $now
})
$timer.Start()

try {
  [System.Windows.Forms.Application]::Run()
} finally {
  $timer.Stop()
  [ButingHotkeyNative]::UnhookWindowsHookEx($hook) | Out-Null
}
