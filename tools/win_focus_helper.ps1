Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ButingWinInput {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
  [DllImport("user32.dll", EntryPoint="GetWindowThreadProcessId")] public static extern uint GetWindowThreadProcessIdPid(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("advapi32.dll")] public static extern bool OpenProcessToken(IntPtr hProc, uint desired, out IntPtr hTok);
  [DllImport("advapi32.dll")] public static extern bool GetTokenInformation(IntPtr hTok, int infoClass, byte[] buf, int len, out int ret);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] public static extern bool ConvertSidToStringSid(IntPtr sid, out string str);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@

# Integrity level of the window owner process.
#   >=0  : integrity level (RID)
#   -1   : cannot determine (dead window / process gone) -> caller falls back
#   -2   : process exists but its token is ACCESS_DENIED -> higher IL than us;
#          a lower-IL process cannot open a higher-IL process token, so this IS
#          the high-privilege signal we need (UIPI will block our keystrokes).
function Get-WindowIntegrity([int64]$hwnd) {
  [uint32]$targetPid = 0
  [ButingWinInput]::GetWindowThreadProcessIdPid([IntPtr]$hwnd, [ref]$targetPid) | Out-Null
  if ($targetPid -eq 0) { return -1 }
  $proc = [ButingWinInput]::OpenProcess(0x1000, $false, $targetPid)
  if ($proc -eq [IntPtr]::Zero) { return -1 }
  try {
    $tok = [IntPtr]::Zero
    # ACCESS_DENIED here = target token is at a higher integrity level than us.
    if (-not [ButingWinInput]::OpenProcessToken($proc, 0x0008, [ref]$tok)) { return -2 }
    try {
      $buf = New-Object byte[] 76
      $ret = 0
      if (-not [ButingWinInput]::GetTokenInformation($tok, 25, $buf, $buf.Length, [ref]$ret)) { return -1 }
      $sidPtr = [IntPtr]([BitConverter]::ToInt64($buf, 0))
      $sidText = ''
      if (-not [ButingWinInput]::ConvertSidToStringSid($sidPtr, [ref]$sidText)) { return -1 }
      $rid = $sidText.Substring($sidText.LastIndexOf('-') + 1)
      $level = 0
      if (-not [int]::TryParse($rid, [ref]$level)) { return -1 }
      return $level
    } finally { [ButingWinInput]::CloseHandle($tok) | Out-Null }
  } finally { [ButingWinInput]::CloseHandle($proc) | Out-Null }
}

function Get-CurrentIntegrity {
  $proc = [ButingWinInput]::OpenProcess(0x1000, $false, [uint32]$PID)
  if ($proc -eq [IntPtr]::Zero) { return -1 }
  try {
    $tok = [IntPtr]::Zero
    if (-not [ButingWinInput]::OpenProcessToken($proc, 0x0008, [ref]$tok)) { return -1 }
    try {
      $buf = New-Object byte[] 76
      $ret = 0
      if (-not [ButingWinInput]::GetTokenInformation($tok, 25, $buf, $buf.Length, [ref]$ret)) { return -1 }
      $sidPtr = [IntPtr]([BitConverter]::ToInt64($buf, 0))
      $sidText = ''
      if (-not [ButingWinInput]::ConvertSidToStringSid($sidPtr, [ref]$sidText)) { return -1 }
      $rid = $sidText.Substring($sidText.LastIndexOf('-') + 1)
      $level = 0
      if (-not [int]::TryParse($rid, [ref]$level)) { return -1 }
      return $level
    } finally { [ButingWinInput]::CloseHandle($tok) | Out-Null }
  } finally { [ButingWinInput]::CloseHandle($proc) | Out-Null }
}

# key-up on a key that is not currently down is harmless; doing all of them
# guarantees no modifier can stay latched after a paste or an interrupted sequence.
function Release-AllModifiers {
  [ButingWinInput]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)   # Ctrl
  [ButingWinInput]::keybd_event(0xA2, 0, 2, [UIntPtr]::Zero)   # LControl
  [ButingWinInput]::keybd_event(0xA3, 0, 2, [UIntPtr]::Zero)   # RControl
  [ButingWinInput]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)   # Alt
  [ButingWinInput]::keybd_event(0xA4, 0, 2, [UIntPtr]::Zero)   # LAlt
  [ButingWinInput]::keybd_event(0xA5, 0, 2, [UIntPtr]::Zero)   # RAlt
  [ButingWinInput]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)   # LWin
  [ButingWinInput]::keybd_event(0x5C, 0, 2, [UIntPtr]::Zero)   # RWin
}

$reader = [Console]::In
while (($line = $reader.ReadLine()) -ne $null) {
  $line = $line.Trim()
  if ($line -eq 'focus') {
    [Console]::Out.WriteLine([ButingWinInput]::GetForegroundWindow().ToInt64())
  } elseif ($line.StartsWith('cmp ')) {
    # Is the target window more privileged than this helper (and therefore than
    # the client)? UIPI blocks our simulated keystrokes in that case.
    $h = [int64]$line.Substring(4)
    $targetIl = Get-WindowIntegrity $h
    $selfIl = Get-CurrentIntegrity
    if ($targetIl -eq -2) {
      # Token access denied: a lower-IL process cannot open a higher-IL token.
      [Console]::Out.WriteLine('elevated')
    } elseif ($targetIl -lt 0 -or $selfIl -lt 0) {
      [Console]::Out.WriteLine('unknown')
    } elseif ($targetIl -gt $selfIl) {
      [Console]::Out.WriteLine('elevated')
    } else {
      [Console]::Out.WriteLine('same')
    }
  } elseif ($line.StartsWith('paste ')) {
    $h = [int64]$line.Substring(6)
    $fg = [ButingWinInput]::GetForegroundWindow().ToInt64()

    # Start from a clean modifier state: a previous interrupted paste (or the
    # tap-Alt used by an older build) can leave Alt/Ctrl logically held down.
    Release-AllModifiers
    Start-Sleep -Milliseconds 20

    # The clipboard panel is shown with showInactive(), so once it hides, focus
    # naturally returns to the original input box. NEVER tap Alt to activate a
    # window: a lone Alt down/up activates the Windows menu bar and leaves ALT
    # stuck down; it also resets Chromium's intra-window caret so Ctrl+V lands
    # nowhere. When the target is genuinely not foreground, attach to the
    # foreground thread and use SetForegroundWindow - this sends NO keystrokes.
    if ($h -ne 0 -and $fg -ne $h) {
      $fgWin = [ButingWinInput]::GetForegroundWindow()
      $fgThread = [ButingWinInput]::GetWindowThreadProcessId($fgWin, [IntPtr]::Zero)
      $curThread = [ButingWinInput]::GetCurrentThreadId()
      $attached = $false
      try {
        if ($curThread -ne $fgThread -and $fgThread -ne 0) {
          $attached = [ButingWinInput]::AttachThreadInput($curThread, $fgThread, $true)
        }
        [ButingWinInput]::BringWindowToTop([IntPtr]$h) | Out-Null
        [ButingWinInput]::SetForegroundWindow([IntPtr]$h) | Out-Null
      } finally {
        if ($attached) {
          [ButingWinInput]::AttachThreadInput($curThread, $fgThread, $false) | Out-Null
        }
      }
      Start-Sleep -Milliseconds 80
    }

    # Ctrl down -> V down -> V up -> Ctrl up, with small gaps so the low-level
    # keyboard hook (screenshot blocker) can process each event, so no key-up
    # is swallowed while its modifier is considered "down".
    [ButingWinInput]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)   # Ctrl down
    Start-Sleep -Milliseconds 20
    [ButingWinInput]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)   # V down
    Start-Sleep -Milliseconds 20
    [ButingWinInput]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)   # V up
    Start-Sleep -Milliseconds 20
    [ButingWinInput]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)   # Ctrl up
    Start-Sleep -Milliseconds 20

    # Final safety net: force-release every modifier so none can survive paste.
    Release-AllModifiers
    [Console]::Out.WriteLine('ok')
  } elseif ($line -eq 'quit') {
    break
  }
  [Console]::Out.Flush()
}
