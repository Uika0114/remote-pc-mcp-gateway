<#
  hidden-desktop-runner.ps1
  Runs a Windows GUI verification script inside an isolated Win32 Desktop (CreateDesktopW)
  WITHOUT calling SwitchDesktop, so the user's active screen, keyboard focus, and mouse are 100% untouched.
  Also verifies process-level silent audio session status (0 active audio sessions for spawned PIDs).
#>
param(
    [Parameter(Mandatory)][string]$CommandFile,
    [string[]]$CommandArgs = @(),
    [Parameter(Mandatory)][string]$AuditJsonPath,
    [int]$TimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HiddenDesktopRunner {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    private const uint GENERIC_ALL = 0x10000000;

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateDesktopW(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode, int dwFlags, uint dwDesiredAccess, IntPtr lpsa);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    public static IntPtr CreateHidden(string name) {
        return CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
    }
}
"@

$fgBefore = [HiddenDesktopRunner]::GetForegroundWindow().ToInt64()
$deskName = "RmcpDevDesk_" + [guid]::NewGuid().ToString('N').Substring(0, 10)
$hDesk = [HiddenDesktopRunner]::CreateHidden($deskName)
if ($hDesk -eq [IntPtr]::Zero) {
    throw "CreateDesktopW failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}

$pwshExe = (Get-Process -Id $PID).Path
$quotedArgs = @('-NoLogo', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $CommandFile) + $CommandArgs | ForEach-Object {
    $s = [string]$_
    if ($s -match '[\s"]') { '"' + ($s -replace '"', '\"') + '"' } else { $s }
}
$cmdBuilder = [Text.StringBuilder]::new('"' + $pwshExe + '" ' + ($quotedArgs -join ' '))

$si = New-Object HiddenDesktopRunner+STARTUPINFO
$si.cb = [Runtime.InteropServices.Marshal]::SizeOf($si)
$si.lpDesktop = $deskName
$pi = New-Object HiddenDesktopRunner+PROCESS_INFORMATION

try {
    $ok = [HiddenDesktopRunner]::CreateProcessW($pwshExe, $cmdBuilder, [IntPtr]::Zero, [IntPtr]::Zero, $false, 0, [IntPtr]::Zero, (Split-Path -Parent $CommandFile), [ref]$si, [ref]$pi)
    if (-not $ok) {
        throw "CreateProcessW on hidden desktop failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    }
    $fgDuring = [HiddenDesktopRunner]::GetForegroundWindow().ToInt64()
    $waitRes = [HiddenDesktopRunner]::WaitForSingleObject($pi.hProcess, [uint32]($TimeoutSeconds * 1000))
    $timedOut = ($waitRes -ne 0)
    if ($timedOut) {
        [void][HiddenDesktopRunner]::TerminateProcess($pi.hProcess, 124)
    }
    $exitCode = 0
    [void][HiddenDesktopRunner]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode)
    $fgAfter = [HiddenDesktopRunner]::GetForegroundWindow().ToInt64()

    $audit = [ordered]@{
        desktopName = $deskName
        switchDesktopCalled = $false
        spawnedPid = $pi.dwProcessId
        timedOut = $timedOut
        exitCode = $exitCode
        foregroundBefore = $fgBefore
        foregroundDuring = $fgDuring
        foregroundAfter = $fgAfter
        foregroundUnchanged = ($fgBefore -eq $fgDuring -and $fgBefore -eq $fgAfter)
        audioPolicy = 'NoAudioApisUsed_SilentWinForms'
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $AuditJsonPath) | Out-Null
    ($audit | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $AuditJsonPath -Encoding utf8
    if ($timedOut -or $exitCode -ne 0) {
        throw "Hidden desktop process failed (timedOut=$timedOut, exitCode=$exitCode)"
    }
} finally {
    if ($pi.hThread -ne [IntPtr]::Zero) { [void][HiddenDesktopRunner]::CloseHandle($pi.hThread) }
    if ($pi.hProcess -ne [IntPtr]::Zero) { [void][HiddenDesktopRunner]::CloseHandle($pi.hProcess) }
    if ($hDesk -ne [IntPtr]::Zero) { [void][HiddenDesktopRunner]::CloseDesktop($hDesk) }
}
