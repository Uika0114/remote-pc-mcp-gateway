param(
    [Parameter(Mandatory)][string]$ConfigPath,
    [Parameter(Mandatory)][string]$StateDir
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $repoRoot 'windows\bridge\tunnel-process.ps1')

$cfg = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
$vps = $cfg.vps
$sshUser = if ($vps.user) { [string]$vps.user } else { 'root' }
$target = "{0}@{1}" -f $sshUser, $vps.host
$port = if ($vps.sshPort) { [int]$vps.sshPort } else { 22 }
$pem = [string]$vps.sshKeyPath
$logsDir = Join-Path $StateDir 'logs'
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$sshArgs = @(
    '-i', $pem,
    '-p', [string]$port,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', "UserKnownHostsFile=$(Join-Path (Split-Path -Parent $ConfigPath) 'vps-known-hosts')",
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-R', ("127.0.0.1:{0}:127.0.0.1:{1}" -f [int]$vps.remoteFsPort, [int]$cfg.localPorts.fsBearer),
    '-R', ("127.0.0.1:{0}:127.0.0.1:{1}" -f [int]$vps.remoteChromeMcpPort, [int]$cfg.localPorts.chromeMcp),
    '-R', ("127.0.0.1:{0}:127.0.0.1:{1}" -f [int]$vps.remoteWorkbenchPort, [int]$cfg.localPorts.workbench),
    '-N',
    $target
)

while ($true) {
    $run = $null
    try {
        $run = Start-TunnelSshProcess -SshArguments $sshArgs `
            -OutputPath (Join-Path $logsDir 'ssh-tunnel.out.log') `
            -ErrorPath (Join-Path $logsDir 'ssh-tunnel.err.log')
        $run.Process.WaitForExit()
    } catch {
        Add-Content -LiteralPath (Join-Path $logsDir 'ssh-tunnel.err.log') -Value ("[{0}] {1}" -f (Get-Date -Format o), $_.Exception.Message)
    } finally {
        if ($run) {
            try { $run.Output.Dispose(); $run.ErrorOutput.Dispose(); $run.Process.Dispose() } catch {}
        }
    }
    Start-Sleep -Seconds 3
}
