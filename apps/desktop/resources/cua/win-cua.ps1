param(
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

Add-Type -AssemblyName System.Drawing | Out-Null
Add-Type -AssemblyName System.Windows.Forms | Out-Null

$nativeSource = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CuaNative
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUT
    {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public MOUSEINPUT mi;
        [FieldOffset(8)] public KEYBDINPUT ki;
    }

    public sealed class WindowEntry
    {
        public string title;
        public int pid;
        public int x;
        public int y;
        public int width;
        public int height;
        public bool foreground;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")]
    private static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")]
    private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern short VkKeyScanW(char ch);

    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
    private const int INPUT_KEYBOARD = 1;
    private const uint DESKTOP_READOBJECTS = 0x0001;

    public static bool IsInputDesktopUnlocked()
    {
        IntPtr desktop = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
        if (desktop == IntPtr.Zero) return false;
        CloseDesktop(desktop);
        return true;
    }

    public static bool MoveCursor(int x, int y)
    {
        return SetCursorPos(x, y);
    }

    public static void MouseButtonFlags(bool left, bool right, bool middle, bool down, out uint flag)
    {
        if (left) flag = down ? 0x0002u : 0x0004u;
        else if (right) flag = down ? 0x0008u : 0x0010u;
        else if (middle) flag = down ? 0x0020u : 0x0040u;
        else flag = 0;
    }

    public static void MouseEvent(uint flags, uint data)
    {
        mouse_event(flags, 0, 0, data, UIntPtr.Zero);
    }

    public static void KeyEvent(byte vk, bool keyUp, bool extended)
    {
        uint flags = 0;
        if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
        if (keyUp) flags |= KEYEVENTF_KEYUP;
        keybd_event(vk, 0, flags, UIntPtr.Zero);
    }

    public static bool SendUnicodeString(string text)
    {
        if (text == null || text.Length == 0) return true;
        INPUT[] inputs = new INPUT[text.Length * 2];
        for (int i = 0; i < text.Length; i++)
        {
            INPUT down = new INPUT();
            down.type = INPUT_KEYBOARD;
            down.ki.wVk = 0;
            down.ki.wScan = (ushort)text[i];
            down.ki.dwFlags = KEYEVENTF_UNICODE;
            down.ki.time = 0;
            down.ki.dwExtraInfo = UIntPtr.Zero;
            inputs[i * 2] = down;

            INPUT up = new INPUT();
            up.type = INPUT_KEYBOARD;
            up.ki.wVk = 0;
            up.ki.wScan = (ushort)text[i];
            up.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            up.ki.time = 0;
            up.ki.dwExtraInfo = UIntPtr.Zero;
            inputs[i * 2 + 1] = up;
        }
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        return sent == (uint)inputs.Length;
    }

    public static bool TryGetVirtualKey(char ch, out int vk)
    {
        short result = VkKeyScanW(ch);
        vk = result & 0xFF;
        return result != -1;
    }

    public static WindowEntry[] ListWindows()
    {
        List<WindowEntry> windows = new List<WindowEntry>();
        IntPtr foreground = GetForegroundWindow();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
        {
            if (!IsWindowVisible(hWnd)) return true;
            int length = GetWindowTextLengthW(hWnd);
            if (length <= 0) return true;
            StringBuilder title = new StringBuilder(length + 2);
            if (GetWindowTextW(hWnd, title, title.Capacity) <= 0) return true;
            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            WindowEntry entry = new WindowEntry();
            entry.title = title.ToString();
            entry.pid = (int)pid;
            entry.x = rect.Left;
            entry.y = rect.Top;
            entry.width = rect.Right - rect.Left;
            entry.height = rect.Bottom - rect.Top;
            entry.foreground = hWnd == foreground;
            windows.Add(entry);
            if (windows.Count >= 500) return false;
            return true;
        }, IntPtr.Zero);
        return windows.ToArray();
    }
}
"@

Add-Type -TypeDefinition $nativeSource -Language CSharp | Out-Null

$script:VkNames = @{
  enter = 0x0D; tab = 0x09; escape = 0x1B; space = 0x20; backspace = 0x08;
  delete = 0x2E; insert = 0x2D; home = 0x24; end = 0x23; pageup = 0x21;
  pagedown = 0x22; up = 0x26; down = 0x28; left = 0x25; right = 0x27;
  capslock = 0x14; numlock = 0x90; printscreen = 0x2C; pause = 0x13;
  ctrl = 0x11; shift = 0x10; alt = 0x12; win = 0x5B
}
$script:ExtendedKeys = @("up", "down", "left", "right", "delete", "insert", "home", "end", "pageup", "pagedown", "printscreen", "win")
$script:ModifierKeys = @("ctrl", "shift", "alt", "win")

function Write-JsonLine($value) {
  $json = $value | ConvertTo-Json -Compress -Depth 12
  [Console]::Out.WriteLine($json)
}

function Write-OkReply($id, $result) {
  Write-JsonLine @{ id = $id; ok = $true; result = $result }
}

function Write-ErrorReply($id, [string]$code, [string]$message) {
  Write-JsonLine @{ id = $id; ok = $false; errorCode = $code; error = $message }
}

function Throw-CuaError([string]$code, [string]$message) {
  throw "${code}:${message}"
}

function Require-Int($value, [string]$name) {
  if ($null -eq $value) { Throw-CuaError "INVALID_ARGUMENT" "$name is required" }
  try {
    return [int]$value
  } catch {
    Throw-CuaError "INVALID_ARGUMENT" "$name must be an integer"
  }
}

function Require-Object($value, [string]$name) {
  if ($null -eq $value) { Throw-CuaError "INVALID_ARGUMENT" "$name is required" }
  return $value
}

function Get-ScreenSelection($display) {
  $screens = [System.Windows.Forms.Screen]::AllScreens
  if ($null -eq $display) { $display = "all" }
  if ($display -is [string]) {
    if ($display -ne "all") { Throw-CuaError "INVALID_ARGUMENT" "display must be all or a monitor index" }
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    return @{ bounds = $bounds; display = "all"; displayCount = $screens.Count }
  }
  $index = [int]$display
  if ($index -lt 0 -or $index -ge $screens.Count) {
    Throw-CuaError "INVALID_ARGUMENT" "display index is out of range"
  }
  return @{ bounds = $screens[$index].Bounds; display = $index; displayCount = $screens.Count }
}

function Capture-Screenshot($request) {
  $selection = Get-ScreenSelection $request.display
  $bounds = $selection.bounds
  $captureX = $bounds.X
  $captureY = $bounds.Y
  $captureWidth = $bounds.Width
  $captureHeight = $bounds.Height
  if ($null -ne $request.region) {
    $region = $request.region
    $rx = Require-Int $region.x "region.x"
    $ry = Require-Int $region.y "region.y"
    $rw = Require-Int $region.w "region.w"
    $rh = Require-Int $region.h "region.h"
    if ($rw -le 0 -or $rh -le 0) { Throw-CuaError "INVALID_ARGUMENT" "region must have positive size" }
    if ($rx -lt $bounds.Left -or $ry -lt $bounds.Top -or ($rx + $rw) -gt $bounds.Right -or ($ry + $rh) -gt $bounds.Bottom) {
      Throw-CuaError "INVALID_ARGUMENT" "region must be inside the selected display"
    }
    $captureX = $rx
    $captureY = $ry
    $captureWidth = $rw
    $captureHeight = $rh
  }
  $bitmap = New-Object System.Drawing.Bitmap($captureWidth, $captureHeight, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = $null
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($captureX, $captureY, 0, 0, (New-Object System.Drawing.Size($captureWidth, $captureHeight)), [System.Drawing.CopyPixelOperation]::SourceCopy)
    $tempPath = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ("pi-desktop-cua-" + [Guid]::NewGuid().ToString("N") + ".png"))
    $bitmap.Save($tempPath, [System.Drawing.Imaging.ImageFormat]::Png)
    return @{
      tempPath = $tempPath
      width = $captureWidth
      height = $captureHeight
      originX = $captureX
      originY = $captureY
      display = $selection.display
      displayCount = $selection.displayCount
    }
  } finally {
    if ($null -ne $graphics) { $graphics.Dispose() }
    $bitmap.Dispose()
  }
}

function Ensure-Unlocked {
  if ($DryRun) { return }
  if (-not [CuaNative]::IsInputDesktopUnlocked()) {
    Throw-CuaError "SCREEN_LOCKED" "the workstation is locked"
  }
}

function Resolve-VirtualKey([string]$key) {
  $key = $key.ToLowerInvariant()
  if ($script:VkNames.ContainsKey($key)) { return [int]$script:VkNames[$key] }
  if ($key -match '^f([1-9]|1[0-9]|2[0-4])$') {
    $number = [int]$Matches[1]
    return 0x70 + ($number - 1)
  }
  if ($key.Length -eq 1) {
    $vk = 0
    if ([CuaNative]::TryGetVirtualKey([char]$key, [ref]$vk)) { return $vk }
  }
  Throw-CuaError "INVALID_ARGUMENT" "unsupported key name"
}

function Invoke-KeyChord($keys) {
  if ($null -eq $keys -or $keys.Count -lt 1) {
    Throw-CuaError "INVALID_ARGUMENT" "keys must not be empty"
  }
  $mods = New-Object System.Collections.ArrayList
  $mainKey = $null
  $resolvedMods = New-Object System.Collections.ArrayList
  foreach ($raw in $keys) {
    $name = ([string]$raw).ToLowerInvariant()
    if ($script:ModifierKeys -contains $name) {
      $vk = Resolve-VirtualKey $name
      [void]$mods.Add(@{ name = $name; vk = $vk; extended = ($name -eq "win") })
    } else {
      if ($null -ne $mainKey) { Throw-CuaError "INVALID_ARGUMENT" "only one non-modifier key is allowed" }
      $mainKey = @{ name = $name; vk = (Resolve-VirtualKey $name); extended = ($script:ExtendedKeys -contains $name) }
    }
  }
  if ($null -eq $mainKey) { Throw-CuaError "INVALID_ARGUMENT" "combo needs a non-modifier key" }
  if ($DryRun) { return }
  try {
    foreach ($mod in $mods) { [CuaNative]::KeyEvent([byte]$mod.vk, $false, [bool]$mod.extended) }
    [CuaNative]::KeyEvent([byte]$mainKey.vk, $false, [bool]$mainKey.extended)
    Start-Sleep -Milliseconds 15
    [CuaNative]::KeyEvent([byte]$mainKey.vk, $true, [bool]$mainKey.extended)
  } finally {
    for ($i = $mods.Count - 1; $i -ge 0; $i--) {
      [CuaNative]::KeyEvent([byte]$mods[$i].vk, $true, [bool]$mods[$i].extended)
    }
  }
}

function Invoke-MouseButton([string]$button, [bool]$down) {
  $flag = 0
  $left = ($button -eq "left")
  $right = ($button -eq "right")
  $middle = ($button -eq "middle")
  if ($left) { $flag = if ($down) { 0x0002 } else { 0x0004 } }
  elseif ($right) { $flag = if ($down) { 0x0008 } else { 0x0010 } }
  elseif ($middle) { $flag = if ($down) { 0x0020 } else { 0x0040 } }
  else { Throw-CuaError "INVALID_ARGUMENT" "button must be left, right, or middle" }
  [CuaNative]::MouseEvent([uint32]$flag, 0)
}

function Invoke-Request($request) {
  if ($null -eq $request) { Throw-CuaError "INVALID_ARGUMENT" "request object is required" }
  $action = [string]$request.action
  switch ($action) {
    "screenshot" {
      if (-not $DryRun -and -not [CuaNative]::IsInputDesktopUnlocked()) {
        Throw-CuaError "SCREEN_LOCKED" "the workstation is locked"
      }
      return Capture-Screenshot $request
    }
    "list_windows" {
      if (-not $DryRun -and -not [CuaNative]::IsInputDesktopUnlocked()) {
        Throw-CuaError "SCREEN_LOCKED" "the workstation is locked"
      }
      $items = @()
      foreach ($window in [CuaNative]::ListWindows()) {
        $items += @{
          title = [string]$window.title
          pid = [int]$window.pid
          bounds = @{ x = [int]$window.x; y = [int]$window.y; width = [int]$window.width; height = [int]$window.height }
          foreground = [bool]$window.foreground
        }
      }
      return @{ windows = $items }
    }
    "move" {
      $x = Require-Int $request.x "x"
      $y = Require-Int $request.y "y"
      if ($DryRun) { return @{ dryRun = $true; action = $action; x = $x; y = $y } }
      Ensure-Unlocked
      if (-not [CuaNative]::MoveCursor($x, $y)) { Throw-CuaError "TOOL_FAILED" "SetCursorPos failed" }
      return @{ x = $x; y = $y }
    }
    "click" {
      $hasX = ($null -ne $request.x)
      $hasY = ($null -ne $request.y)
      if ($hasX -ne $hasY) { Throw-CuaError "INVALID_ARGUMENT" "x and y must be provided together" }
      $x = 0; $y = 0
      if ($hasX) { $x = Require-Int $request.x "x"; $y = Require-Int $request.y "y" }
      $button = if ($null -eq $request.button) { "left" } else { [string]$request.button }
      $count = if ($null -eq $request.count) { 1 } else { [int]$request.count }
      if (@("left", "right", "middle") -notcontains $button) { Throw-CuaError "INVALID_ARGUMENT" "button must be left, right, or middle" }
      if ($count -lt 1 -or $count -gt 3) { Throw-CuaError "INVALID_ARGUMENT" "count must be 1, 2, or 3" }
      if ($DryRun) { return @{ dryRun = $true; action = $action; x = $x; y = $y; button = $button; count = $count } }
      Ensure-Unlocked
      if ($hasX -and -not [CuaNative]::MoveCursor($x, $y)) { Throw-CuaError "TOOL_FAILED" "SetCursorPos failed" }
      for ($i = 0; $i -lt $count; $i++) {
        Invoke-MouseButton $button $true
        Start-Sleep -Milliseconds 20
        Invoke-MouseButton $button $false
        if ($i -lt ($count - 1)) { Start-Sleep -Milliseconds 80 }
      }
      return @{ x = $x; y = $y; button = $button; count = $count }
    }
    "drag" {
      $fromX = Require-Int $request.fromX "fromX"
      $fromY = Require-Int $request.fromY "fromY"
      $toX = Require-Int $request.toX "toX"
      $toY = Require-Int $request.toY "toY"
      $button = if ($null -eq $request.button) { "left" } else { [string]$request.button }
      if (@("left", "right", "middle") -notcontains $button) { Throw-CuaError "INVALID_ARGUMENT" "button must be left, right, or middle" }
      if ($DryRun) { return @{ dryRun = $true; action = $action; fromX = $fromX; fromY = $fromY; toX = $toX; toY = $toY; button = $button } }
      Ensure-Unlocked
      if (-not [CuaNative]::MoveCursor($fromX, $fromY)) { Throw-CuaError "TOOL_FAILED" "SetCursorPos failed" }
      Invoke-MouseButton $button $true
      try {
        for ($step = 1; $step -le 12; $step++) {
          $x = [int][Math]::Round($fromX + (($toX - $fromX) * $step / 12.0))
          $y = [int][Math]::Round($fromY + (($toY - $fromY) * $step / 12.0))
          [void][CuaNative]::MoveCursor($x, $y)
          Start-Sleep -Milliseconds 10
        }
      } finally {
        Invoke-MouseButton $button $false
      }
      return @{ fromX = $fromX; fromY = $fromY; toX = $toX; toY = $toY; button = $button }
    }
    "scroll" {
      $deltaY = Require-Int $request.deltaY "deltaY"
      $hasX = ($null -ne $request.x)
      $hasY = ($null -ne $request.y)
      if ($hasX -ne $hasY) { Throw-CuaError "INVALID_ARGUMENT" "x and y must be provided together" }
      $x = 0; $y = 0
      if ($hasX) { $x = Require-Int $request.x "x"; $y = Require-Int $request.y "y" }
      if ($DryRun) { return @{ dryRun = $true; action = $action; x = $x; y = $y; deltaY = $deltaY } }
      Ensure-Unlocked
      if ($hasX -and -not [CuaNative]::MoveCursor($x, $y)) { Throw-CuaError "TOOL_FAILED" "SetCursorPos failed" }
      [CuaNative]::MouseEvent([uint32]0x0800, [uint32]([int]($deltaY * 120)))
      return @{ x = $x; y = $y; deltaY = $deltaY }
    }
    "type" {
      if ($null -eq $request.text -or -not ($request.text -is [string])) { Throw-CuaError "INVALID_ARGUMENT" "text must be a string" }
      $text = [string]$request.text
      if ($text.Length -eq 0) { Throw-CuaError "INVALID_ARGUMENT" "text must not be empty" }
      if ($DryRun) { return @{ dryRun = $true; action = $action; textLength = $text.Length } }
      Ensure-Unlocked
      if (-not [CuaNative]::SendUnicodeString($text)) { Throw-CuaError "TOOL_FAILED" "SendInput failed" }
      return @{ textLength = $text.Length }
    }
    "key" {
      if ($null -eq $request.keys -or $request.keys.Count -lt 1) { Throw-CuaError "INVALID_ARGUMENT" "keys must not be empty" }
      $keys = @($request.keys | ForEach-Object { [string]$_ })
      if ($DryRun) {
        foreach ($key in $keys) { [void](Resolve-VirtualKey $key) }
        return @{ dryRun = $true; action = $action; keys = $keys }
      }
      Ensure-Unlocked
      Invoke-KeyChord $keys
      return @{ keys = $keys }
    }
    "wait" {
      $ms = Require-Int $request.ms "ms"
      if ($ms -lt 0 -or $ms -gt 10000) { Throw-CuaError "INVALID_ARGUMENT" "ms must be between 0 and 10000" }
      if ($DryRun) { return @{ dryRun = $true; action = $action; ms = $ms } }
      Ensure-Unlocked
      Start-Sleep -Milliseconds $ms
      return @{ ms = $ms }
    }
    default {
      Throw-CuaError "INVALID_ARGUMENT" "unsupported Computer action"
    }
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = $null
  try {
    $message = $line | ConvertFrom-Json
    $id = $message.id
    $result = Invoke-Request $message.request
    Write-OkReply $id $result
  } catch {
    $raw = $_.Exception.Message
    if ($raw -match '^([A-Z_]+):(.*)$') {
      Write-ErrorReply $id $Matches[1] $Matches[2].Trim()
    } else {
      Write-ErrorReply $id "TOOL_FAILED" $raw
    }
  }
}
