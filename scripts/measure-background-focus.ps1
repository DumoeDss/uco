# Measures Unity foreground focus stealing in the current input desktop (read-only Win32).
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$OutputDirectory,
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$ProjectPath,
    [Parameter()][ValidateRange(1, 604800)][int]$TimeoutSeconds = 900
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $OutputDirectory -PathType Container)) { throw "OutputDirectory not found: $OutputDirectory" }
if (-not (Test-Path -LiteralPath $ProjectPath -PathType Container)) { throw "ProjectPath not found: $ProjectPath" }
$outDir = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
$readyPath = Join-Path $outDir 'ready'
$pidPath = Join-Path $outDir 'editor.pid'
$stopPath = Join-Path $outDir 'stop'
$focusPath = Join-Path $outDir 'focus.json'
foreach ($reserved in @($readyPath, $pidPath, $stopPath, $focusPath, "$focusPath.tmp")) {
    if (Test-Path -LiteralPath $reserved) { throw "Use an empty results folder: $outDir" }
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$pollIntervalMs = 50

if (-not ('UnityFocusProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public sealed class UnityFocusProbe : IDisposable {
    public sealed class FocusEvent {
        public double ElapsedMs; public uint Pid; public uint? PreviousPid; public string Source; public string UnityName;
    }
    private delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int idObj, int idChild, uint thread, uint time);
    [StructLayout(LayoutKind.Sequential)]
    private struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; public uint lPrivate; }

    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventProc cb, uint pid, uint tid, uint flags);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool PeekMessage(out MSG msg, IntPtr hwnd, uint min, uint max, uint remove);
    [DllImport("user32.dll")] private static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll")] private static extern uint MsgWaitForMultipleObjects(uint count, IntPtr handles, bool waitAll, uint ms, uint mask);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr obj, int idx, byte[] buf, uint len, out uint need);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseDesktop(IntPtr desk);

    private readonly Stopwatch _sw = new Stopwatch();
    private WinEventProc _cb; private GCHandle _gc; private IntPtr _hook = IntPtr.Zero;
    private uint _lastPid; private bool _hasLast, _disposed;
    public readonly List<FocusEvent> Events = new List<FocusEvent>();
    public bool HookInstalled; public int HookError, HookEvents, PollSamples; public string InputDesktop;
    public double ElapsedMs { get { return Math.Round(_sw.Elapsed.TotalMilliseconds, 3); } }
    public double ElapsedSeconds { get { return Math.Round(_sw.Elapsed.TotalSeconds, 3); } }

    public void Start() {
        _sw.Start();
        InputDesktop = ReadInputDesktop();
        _cb = new WinEventProc(OnWinEvent);
        _gc = GCHandle.Alloc(_cb);
        _hook = SetWinEventHook(3u, 3u, IntPtr.Zero, _cb, 0u, 0u, 0u);
        if (_hook != IntPtr.Zero) { HookInstalled = true; HookError = 0; }
        else { HookInstalled = false; HookError = Marshal.GetLastWin32Error(); if (_gc.IsAllocated) _gc.Free(); }
        Record(GetFgPid(), "initial", true);
    }
    public void PumpAndPoll(int waitMs) {
        if (waitMs < 0) waitMs = 0;
        if (HookInstalled) {
            Drain();
            if (waitMs > 0) {
                uint r = MsgWaitForMultipleObjects(0u, IntPtr.Zero, false, (uint)waitMs, 0x04FFu);
                if (!Drain() && r == 0u) System.Threading.Thread.Sleep(Math.Min(waitMs, 25));
            }
        } else if (waitMs > 0) { System.Threading.Thread.Sleep(waitMs); }
        PollSamples++;
        Record(GetFgPid(), "poll", false);
    }
    public void Stop() { if (_sw.IsRunning) _sw.Stop(); }
    public void Dispose() {
        if (_disposed) return;
        _disposed = true; Stop();
        if (_hook != IntPtr.Zero) { UnhookWinEvent(_hook); _hook = IntPtr.Zero; }
        if (_gc.IsAllocated) _gc.Free();
    }
    private void OnWinEvent(IntPtr h, uint ev, IntPtr hwnd, int idObj, int idChild, uint tid, uint time) {
        if (_disposed) return;
        try { HookEvents++; uint pid = 0u; if (hwnd != IntPtr.Zero) GetWindowThreadProcessId(hwnd, out pid); Record(pid, "hook", false); } catch { }
    }
    private bool Drain() {
        bool any = false; int n = 0; MSG m;
        while (n < 256 && PeekMessage(out m, IntPtr.Zero, 0u, 0u, 1u)) { any = true; n++; TranslateMessage(ref m); DispatchMessage(ref m); }
        return any;
    }
    private void Record(uint pid, string src, bool force) {
        if (!force && _hasLast && pid == _lastPid) return;
        Events.Add(new FocusEvent { ElapsedMs = ElapsedMs, Pid = pid, PreviousPid = _hasLast ? (uint?)_lastPid : null, Source = src, UnityName = ReadUnityName(pid) });
        _lastPid = pid; _hasLast = true;
    }
    private static uint GetFgPid() { IntPtr h = GetForegroundWindow(); uint p = 0u; if (h != IntPtr.Zero) GetWindowThreadProcessId(h, out p); return p; }
    private static string ReadUnityName(uint pid) {
        if (pid == 0u || pid > int.MaxValue) return null;
        try {
            using (Process p = Process.GetProcessById((int)pid)) {
                string n = p.ProcessName;
                if (!string.IsNullOrEmpty(n) && n.StartsWith("Unity", StringComparison.OrdinalIgnoreCase)) return n;
            }
        } catch { }
        return null;
    }
    private static string ReadInputDesktop() {
        IntPtr h = IntPtr.Zero;
        try {
            h = OpenInputDesktop(0u, false, 0x0001u);
            if (h == IntPtr.Zero) return null;
            uint need = 0u; byte[] buf = new byte[256];
            if (!GetUserObjectInformation(h, 2, buf, (uint)buf.Length, out need)) {
                if (need <= buf.Length) return null;
                buf = new byte[need];
                if (!GetUserObjectInformation(h, 2, buf, (uint)buf.Length, out need)) return null;
            }
            return need >= 2u ? Encoding.Unicode.GetString(buf, 0, (int)need).TrimEnd('\0') : null;
        } catch { return null; }
        finally { if (h != IntPtr.Zero) CloseDesktop(h); }
    }
}
'@
}

function Read-TargetPid([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try { $p = 0; if ([int]::TryParse([System.IO.File]::ReadAllText($Path).Trim(), [ref]$p) -and $p -gt 0) { return $p } } catch { }
    return $null
}

$probe = New-Object UnityFocusProbe; $targetPid = $null; $timedOut = $false
try {
    $probe.Start()
    [System.IO.File]::WriteAllText($readyPath, "ready`n", $utf8NoBom)
    while ($true) {
        if ($null -eq $targetPid) { $targetPid = Read-TargetPid $pidPath }
        if (Test-Path -LiteralPath $stopPath) { $probe.PumpAndPoll(0); break }
        $remMs = [int][Math]::Ceiling($TimeoutSeconds * 1000.0 - $probe.ElapsedMs)
        if ($remMs -le 0) { $timedOut = $true; $probe.PumpAndPoll(0); break }
        $probe.PumpAndPoll([Math]::Min($pollIntervalMs, $remMs))
    }
    if ($null -eq $targetPid) { $targetPid = Read-TargetPid $pidPath }
    $probe.Stop()
} finally { $probe.Dispose() }

$transitions = @($probe.Events | ForEach-Object {
    $isExact = ($null -ne $targetPid) -and ($_.Pid -eq $targetPid)
    $isUnity = ($null -ne $_.UnityName) -or $isExact
    [ordered]@{ elapsedMs = $_.ElapsedMs; pid = $_.Pid; previousPid = $_.PreviousPid; source = $_.Source; isExactTarget = $isExact; isAnyUnity = $isUnity; unityProcessName = $_.UnityName }
})
$result = [ordered]@{
    inputDesktop = $probe.InputDesktop; elapsedMs = $probe.ElapsedMs; elapsedSeconds = $probe.ElapsedSeconds
    targetPid = $targetPid; timedOut = $timedOut
    hooks = [ordered]@{ installed = $probe.HookInstalled; error = $probe.HookError; eventCount = $probe.HookEvents; transitionCount = @($transitions | Where-Object { $_.source -eq 'hook' }).Count }
    samples = [ordered]@{ pollCount = $probe.PollSamples; intervalMs = $pollIntervalMs; transitionCount = @($transitions | Where-Object { $_.source -eq 'poll' }).Count }
    exactTargetEvents = @($transitions | Where-Object { $_.isExactTarget })
    anyUnityEvents = @($transitions | Where-Object { $_.isAnyUnity })
    transitions = $transitions
}
$tmpPath = "$focusPath.tmp"
[System.IO.File]::WriteAllText($tmpPath, ($result | ConvertTo-Json -Depth 6) + "`n", $utf8NoBom)
Move-Item -LiteralPath $tmpPath -Destination $focusPath
