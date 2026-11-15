$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$toolsDir = Join-Path $repoRoot 'tools'
New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
Set-Location -LiteralPath $repoRoot

$dotnetExe = Join-Path $toolsDir 'dotnet\dotnet.exe'
if (-not (Test-Path -LiteralPath $dotnetExe)) {
    $systemDotnet = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    $hasSdk8 = $systemDotnet -and ((& $systemDotnet.Source --list-sdks) -match '^8\.')
    if ($hasSdk8) {
        $dotnetExe = $systemDotnet.Source
    } else {
        Write-Output 'Installing .NET 8 SDK inside this project (no system installation)...'
        $installer = Join-Path $toolsDir 'dotnet-install.ps1'
        Invoke-WebRequest -Uri 'https://dot.net/v1/dotnet-install.ps1' -OutFile $installer
        & $installer -Channel '8.0' -InstallDir (Join-Path $toolsDir 'dotnet') -NoPath -Architecture x64
        if (-not (Test-Path -LiteralPath $dotnetExe)) { throw '.NET SDK installation did not produce dotnet.exe.' }
        Remove-Item -LiteralPath $installer
    }
}
$env:DOTNET_ROOT = Split-Path -Parent $dotnetExe
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:PATH = "$env:DOTNET_ROOT;$toolsDir;" + $env:PATH

$cloudflared = Join-Path $toolsDir 'cloudflared.exe'
if (-not (Test-Path -LiteralPath $cloudflared)) {
    Write-Output 'Downloading Cloudflared into this project...'
    Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $cloudflared
}
& $cloudflared --version
if ($LASTEXITCODE -ne 0) { throw 'Cloudflared executable check failed.' }

& npm.cmd run setup:deps
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
& npm.cmd run patch:chrome
if ($LASTEXITCODE -ne 0) { throw 'Chrome MCP patch verification failed.' }
& $dotnetExe build './windows/ai-workbench/native/WorkbenchJob.csproj' --configfile './windows/ai-workbench/native/NuGet.Config' -c Release -o './windows/ai-workbench/bin'
if ($LASTEXITCODE -ne 0) { throw 'Workbench build failed.' }
Write-Output 'Setup completed. Project-local dependencies are ready.'
