# delete-guard.ps1 — Mandatory Two-Step Destructive Delete Guard Hook
# Compatible with Remote PC MCP Gateway (AI Workbench) and local CLI agents (Claude Code / Codex / Gemini / Antigravity / Cursor / Grok).
#
# Behavior:
#   1st destructive command attempt -> BLOCKED with a structured verification checklist (fingerprint stored for 10 minutes).
#   Exact same command resent within 10 minutes -> ALLOWED once (fingerprint consumed immediately).
#   Non-destructive commands -> ALLOWED with zero interruption.
[CmdletBinding()]
param(
    [ValidateSet('claude', 'grok', 'codex', 'cursor', 'antigravity')]
    [string]$Flavor = 'antigravity',
    [string]$StateDir = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)

$GuardRoot = if (-not [string]::IsNullOrWhiteSpace($StateDir)) {
    $StateDir
} elseif (-not [string]::IsNullOrWhiteSpace($env:AI_WORKBENCH_GUARD_DIR)) {
    $env:AI_WORKBENCH_GUARD_DIR
} else {
    Join-Path $PSScriptRoot 'state\delete-guard'
}

$StatePath = Join-Path $GuardRoot 'state.json'
$LogPath   = Join-Path $GuardRoot 'delete-guard.log'
$TtlSeconds = 600

$Danger = @(
    @('(?i)\brm\s+(?:-[a-z]*\s+)*-{1,2}[a-z]*r[a-z]*\b',        'rm -r/-rf'),
    @('(?i)\brm\s+-[a-z]*f[a-z]*r[a-z]*\b',                     'rm -fr'),
    @('(?i)Remove-Item\b[^\r\n|;]*-(Recurse|Force)\b',          'Remove-Item -Recurse/-Force'),
    @('(?i)\brmdir\s+/s\b',                                     'rmdir /s'),
    @('(?i)\brd\s+/s\b',                                        'rd /s'),
    @('(?i)\bdel\s+/[sq]\b',                                    'del /s|/q'),
    @('(?i)\[System\.IO\.Directory\]::Delete',                  'Directory::Delete'),
    @('(?i)shutil\.rmtree',                                     'shutil.rmtree'),
    @('(?i)git\s+(?:-C\s+\S+\s+)?reset\s+--hard',               'git reset --hard'),
    @('(?i)git\s+(?:-C\s+\S+\s+)?clean\s+-[a-z]*f',             'git clean -f'),
    @('(?i)git\s+(?:-C\s+\S+\s+)?restore\b',                    'git restore'),
    @('(?i)git\s+(?:-C\s+\S+\s+)?checkout\s+--\s',              'git checkout -- ')
)

$Bulk = @(
    @('(?i)-SkipLast\b',                                        '-SkipLast'),
    @('(?i)Get-ChildItem[^\r\n]*\|[^\r\n]*Remove-Item',         'Get-ChildItem | Remove-Item'),
    @('(?i)Sort-Object[^\r\n]*\|[^\r\n]*Remove-Item',           'Sort-Object | Remove-Item'),
    @('\*',                                                     'Wildcard *')
)

function Write-GuardLog([string]$Line) {
    try {
        if (-not (Test-Path -LiteralPath $GuardRoot)) { New-Item -ItemType Directory -Path $GuardRoot -Force | Out-Null }
        Add-Content -LiteralPath $LogPath -Value ("{0}  [{1}] {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Flavor, $Line) -Encoding utf8
    } catch { }
}

function Get-GuardState {
    try {
        if (-not (Test-Path -LiteralPath $StatePath)) { return @{} }
        $raw = Get-Content -LiteralPath $StatePath -Raw -Encoding utf8
        if ([string]::IsNullOrWhiteSpace($raw)) { return @{} }
        $obj = $raw | ConvertFrom-Json
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $out = @{}
        foreach ($p in $obj.PSObject.Properties) {
            if (($now - [double]$p.Value) -lt $TtlSeconds) { $out[$p.Name] = [double]$p.Value }
        }
        return $out
    } catch {
        Write-GuardLog ("GETSTATE-ERR {0}" -f $_.Exception.Message)
        return @{}
    }
}

function Set-GuardState($Table) {
    try {
        if (-not (Test-Path -LiteralPath $GuardRoot)) { New-Item -ItemType Directory -Path $GuardRoot -Force | Out-Null }
        $tmp = "$StatePath.$PID.tmp"
        ($Table | ConvertTo-Json -Compress) | Set-Content -LiteralPath $tmp -Encoding utf8
        Move-Item -LiteralPath $tmp -Destination $StatePath -Force
    } catch {
        Write-GuardLog ("SETSTATE-ERR {0}" -f $_.Exception.Message)
    }
}

function Remove-Heredoc([string]$Text) {
    $lines = $Text -split "`r?`n"
    $out = [System.Collections.Generic.List[string]]::new()
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $out.Add($lines[$i])
        $m = [regex]::Match($lines[$i], "<<-?\s*['""]?([A-Za-z_][A-Za-z0-9_]*)['""]?")
        if ($m.Success) {
            $tag = $m.Groups[1].Value
            $i++
            while ($i -lt $lines.Count -and $lines[$i].Trim() -ne $tag) { $i++ }
        }
    }
    return ($out -join "`n")
}

function Get-DecodedChunks([string]$Text) {
    $res = [System.Collections.Generic.List[string]]::new()
    foreach ($m in [regex]::Matches($Text, '(?i)[-/]EncodedCommand\s+([A-Za-z0-9+/=]{16,})')) {
        try { $res.Add([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($m.Groups[1].Value))) } catch { }
    }
    return $res
}

function Get-ReferencedScripts([string]$Text) {
    $res = [System.Collections.Generic.List[object]]::new()
    $execRef = '(?i)(?:^|[;&|]|&&|\|\||\bbash\b|\bsh\b|\bzsh\b|\bpwsh(?:\.exe)?\b|\bpowershell(?:\.exe)?\b|\bpython3?(?:\.exe)?\b|\bnode(?:\.exe)?\b|\bnpx\b|-File)\s*[''"]?(?<p>(?:[A-Za-z]:[/\\]|\.\.?[/\\]|/|[^\s''";|&)*?<>]+[/\\])?[^\s''";|&)*?<>]+\.(?:ps1|sh|py|bat|cmd))'
    foreach ($m in [regex]::Matches($Text, $execRef)) {
        $p = $m.Groups['p'].Value
        try {
            $full = [IO.Path]::GetFullPath($p)
            if ($full.StartsWith($GuardRoot, [StringComparison]::OrdinalIgnoreCase)) { continue }
            if ((Test-Path -LiteralPath $full -PathType Leaf) -and ((Get-Item -LiteralPath $full).Length -lt 400000)) {
                $res.Add([pscustomobject]@{
                    Path    = $full
                    Content = [string](Get-Content -LiteralPath $full -Raw -ErrorAction SilentlyContinue)
                })
            }
        } catch { }
    }
    return $res.ToArray()
}

function Test-Danger([string]$Cmd) {
    $parts = [System.Collections.Generic.List[object]]::new()
    $parts.Add([pscustomobject]@{ Origin = 'commandLine'; Text = (Remove-Heredoc $Cmd) })
    foreach ($c in (Get-DecodedChunks $Cmd)) {
        $parts.Add([pscustomobject]@{ Origin = 'EncodedCommand'; Text = [string]$c })
    }
    foreach ($s in @(Get-ReferencedScripts $Cmd)) {
        if ($null -ne $s -and $s.Path) {
            $parts.Add([pscustomobject]@{ Origin = ('script ' + $s.Path); Text = [string]$s.Content })
        }
    }
    foreach ($p in $parts) {
        $origin = [string]$p.Origin; $text = [string]$p.Text
        if ([string]::IsNullOrEmpty($text)) { continue }
        $hits = @()
        foreach ($d in $Danger) { if ([regex]::IsMatch($text, $d[0])) { $hits += $d[1] } }
        if ($hits.Count -eq 0) { continue }
        $lines = @()
        foreach ($ln in ($text -split "`r?`n")) {
            foreach ($d in $Danger) { if ([regex]::IsMatch($ln, $d[0])) { $lines += $ln.Trim(); break } }
        }
        $joined = ($lines -join "`n")
        foreach ($b in $Bulk) { if ([regex]::IsMatch($joined, $b[0])) { $hits += $b[1] } }
        return @{ hit = $true; hits = ($hits -join ', '); sample = $joined; origin = $origin }
    }
    return @{ hit = $false }
}

function Out-Allow {
    if ($Flavor -eq 'codex') { exit 0 }
    if ($Flavor -eq 'antigravity') {
        [Console]::Out.Write('{"decision":"allow"}')
        exit 0
    }
    [Console]::Out.Write('{"permission":"allow"}')
    exit 0
}

function Out-Deny([string]$Reason) {
    if ($Flavor -eq 'codex') {
        $co = [ordered]@{
            hookSpecificOutput = [ordered]@{
                hookEventName            = 'PreToolUse'
                permissionDecision       = 'deny'
                permissionDecisionReason = $Reason
            }
        }
        [Console]::Out.Write(($co | ConvertTo-Json -Compress -Depth 6))
        exit 0
    }
    if ($Flavor -eq 'antigravity') {
        $ao = [ordered]@{
            decision = 'deny'
            reason   = $Reason
        }
        [Console]::Out.Write(($ao | ConvertTo-Json -Compress -Depth 6))
        exit 0
    }
    $o = [ordered]@{
        permission         = 'deny'
        user_message       = 'Destructive delete paused for 2-step verification'
        agent_message      = $Reason
        decision           = 'block'
        reason             = $Reason
        hookSpecificOutput = [ordered]@{
            hookEventName            = 'PreToolUse'
            permissionDecision       = 'deny'
            permissionDecisionReason = $Reason
        }
    }
    [Console]::Out.Write(($o | ConvertTo-Json -Compress -Depth 6))
    exit 0
}

try {
    $stdinStream = [Console]::OpenStandardInput()
    $reader = [System.IO.StreamReader]::new($stdinStream, [System.Text.UTF8Encoding]::new($false))
    $raw = $reader.ReadToEnd()
    if ($raw) { $raw = $raw.TrimStart([char]0xFEFF) }
    if ([string]::IsNullOrWhiteSpace($raw)) { Out-Allow }
    $ev = $raw | ConvertFrom-Json

    $cmd = ''
    if ($ev.PSObject.Properties.Name -contains 'tool_input' -and $ev.tool_input) {
        if ($ev.tool_input.PSObject.Properties.Name -contains 'command') { $cmd = [string]$ev.tool_input.command }
    }
    if (-not $cmd -and ($ev.PSObject.Properties.Name -contains 'toolCall') -and $ev.toolCall -and ($ev.toolCall.PSObject.Properties.Name -contains 'args') -and $ev.toolCall.args) {
        $targs = $ev.toolCall.args
        if ($targs.PSObject.Properties.Name -contains 'CommandLine') { $cmd = [string]$targs.CommandLine }
        elseif ($targs.PSObject.Properties.Name -contains 'command') { $cmd = [string]$targs.command }
        elseif (($targs.PSObject.Properties.Name -contains 'Arguments') -and $targs.Arguments -and ($targs.Arguments.PSObject.Properties.Name -contains 'command')) { $cmd = [string]$targs.Arguments.command }
    }
    if (-not $cmd -and ($ev.PSObject.Properties.Name -contains 'command')) { $cmd = [string]$ev.command }
    if (-not $cmd) { Out-Allow }

    $r = Test-Danger $cmd
    if (-not $r.hit) { Out-Allow }

    $sha = [Security.Cryptography.SHA1]::Create()
    $fp = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($cmd)) | ForEach-Object { $_.ToString('x2') })

    $seen = Get-GuardState
    if ($seen.ContainsKey($fp)) {
        $seen.Remove($fp) | Out-Null
        Set-GuardState $seen
        Write-GuardLog ("PASS  verified | {0} | {1}" -f $r.hits, ($r.sample -replace "`r?`n", ' '))
        Out-Allow
    }

    $seen[$fp] = [double][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    Set-GuardState $seen
    Write-GuardLog ("HOLD  verify-required | source={0} | {1} | {2}" -f $r.origin, $r.hits, ($r.sample -replace "`r?`n", ' '))

    $msg = @"
[Delete Guard / 删除守卫] Destructive delete or git discard detected — paused for verification (涉及危险删除操作，请先二次核验):
Matched: $($r.hits) (source: $($r.origin))
$($r.sample)

Checklist / 复核要点:
1. Is the target path exact and strictly created/authorized in this task? (路径是否精确、是否属本轮目标？)
2. Can the scope be narrowed with -LiteralPath and without wildcards? (范围能否收窄？)
3. Once verified, resend the EXACT same command within 10 minutes to allow it once (one-time pass, consumed on use / 核验无误后 10 分钟内原样重发同一条命令即可单次放行，用完即焚).
"@
    Out-Deny $msg
}
catch {
    Write-GuardLog ("ERROR fail-closed: {0}" -f $_.Exception.Message)
    Out-Deny ("[Delete Guard / 删除守卫] Guard error (fail-closed): " + $_.Exception.Message)
}
