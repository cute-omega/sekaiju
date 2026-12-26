<#
.SYNOPSIS
  Measure the memory footprint of an already-running packaged Windows desktop app.

.DESCRIPTION
  Attaches to the running sekaiju.exe instance (this script never launches it),
  waits until its main window is ready, captures every process in that launch's
  process tree with Get-Process (main, renderer, gpu, utility, host-core,
  sidecar, crashpad), waits five seconds, and captures again.

  The app is left running after printing unless -Close is passed.

.PARAMETER Close
  Close the measured app after the second snapshot. Without this switch the
  app is left running.

.PARAMETER IntervalSeconds
  Delay between the two snapshots. Defaults to 5.

.PARAMETER ReadyTimeoutSeconds
  Maximum wait for the already-running main window to become ready. Defaults to 60.
#>
[CmdletBinding()]
param(
  [switch]$Close,
  [int]$IntervalSeconds = 5,
  [int]$ReadyTimeoutSeconds = 60
)

$ErrorActionPreference = "Stop"

function Find-RunningMainProcess {
  $candidates = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.Name -ieq "sekaiju.exe" -and
      [string]$_.CommandLine -notmatch "--type="
    })
  $fallback = $null
  foreach ($candidate in $candidates) {
    $process = Get-Process -Id ([int]$candidate.ProcessId) -ErrorAction SilentlyContinue
    if (-not $process) { continue }
    $process.Refresh()
    if ($process.MainWindowHandle -ne [IntPtr]::Zero) { return $process }
    if (-not $fallback) { $fallback = $process }
  }
  return $fallback
}

function Get-ProcessTable {
  param([int]$RootPid)

  $all = @(Get-CimInstance Win32_Process)
  $byParent = @{}
  foreach ($proc in $all) {
    $parent = [int]$proc.ParentProcessId
    if (-not $byParent.ContainsKey($parent)) {
      $byParent[$parent] = New-Object System.Collections.ArrayList
    }
    [void]$byParent[$parent].Add($proc)
  }

  $root = $all | Where-Object { [int]$_.ProcessId -eq $RootPid } | Select-Object -First 1
  $descendants = New-Object System.Collections.ArrayList
  if ($root) { [void]$descendants.Add($root) }
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($RootPid)
  $seen = New-Object 'System.Collections.Generic.HashSet[int]'
  [void]$seen.Add($RootPid)
  while ($queue.Count -gt 0) {
    $current = [int]$queue.Dequeue()
    if (-not $byParent.ContainsKey($current)) { continue }
    foreach ($child in $byParent[$current]) {
      $childPid = [int]$child.ProcessId
      if (-not $seen.Add($childPid)) { continue }
      [void]$descendants.Add($child)
      $queue.Enqueue($childPid)
    }
  }

  $rows = @()
  foreach ($entry in $descendants) {
    $procId = [int]$entry.ProcessId
    $live = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if (-not $live) { continue }
    $name = [IO.Path]::GetFileNameWithoutExtension([string]$entry.Name)
    $cmd = [string]$entry.CommandLine
    $category = "other"
    if ($name -match '^pi-desktop-host-core') {
      $category = "host-core"
    } elseif ($name -match '^sekaiju') {
      if ($cmd -match '--type=renderer(?:\s|=|$)') { $category = "renderer" }
      elseif ($cmd -match '--type=gpu-process(?:\s|=|$)') { $category = "gpu" }
      elseif ($cmd -match '--type=utility(?:\s|=|$)') { $category = "utility" }
      elseif ($cmd -match '--type=crashpad-handler(?:\s|=|$)') { $category = "crashpad" }
      elseif ($cmd -match 'sidecar|agent-runtime') { $category = "sidecar" }
      else { $category = "main" }
    } elseif ($name -match 'node') {
      if ($cmd -match 'sidecar|agent-runtime') { $category = "sidecar" } else { $category = "node" }
    }
    $rows += [pscustomobject]@{
      Category   = $category
      Process    = $name
      PID        = $procId
      WorkingSet = [math]::Round($live.WorkingSet64 / 1MB, 1)
      Private    = [math]::Round($live.PrivateMemorySize64 / 1MB, 1)
    }
  }
  return $rows
}

function Write-Snapshot {
  param([string]$Label, [object[]]$Rows)
  Write-Output ""
  Write-Output "=== $Label ==="
  $order = @{
    main = 0; renderer = 1; gpu = 2; utility = 3; host-core = 4;
    sidecar = 5; crashpad = 6; node = 7; other = 8
  }
  $ordered = @($Rows | Sort-Object @{ Expression = {
    if ($order.ContainsKey($_.Category)) { $order[$_.Category] } else { 99 }
  } }, Category, PID)
  $ordered | Format-Table Category, Process, PID, WorkingSet, Private -AutoSize |
    Out-String -Width 200 | Write-Output

  $renderers = @($ordered | Where-Object { $_.Category -eq "renderer" }).Count
  $groups = $ordered | Group-Object Category | Sort-Object @{ Expression = {
    if ($order.ContainsKey($_.Name)) { $order[$_.Name] } else { 99 }
  } }
  Write-Output ("Summary: processes={0}; renderer x{1}; total WorkingSet={2} MB; total Private={3} MB" -f `
    $ordered.Count, $renderers,
    [math]::Round(($ordered | Measure-Object WorkingSet -Sum).Sum, 1),
    [math]::Round(($ordered | Measure-Object Private -Sum).Sum, 1))
  foreach ($group in $groups) {
    Write-Output ("  {0} x{1}: WorkingSet={2} MB; Private={3} MB" -f $group.Name, $group.Count,
      [math]::Round(($group.Group | Measure-Object WorkingSet -Sum).Sum, 1),
      [math]::Round(($group.Group | Measure-Object Private -Sum).Sum, 1))
  }
}

$main = $null
$deadline = (Get-Date).AddSeconds($ReadyTimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  $main = Find-RunningMainProcess
  if ($main) {
    $main.Refresh()
    if ($main.MainWindowHandle -ne [IntPtr]::Zero) { break }
  }
  Start-Sleep -Milliseconds 500
}
if (-not $main) {
  throw "No running sekaiju.exe process was found. Start Sekaiju first; this script only measures an already-running instance."
}
$main.Refresh()
if ($main.MainWindowHandle -eq [IntPtr]::Zero) {
  throw "Sekaiju is running (PID $($main.Id)), but its main window was not ready within $ReadyTimeoutSeconds seconds."
}

try {
  $first = @(Get-ProcessTable -RootPid $main.Id)
  Write-Snapshot -Label "Snapshot 1 (window ready, PID $($main.Id))" -Rows $first
  Start-Sleep -Seconds $IntervalSeconds
  $second = @(Get-ProcessTable -RootPid $main.Id)
  Write-Snapshot -Label "Snapshot 2 (+${IntervalSeconds}s)" -Rows $second
  if ($Close) {
    Write-Output ""
    Write-Output "Closing the measured app (PID $($main.Id))..."
  } else {
    Write-Output ""
    Write-Output "App left running (PID $($main.Id)); pass -Close to close it after measuring."
  }
} finally {
  if ($Close -and $main) {
    $tree = @(Get-CimInstance Win32_Process)
    $pids = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue($main.Id)
    $seenPids = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$seenPids.Add($main.Id)
    while ($queue.Count -gt 0) {
      $current = [int]$queue.Dequeue()
      [void]$pids.Add($current)
      foreach ($proc in $tree) {
        if ([int]$proc.ParentProcessId -eq $current -and $seenPids.Add([int]$proc.ProcessId)) {
          $queue.Enqueue([int]$proc.ProcessId)
        }
      }
    }
    try {
      $mainProc = Get-Process -Id $main.Id -ErrorAction SilentlyContinue
      if ($mainProc) { [void]$mainProc.CloseMainWindow() }
    } catch {}
    Start-Sleep -Seconds 2
    foreach ($procId in ($pids | Sort-Object -Descending)) {
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
  }
}
