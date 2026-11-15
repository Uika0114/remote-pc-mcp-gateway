param(
    [string]$ConfigPath = "",
    [string]$VpsHost = "",
    [Alias("SshPort")][int]$VpsPort = 0,
    [string]$VpsUser = "",
    [string]$Domain = "",
    [string]$SshKeyPath = "",
    [string]$AllowedRoot = "",
    [int]$GatewayPort = 8787,
    [int]$HttpPort = 80,
    [int]$HttpsPort = 443,
    [switch]$TlsInternal,
    [switch]$NoSystemd,
    [string]$DestRoot = "",
    [string]$TlsCertPath = "",
    [string]$TlsKeyPath = ""
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $repoRoot 'config\config.local.json'
}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ConfigPath) | Out-Null
if (-not (Test-Path -LiteralPath $ConfigPath)) {
    Copy-Item -LiteralPath (Join-Path $repoRoot 'config\config.example.json') -Destination $ConfigPath -Force
}

function New-RandomHex([int]$ByteCount) {
    $buf = New-Object byte[] $ByteCount
    [Security.Cryptography.RandomNumberGenerator]::Fill($buf)
    return ([BitConverter]::ToString($buf).Replace('-', '').ToLowerInvariant())
}

function New-RandomUrlToken([int]$ByteCount = 24) {
    $buf = New-Object byte[] $ByteCount
    [Security.Cryptography.RandomNumberGenerator]::Fill($buf)
    return ([Convert]::ToBase64String($buf).Replace('+', '-').Replace('/', '_').TrimEnd('='))
}

$cfg = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
if (-not $cfg.vps) {
    $cfg | Add-Member -NotePropertyName 'vps' -NotePropertyValue ([pscustomobject]@{
        host = ''; sshPort = 22; user = 'root'; domain = ''; sshKeyPath = ''
        remoteFsPort = 27618; remoteChromeMcpPort = 27619; remoteWorkbenchPort = 27623; httpsPort = 443
    }) -Force
}
if (-not $cfg.guardsAndHooks) {
    $cfg | Add-Member -NotePropertyName 'guardsAndHooks' -NotePropertyValue ([pscustomobject]@{
        enableDeleteGuard = $true; enableTrayNotifications = $false; visionBackend = 'auto'; geminiApiKey = ''; openaiApiKey = ''
    }) -Force
}

# Apply CLI overrides if provided
if ($VpsHost) { $cfg.vps.host = $VpsHost.Trim() }
if ($VpsPort -gt 0) { $cfg.vps.sshPort = $VpsPort }
if ($VpsUser) { $cfg.vps.user = $VpsUser.Trim() }
if ($Domain) { $cfg.vps.domain = $Domain.Trim() }
if ($SshKeyPath) { $cfg.vps.sshKeyPath = $SshKeyPath.Trim() }
if ($AllowedRoot) {
    if (-not $cfg.allowedRoots -or $cfg.allowedRoots.Count -eq 0) {
        $cfg.allowedRoots = @($AllowedRoot)
    } elseif ($cfg.allowedRoots -notcontains $AllowedRoot) {
        $cfg.allowedRoots = @($AllowedRoot) + @($cfg.allowedRoots)
    }
}
$cfg.connectionMode = 'vps-ssh'
if (-not $PSBoundParameters.ContainsKey('HttpsPort') -and $cfg.vps.httpsPort) { $HttpsPort = [int]$cfg.vps.httpsPort }
if (-not $PSBoundParameters.ContainsKey('GatewayPort') -and $cfg.vps.gatewayPort) { $GatewayPort = [int]$cfg.vps.gatewayPort }
if (-not $PSBoundParameters.ContainsKey('HttpPort') -and $cfg.vps.httpPort) { $HttpPort = [int]$cfg.vps.httpPort }
if (-not $DestRoot) { $DestRoot = [string]$cfg.vps.destRoot }
if (-not $TlsCertPath) { $TlsCertPath = [string]$cfg.vps.tlsCertPath }
if (-not $TlsKeyPath) { $TlsKeyPath = [string]$cfg.vps.tlsKeyPath }
if (-not ($cfg.vps.PSObject.Properties.Name -contains 'httpsPort')) {
    $cfg.vps | Add-Member -NotePropertyName 'httpsPort' -NotePropertyValue $HttpsPort -Force
} else {
    $cfg.vps.httpsPort = $HttpsPort
}

# Provision persistent secrets once on first run
if (-not $cfg.gateway.secret -or $cfg.gateway.secret -eq 'GENERATE_ON_FIRST_RUN') { $cfg.gateway.secret = New-RandomHex 24 }
if (-not $cfg.gateway.oauthSigningKey -or $cfg.gateway.oauthSigningKey -eq 'GENERATE_ON_FIRST_RUN') { $cfg.gateway.oauthSigningKey = New-RandomHex 32 }
if (-not $cfg.gateway.approvalKey -or $cfg.gateway.approvalKey -eq 'GENERATE_ON_FIRST_RUN') { $cfg.gateway.approvalKey = New-RandomUrlToken 24 }
if (-not $cfg.tokens.fsToken -or $cfg.tokens.fsToken -eq 'GENERATE_ON_FIRST_RUN') { $cfg.tokens.fsToken = New-RandomHex 32 }
if (-not $cfg.tokens.workbenchToken -or $cfg.tokens.workbenchToken -eq 'GENERATE_ON_FIRST_RUN') { $cfg.tokens.workbenchToken = New-RandomHex 32 }

$vps = $cfg.vps
if (-not $vps.host -or $vps.host -eq '203.0.113.10') {
    if ($VpsHost -ne '203.0.113.10') {
        throw 'VPS IPv4 / Host is required (set in Wizard Step 1 or pass -VpsHost <IP>).'
    }
}
$port = if ($vps.sshPort) { [int]$vps.sshPort } else { 22 }
$user = if ($vps.user) { [string]$vps.user } else { 'root' }

# Resolve SSH private key: explicit config -> default user keys -> generate new keypair with explicit instruction
if (-not $vps.sshKeyPath -or -not (Test-Path -LiteralPath $vps.sshKeyPath)) {
    $defaultCandidates = @(
        (Join-Path $HOME '.ssh\id_ed25519'),
        (Join-Path $HOME '.ssh\id_rsa')
    )
    $existingDefault = $defaultCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($existingDefault -and -not $vps.sshKeyPath) {
        $vps.sshKeyPath = $existingDefault
    } elseif ($vps.sshKeyPath -and -not (Test-Path -LiteralPath $vps.sshKeyPath)) {
        throw "Configured SSH private key file does not exist: $($vps.sshKeyPath)"
    } else {
        $sshDir = Join-Path $HOME '.ssh\remote-pc-mcp'
        New-Item -ItemType Directory -Force -Path $sshDir | Out-Null
        $keyFile = Join-Path $sshDir ("vps_{0}_ed25519" -f ($vps.host -replace '[^0-9A-Za-z]', '_'))
        if (-not (Test-Path -LiteralPath $keyFile)) {
            & ssh-keygen.exe -t ed25519 -N "" -f $keyFile | Out-Null
            & icacls.exe $keyFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" "SYSTEM:(F)" "Administrators:(F)" | Out-Null
        }
        $vps.sshKeyPath = $keyFile
        ($cfg | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $ConfigPath -Encoding utf8
        $pubLine = (Get-Content -Raw -LiteralPath "$keyFile.pub").Trim()
        throw "Generated new SSH keypair at $keyFile. Add this public key to ~/.ssh/authorized_keys on $($vps.host) first, or select an existing authorized SSH private key:`n$pubLine"
    }
}

$resolvedDomain = if ($vps.domain -and $vps.domain -ne 'mcp.203-0-113-10.sslip.io') {
    [string]$vps.domain
} elseif ($vps.host -match '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$') {
    "mcp.{0}.sslip.io" -f ($vps.host -replace '\.', '-')
} else {
    [string]$vps.host
}
$cfg.vps.domain = $resolvedDomain
($cfg | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $ConfigPath -Encoding utf8

function ConvertTo-BashSingleQuoted([string]$Val) {
    return "'" + ([string]$Val -replace "'", "'""'""'") + "'"
}

$gh = $cfg.guardsAndHooks
$gwMode = if ($cfg.gateway.mode) { [string]$cfg.gateway.mode } else { 'readwrite' }
$enCmd = if ($cfg.gateway.enableCommands -eq $false) { '0' } else { '1' }
$enChr = if ($cfg.gateway.enableChrome -eq $false) { '0' } else { '1' }
$enCtx = if ($cfg.gateway.enableContextTools) { '1' } else { '0' }
$enGuard = if ($gh.enableDeleteGuard -eq $false) { '0' } else { '1' }
$visMode = if ($gh.visionBackend) { [string]$gh.visionBackend } else { 'auto' }
$wsRoot = if ($cfg.allowedRoots -and $cfg.allowedRoots.Count -gt 0) { [string]$cfg.allowedRoots[0] } else { 'C:/Projects' }
$fsRemotePort = if ($vps.remoteFsPort) { [int]$vps.remoteFsPort } else { 27618 }
$chrRemotePort = if ($vps.remoteChromeMcpPort) { [int]$vps.remoteChromeMcpPort } else { 27619 }
$wbRemotePort = if ($vps.remoteWorkbenchPort) { [int]$vps.remoteWorkbenchPort } else { 27623 }

$extraFlags = @()
if ($TlsInternal) { $extraFlags += '--tls-internal' }
if ($NoSystemd -or $DestRoot) { $extraFlags += '--no-systemd' }
if ($DestRoot) { $extraFlags += @('--dest-root', (ConvertTo-BashSingleQuoted $DestRoot)) }
if ($TlsCertPath) { $extraFlags += @('--tls-cert', (ConvertTo-BashSingleQuoted $TlsCertPath)) }
if ($TlsKeyPath) { $extraFlags += @('--tls-key', (ConvertTo-BashSingleQuoted $TlsKeyPath)) }
$remoteStage = "/tmp/rmcp-stage-$([guid]::NewGuid().ToString('N'))"

$stageRoot = Join-Path ([IO.Path]::GetTempPath()) ("mcp-gw-src-{0}" -f [guid]::NewGuid().ToString('N'))
$stageTar = Join-Path ([IO.Path]::GetTempPath()) ("mcp-gw-deploy-{0}.tar.gz" -f [guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Force -Path (Join-Path $stageRoot 'gateway'), (Join-Path $stageRoot 'deploy') | Out-Null
    Get-ChildItem -LiteralPath (Join-Path $repoRoot 'gateway') -File | Where-Object { $_.Extension -in @('.mjs', '.json') } | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $stageRoot "gateway\$($_.Name)") -Force
    }
    Copy-Item -LiteralPath (Join-Path $repoRoot 'deploy\install-vps.sh') -Destination (Join-Path $stageRoot 'deploy\install-vps.sh') -Force
    & tar.exe -czf $stageTar -C $stageRoot gateway deploy/install-vps.sh
    $sshBaseArgs = @(
        '-i', $vps.sshKeyPath,
        '-p', [string]$port,
        '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', "UserKnownHostsFile=$(Join-Path (Split-Path -Parent $ConfigPath) 'vps-known-hosts')",
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=15',
        "$user@$($vps.host)"
    )
    $installArgs = @(
        '--src-dir', "$remoteStage/gateway",
        '--domain', (ConvertTo-BashSingleQuoted $resolvedDomain),
        '--gateway-port', [string]$GatewayPort,
        '--ssh-port', [string]$port,
        '--http-port', [string]$HttpPort,
        '--https-port', [string]$HttpsPort,
        '--fs-port', [string]$fsRemotePort,
        '--chrome-port', [string]$chrRemotePort,
        '--workbench-port', [string]$wbRemotePort,
        '--secret', (ConvertTo-BashSingleQuoted $cfg.gateway.secret),
        '--signing-key', (ConvertTo-BashSingleQuoted $cfg.gateway.oauthSigningKey),
        '--approval-key', (ConvertTo-BashSingleQuoted $cfg.gateway.approvalKey),
        '--fs-token', (ConvertTo-BashSingleQuoted $cfg.tokens.fsToken),
        '--workbench-token', (ConvertTo-BashSingleQuoted $cfg.tokens.workbenchToken),
        '--instance-label', (ConvertTo-BashSingleQuoted $cfg.instanceLabel),
        '--workspace-root', (ConvertTo-BashSingleQuoted $wsRoot),
        '--mode', (ConvertTo-BashSingleQuoted $gwMode),
        '--enable-commands', $enCmd,
        '--enable-chrome', $enChr,
        '--enable-context-tools', $enCtx,
        '--enable-delete-guard', $enGuard,
        '--vision-backend', (ConvertTo-BashSingleQuoted $visMode),
        '--gemini-api-key', (ConvertTo-BashSingleQuoted ([string]$gh.geminiApiKey)),
        '--openai-api-key', (ConvertTo-BashSingleQuoted ([string]$gh.openaiApiKey))
    ) + $extraFlags

    $remoteCmd = "set -e; mkdir $remoteStage; trap 'rm -rf $remoteStage' EXIT; tar --warning=no-unknown-keyword -xzf - -C $remoteStage; sed -i 's/\r$//' $remoteStage/deploy/install-vps.sh; bash $remoteStage/deploy/install-vps.sh $($installArgs -join ' ')"
    $allArgs = $sshBaseArgs + @($remoteCmd)
    $bytes = [IO.File]::ReadAllBytes($stageTar)
    $psi = [Diagnostics.ProcessStartInfo]::new((Get-Command ssh.exe).Source)
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    foreach ($a in $allArgs) { [void]$psi.ArgumentList.Add($a) }
    $p = [Diagnostics.Process]::Start($psi)
    $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $p.StandardInput.Close()
    $out = $p.StandardOutput.ReadToEnd()
    $err = $p.StandardError.ReadToEnd()
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { throw "VPS install failed (exit $($p.ExitCode)): $err $out" }
    $summary = ($out.Trim() -split "\r?\n")[-1] | ConvertFrom-Json
    if (-not $summary.installed) { throw "VPS installer did not confirm completion." }
    Write-Output "VPS deployment completed: $resolvedDomain (HTTPS $HttpsPort)."
} finally {
    if (Test-Path -LiteralPath $stageTar) {
        [IO.File]::Delete($stageTar)
    }
    if (Test-Path -LiteralPath $stageRoot) {
        [IO.Directory]::Delete($stageRoot, $true)
    }
}
