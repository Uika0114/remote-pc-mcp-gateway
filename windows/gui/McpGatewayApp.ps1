param(
    [string]$ConfigPath = "",
    [string]$StateDir = "",
    [ValidateSet("zh", "en")][string]$Lang = "",
    [ValidateSet("auto", "wizard1", "wizard2", "wizard3", "dashboard")][string]$RenderView = "auto",
    [string]$RenderToPng = "",
    [switch]$Sandbox,
    [switch]$StartInTray,
    [string]$DevTestResultJson = ""
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$toolsDir = Join-Path $repoRoot 'tools'
$env:PATH = "$toolsDir;$env:WINDIR\System32\OpenSSH;" + $env:PATH
function Set-ProjectRuntimeEnvironment {
    $dotnetDir = Join-Path $toolsDir 'dotnet'
    if (Test-Path -LiteralPath (Join-Path $dotnetDir 'dotnet.exe')) {
        $env:DOTNET_ROOT = $dotnetDir
    }
    $localCloudflared = Join-Path $toolsDir 'cloudflared.exe'
    if (Test-Path -LiteralPath $localCloudflared) { $env:CLOUDFLARED_EXE = $localCloudflared }
}
if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    $ConfigPath = Join-Path $repoRoot 'config\config.local.json'
}
if ([string]::IsNullOrWhiteSpace($StateDir)) {
    $StateDir = Join-Path $repoRoot 'state'
}

if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    if ($env:RMCP_GUI_STA_RESPAWN -ne '1') {
        $env:RMCP_GUI_STA_RESPAWN = '1'
        $pwshExe = (Get-Process -Id $PID).Path
        $reArgs = @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-ConfigPath', $ConfigPath, '-StateDir', $StateDir, '-RenderView', $RenderView)
        if ($Lang) { $reArgs += @('-Lang', $Lang) }
        if ($RenderToPng) { $reArgs += @('-RenderToPng', $RenderToPng) }
        if ($Sandbox) { $reArgs += '-Sandbox' }
        if ($StartInTray) { $reArgs += '-StartInTray' }
        if ($DevTestResultJson) { $reArgs += @('-DevTestResultJson', $DevTestResultJson) }
        $p = Start-Process -FilePath $pwshExe -WindowStyle Hidden -PassThru -ArgumentList $reArgs
        $p.WaitForExit()
        exit $p.ExitCode
    }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $ConfigPath) | Out-Null
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    $exampleCfg = Join-Path $repoRoot 'config\config.example.json'
    Copy-Item -LiteralPath $exampleCfg -Destination $ConfigPath -Force
}

$script:cfg = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
if (-not ($script:cfg.PSObject.Properties.Name -contains 'guardsAndHooks') -or -not $script:cfg.guardsAndHooks) {
    $script:cfg | Add-Member -NotePropertyName 'guardsAndHooks' -NotePropertyValue ([pscustomobject]@{
        enableDeleteGuard = $true
        enableTrayNotifications = $false
        notifyOnDeleteBlocked = $true
        notifyOnOAuthAuthorized = $true
        notifyOnServiceError = $true
        notifyOnTaskIdleComplete = $false
        idleCompleteSeconds = 25
        notificationHookCommand = ''
        visionBackend = 'auto'
        geminiApiKey = ''
        openaiApiKey = ''
    }) -Force
}
if (-not ($script:cfg.PSObject.Properties.Name -contains 'cloudflare') -or -not $script:cfg.cloudflare) {
    $script:cfg | Add-Member -NotePropertyName 'cloudflare' -NotePropertyValue ([pscustomobject]@{
        mode = 'quick'; namedTunnelToken = ''; publicHostname = ''
    }) -Force
}
if (-not ($script:cfg.PSObject.Properties.Name -contains 'vps') -or -not $script:cfg.vps) {
    $script:cfg | Add-Member -NotePropertyName 'vps' -NotePropertyValue ([pscustomobject]@{
        host = '203.0.113.10'; sshPort = 22; user = 'root'; domain = 'mcp.203-0-113-10.sslip.io'; sshKeyPath = ''
        remoteFsPort = 27618; remoteChromeMcpPort = 27619; remoteWorkbenchPort = 27623
    }) -Force
}
if ($Lang) { $script:cfg.language = $Lang }
if (-not $script:cfg.language) { $script:cfg.language = 'zh' }
$script:isZh = ($script:cfg.language -eq 'zh')
$script:isRenderOnly = -not [string]::IsNullOrWhiteSpace($RenderToPng)
$script:isDevTest = -not [string]::IsNullOrWhiteSpace($DevTestResultJson)

# Mutex isolation: sandbox uses hash of StateDir so live user instances are never touched
$mutexHash = [BitConverter]::ToString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($StateDir))).Replace('-', '').Substring(0, 12)
$mutexName = "Local\RemotePcMcpGui_$mutexHash"
$script:appMutex = $null
if (-not $script:isRenderOnly) {
    $createdNew = $false
    $script:appMutex = [Threading.Mutex]::new($false, $mutexName, [ref]$createdNew)
    if (-not $createdNew) {
        $script:appMutex.Dispose()
        return
    }
}

function New-RandomHexString([int]$ByteCount) {
    $buf = New-Object byte[] $ByteCount
    [Security.Cryptography.RandomNumberGenerator]::Fill($buf)
    return ([BitConverter]::ToString($buf).Replace('-', '').ToLowerInvariant())
}

function New-RandomUrlSafeString([int]$ByteCount = 24) {
    $buf = New-Object byte[] $ByteCount
    [Security.Cryptography.RandomNumberGenerator]::Fill($buf)
    return ([Convert]::ToBase64String($buf).Replace('+', '-').Replace('/', '_').TrimEnd('='))
}

function Save-AppConfig {
    ($script:cfg | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $ConfigPath -Encoding utf8
}

function Set-SafeClipboard([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return $false }
    if ($Sandbox -or $script:isRenderOnly -or $script:isDevTest) {
        Set-Content -LiteralPath (Join-Path $StateDir 'sandbox-clipboard.txt') -Value $Text -Encoding utf8
        return $true
    }
    try {
        [System.Windows.Forms.Clipboard]::SetText($Text)
        return $true
    } catch { return $false }
}

function Get-MaskedText([string]$Value, [string]$Kind = 'key') {
    if ([string]::IsNullOrWhiteSpace($Value) -or $Value -eq 'GENERATE_ON_FIRST_RUN') {
        return $(if ($script:isZh) { '（启动后自动生成高强度随机密钥）' } else { '(Auto-generated on first start)' })
    }
    if ($Kind -eq 'url') {
        return ($Value -replace '://([^/]+)/([^/]+)/mcp', '://$1/••••••••••••••••/mcp')
    }
    if ($Value.Length -le 8) { return '••••••••••••' }
    return ($Value.Substring(0, 4) + '••••••••••••••••' + $Value.Substring($Value.Length - 4))
}

function New-TrayIconBitmap([System.Drawing.Color]$MainColor) {
    $bmp = [System.Drawing.Bitmap]::new(64, 64)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $brush = [System.Drawing.SolidBrush]::new($MainColor)
    $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::White, 4)
    $g.FillEllipse($brush, 6, 6, 52, 52)
    $g.DrawEllipse($pen, 6, 6, 52, 52)
    $font = [System.Drawing.Font]::new('Segoe UI', 18, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = [System.Drawing.StringFormat]::new()
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $wBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::White)
    $g.DrawString('M', $font, $wBrush, [System.Drawing.RectangleF]::new(0, 1, 64, 64), $sf)
    $wBrush.Dispose(); $sf.Dispose(); $font.Dispose(); $pen.Dispose(); $brush.Dispose(); $g.Dispose()
    return $bmp
}

$i18n = @{
    zh = @{
        Title = 'Remote PC MCP 网关控制台'
        Subtitle = '让 ChatGPT 与 Google Gemini 安全连接并操作你的本机 Windows（零管理端口 · 原生小托盘）'
        StatusRunning = '● 运行中 · 公网入口已就绪'
        StatusStopped = '● 待启动 · 请点击启动或完成向导'
        StatusError = '● 异常 · 请检查服务日志'
        BtnToWizard = '配置向导'
        BtnToDash = '运行面板'
        LangBtn = 'English'
        Step1 = '① 接入模式与服务器'
        Step2 = '② 目录、守卫与可选通知'
        Step3 = '③ 环境体检与一键启动'
        ModeTitle = '选择公网接入方式（随时可切换）'
        ModeCfQuick = '免服务器公网隧道（Cloudflare Quick 临时体验 / Named 免费固定域名）'
        ModeCfQuickDesc = '无需购买 VPS 或注册账号；首次启动需联网初始化，也可在下方选填固定隧道 Token。'
        ModeVps = '自建 Linux VPS 生产常驻模式（SSH 反向隧道 + Caddy 自动 HTTPS 证书）'
        ModeVpsDesc = '一键部署到你的 Ubuntu/Debian 服务器，支持自定义域名或免买域名自动使用 sslip.io 固定地址。'
        LblInstance = '本机标识名'
        LblVpsIp = 'VPS IPv4 地址'
        LblVpsPort = 'SSH 端口'
        LblVpsUser = 'SSH 用户名'
        LblVpsDomain = 'VPS 域名（留空自动用 sslip.io）'
        LblSshKey = 'VPS SSH 私钥路径（留空自动用 ~/.ssh）'
        BtnBrowseKey = '浏览...'
        LblCfHost = '可选：Cloudflare 固定域名 (Named Tunnel)'
        LblCfTok = '可选：Named Tunnel Token（留空用免账号临时隧道）'
        RootsTitle = '允许 AI 访问的本机目录白名单（Allowed Roots · 越界请求强制拦截）'
        BtnAddRoot = '+ 添加目录'
        BtnRemoveRoot = '- 移除选中'
        ToolsTitle = '能力模块、安全守卫与可选通知设置'
        ChkFs = '文件读写、代码行级编辑与只读 Git 检查（fs_* / git_*）'
        ChkChrome = '共享 Chrome 浏览器控制（chrome_* · 强制按独立 pageId 隔离标签页）'
        ChkCmd = 'PowerShell 7 命令工作台（run_command · Job Object 进程树监护与干净退出自动复核）'
        ChkDelGuard = '危险删除强制二次复核守卫 Hook（默认开启 · 拦截 rm -rf / Remove-Item -Recurse 防误删）'
        ChkTrayNotify = '可选：开启托盘桌面通知（拦截/授权/异常提醒）'
        ChkCtx = '可选：公开本地技能索引（默认关闭）'
        LblVision = 'Gemini 识图后端（可选）'
        LblVisionKey = 'API Key（选填）'
        EnvTitle = '本机运行环境一键自检'
        DeployHint = '点击下方按钮将自动完成：依赖检查、C# 监护器构建、Chrome MCP 补丁校验、密钥生成并启动全套服务。'
        BtnOneClick = '⚡ 一键初始化并启动服务'
        BtnDeployVps = '🚀 一键部署到远程 VPS 并启动'
        BtnPrev = '← 上一步'
        BtnNext = '下一步 →'
        HealthTitle = '全链路实时健康状态'
        TileIngress = '公网入口'
        TileGateway = 'OAuth 网关'
        TileFs = '文件系统 MCP'
        TileChrome = 'Chrome MCP'
        TileWb = 'AI 工作台'
        CredTitle = 'ChatGPT / Gemini 连接凭据（默认打码保护，截图安全）'
        LblMcpUrl = 'MCP 服务器地址 (URL)'
        LblAppKey = '所有者授权密钥 (Approval Key)'
        BtnShow = '显示'
        BtnHide = '隐藏'
        BtnCopyUrl = '复制 MCP URL'
        BtnCopyKey = '复制 Approval Key'
        GuideLine = '接入提示：绑定后用 @ 选择应用并读取测试文件；多步骤任务优先使用 Task。功能取决于账号资格，Chat 也可支持自定义应用。'
        DashRootsTitle = '当前允许访问的本机工作区目录（支持 ↑/↓ 循环选择，按钮支持 ←/→ 循环导航）'
        BtnStart = '▶ 启动服务'
        BtnStop = '■ 停止服务'
        BtnBuild = '⚙ 安装依赖与构建'
        BtnOpenWiz = '✎ 修改向导配置'
        BtnHideTray = '↘ 缩到右下角托盘'
    }
    en = @{
        Title = 'Remote PC MCP Gateway'
        Subtitle = 'Connect OpenAI ChatGPT & Google Gemini to your Windows PC (Zero Admin Port · System Tray)'
        StatusRunning = '● Running · Public HTTPS Ready'
        StatusStopped = '● Stopped · Ready to Launch'
        StatusError = '● Error · Check Service Logs'
        BtnToWizard = 'Setup Wizard'
        BtnToDash = 'Dashboard'
        LangBtn = '中文'
        Step1 = '1. Ingress & Server'
        Step2 = '2. Folders, Guard & Alerts'
        Step3 = '3. Check & One-Click Start'
        ModeTitle = 'Select Public HTTPS Ingress Mode (Switchable Anytime)'
        ModeCfQuick = 'Serverless Cloudflare Tunnel (Quick Trial or Named Tunnel)'
        ModeCfQuickDesc = 'No VPS or account needed. First launch downloads dependencies; Named Tunnel fields are optional below.'
        ModeVps = 'Self-Hosted Linux VPS Mode (Persistent SSH Reverse Tunnel + Caddy Auto-HTTPS)'
        ModeVpsDesc = 'One-click deploys onto Ubuntu/Debian VPS with custom domain or zero-domain sslip.io TLS.'
        LblInstance = 'PC Label'
        LblVpsIp = 'VPS IPv4'
        LblVpsPort = 'SSH Port'
        LblVpsUser = 'SSH User'
        LblVpsDomain = 'VPS Domain (blank = auto sslip.io)'
        LblSshKey = 'VPS SSH Key Path (blank = auto ~/.ssh)'
        BtnBrowseKey = 'Browse'
        LblCfHost = 'Optional: Cloudflare Fixed Domain (Named Tunnel)'
        LblCfTok = 'Optional: Named Tunnel Token (blank = Quick Tunnel)'
        RootsTitle = 'Allowed Local Workspace Directories (Strict Path Sandbox)'
        BtnAddRoot = '+ Add Folder'
        BtnRemoveRoot = '- Remove Selected'
        ToolsTitle = 'Capabilities, Delete Guard & Optional Notifications'
        ChkFs = 'Filesystem Read/Write, Line Edits & Read-Only Git Inspection (fs_* / git_*)'
        ChkChrome = 'Shared Chrome Browser Automation (chrome_* · Strict Per-Tab pageId Isolation)'
        ChkCmd = 'PowerShell 7 AI Workbench (run_command · Job Object Guard & Clean-Exit Auto-Review)'
        ChkDelGuard = 'Mandatory 2-Step Delete Guard Hook (Default ON · Pauses destructive rm / Remove-Item)'
        ChkTrayNotify = 'Optional: System Tray Alerts (Guard / OAuth / Errors)'
        ChkCtx = 'Optional: Local Skill Index (Default OFF)'
        LblVision = 'Gemini Vision (Opt-in)'
        LblVisionKey = 'API Key (Opt.)'
        EnvTitle = 'Local Prerequisite Health Check'
        DeployHint = 'One-Click Launch automatically verifies dependencies, builds WorkbenchJob, patches Chrome MCP, generates keys, and starts the stack.'
        BtnOneClick = '⚡ One-Click Initialize & Start'
        BtnDeployVps = '🚀 One-Click Deploy to VPS & Start'
        BtnPrev = '← Back'
        BtnNext = 'Next →'
        HealthTitle = 'End-to-End Service Health'
        TileIngress = 'Public Ingress'
        TileGateway = 'OAuth Gateway'
        TileFs = 'Filesystem MCP'
        TileChrome = 'Chrome MCP'
        TileWb = 'AI Workbench'
        CredTitle = 'ChatGPT & Gemini Connection Credentials (Masked by Default)'
        LblMcpUrl = 'MCP Server URL'
        LblAppKey = 'Owner Approval Key'
        BtnShow = 'Show'
        BtnHide = 'Hide'
        BtnCopyUrl = 'Copy MCP URL'
        BtnCopyKey = 'Copy Approval Key'
        GuideLine = 'Tip: After connecting, select the app with @ and read a test file. Prefer Task for multi-step work. Availability depends on your account; custom apps can also work in Chat.'
        DashRootsTitle = 'Active Allowed Directories (↑/↓ wraparound in list, ←/→ wraparound across buttons)'
        BtnStart = '▶ Start Stack'
        BtnStop = '■ Stop Stack'
        BtnBuild = '⚙ Install & Build'
        BtnOpenWiz = '✎ Setup Wizard'
        BtnHideTray = '↘ Minimize to Tray'
    }
}

function T([string]$Key) {
    $langKey = if ($script:isZh) { 'zh' } else { 'en' }
    return $i18n[$langKey][$Key]
}

# Colors & Fonts
$colBg = [System.Drawing.Color]::FromArgb(244, 246, 251)
$colCard = [System.Drawing.Color]::White
$colBorder = [System.Drawing.Color]::FromArgb(218, 226, 240)
$colInk = [System.Drawing.Color]::FromArgb(20, 27, 45)
$colMuted = [System.Drawing.Color]::FromArgb(92, 106, 132)
$colPrimary = [System.Drawing.Color]::FromArgb(37, 99, 235)
$colPrimarySoft = [System.Drawing.Color]::FromArgb(234, 242, 255)
$colGreen = [System.Drawing.Color]::FromArgb(22, 163, 74)
$colGreenSoft = [System.Drawing.Color]::FromArgb(220, 252, 231)
$colGraySoft = [System.Drawing.Color]::FromArgb(241, 245, 249)
$colRed = [System.Drawing.Color]::FromArgb(220, 38, 38)

$fontH1 = [System.Drawing.Font]::new('Microsoft YaHei UI', 14, [System.Drawing.FontStyle]::Bold)
$fontH2 = [System.Drawing.Font]::new('Microsoft YaHei UI', 10.5, [System.Drawing.FontStyle]::Bold)
$fontBody = [System.Drawing.Font]::new('Microsoft YaHei UI', 9.2, [System.Drawing.FontStyle]::Regular)
$fontBold = [System.Drawing.Font]::new('Microsoft YaHei UI', 9.2, [System.Drawing.FontStyle]::Bold)
$fontSmall = [System.Drawing.Font]::new('Microsoft YaHei UI', 8.5, [System.Drawing.FontStyle]::Regular)
$fontMono = [System.Drawing.Font]::new('Consolas', 9.5, [System.Drawing.FontStyle]::Regular)

function Style-FlatButton([System.Windows.Forms.Button]$btn, [bool]$primary = $false) {
    $btn.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $btn.Font = $fontBold
    $btn.Cursor = [System.Windows.Forms.Cursors]::Hand
    if ($primary) {
        $btn.BackColor = $colPrimary
        $btn.ForeColor = [System.Drawing.Color]::White
        $btn.FlatAppearance.BorderColor = $colPrimary
        $btn.FlatAppearance.BorderSize = 2
    } else {
        $btn.BackColor = $colCard
        $btn.ForeColor = $colInk
        $btn.FlatAppearance.BorderColor = $colBorder
        $btn.FlatAppearance.BorderSize = 1
    }
    $btn.Add_GotFocus({
        param($s, $e)
        $s.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(29, 78, 216)
        $s.FlatAppearance.BorderSize = 2
    })
    $btn.Add_LostFocus({
        param($s, $e)
        if ($s.Tag -eq 'primary') {
            $s.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(37, 99, 235)
            $s.FlatAppearance.BorderSize = 2
        } else {
            $s.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(218, 226, 240)
            $s.FlatAppearance.BorderSize = 1
        }
    })
    if ($primary) { $btn.Tag = 'primary' }
}

function Register-HorizontalWrapGroup([System.Windows.Forms.Control[]]$Controls) {
    foreach ($ctrl in $Controls) {
        $ctrl.Add_PreviewKeyDown({
            param($s, $e)
            if ($e.KeyCode -in @([System.Windows.Forms.Keys]::Left, [System.Windows.Forms.Keys]::Right)) {
                $e.IsInputKey = $true
            }
        })
        $ctrl.Add_KeyDown({
            param($s, $e)
            if ($e.KeyCode -notin @([System.Windows.Forms.Keys]::Left, [System.Windows.Forms.Keys]::Right)) { return }
            $avail = @($Controls | Where-Object { $_.Visible -and $_.Enabled })
            if ($avail.Count -le 1) { $e.Handled = $true; return }
            $idx = [Array]::IndexOf($avail, $s)
            if ($idx -lt 0) { return }
            $nextIdx = if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Right) { ($idx + 1) % $avail.Count } else { ($idx - 1 + $avail.Count) % $avail.Count }
            $avail[$nextIdx].Focus() | Out-Null
            $e.Handled = $true
            $e.SuppressKeyPress = $true
        }.GetNewClosure())
    }
}

function Register-ListBoxWrap([System.Windows.Forms.ListBox]$ListBox) {
    $ListBox.Add_PreviewKeyDown({
        param($s, $e)
        if ($e.KeyCode -in @([System.Windows.Forms.Keys]::Up, [System.Windows.Forms.Keys]::Down)) {
            $e.IsInputKey = $true
        }
    })
    $ListBox.Add_KeyDown({
        param($s, $e)
        if ($s.Items.Count -le 1) { return }
        if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Up -and $s.SelectedIndex -le 0) {
            $s.SelectedIndex = $s.Items.Count - 1
            $e.Handled = $true; $e.SuppressKeyPress = $true
        } elseif ($e.KeyCode -eq [System.Windows.Forms.Keys]::Down -and $s.SelectedIndex -ge ($s.Items.Count - 1)) {
            $s.SelectedIndex = 0
            $e.Handled = $true; $e.SuppressKeyPress = $true
        }
    })
}

function New-CardPanel([int]$x, [int]$y, [int]$w, [int]$h) {
    $p = [System.Windows.Forms.Panel]::new()
    $p.SetBounds($x, $y, $w, $h)
    $p.BackColor = $colCard
    $p.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
    return $p
}

$form = [System.Windows.Forms.Form]::new()
$form.Text = 'Remote PC MCP Gateway'
$form.ClientSize = [System.Drawing.Size]::new(860, 600)
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedSingle
$form.MaximizeBox = $false
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.BackColor = $colBg
$form.Font = $fontBody
$form.KeyPreview = $true

# Header Card (24px outer margin on left/right)
$hdrPanel = New-CardPanel 24 18 812 72
$lblTitle = [System.Windows.Forms.Label]::new()
$lblTitle.SetBounds(18, 10, 345, 28)
$lblTitle.Font = $fontH1
$lblTitle.ForeColor = $colInk

$lblSubtitle = [System.Windows.Forms.Label]::new()
$lblSubtitle.SetBounds(20, 43, 580, 22)
$lblSubtitle.Font = $fontSmall
$lblSubtitle.ForeColor = $colMuted

$lblStatusPill = [System.Windows.Forms.Label]::new()
$lblStatusPill.SetBounds(372, 11, 228, 26)
$lblStatusPill.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$lblStatusPill.Font = $fontBold
$lblStatusPill.BackColor = $colGraySoft
$lblStatusPill.ForeColor = $colMuted

$btnSwitchView = [System.Windows.Forms.Button]::new()
$btnSwitchView.SetBounds(610, 18, 112, 34)
Style-FlatButton $btnSwitchView $false

$btnLang = [System.Windows.Forms.Button]::new()
$btnLang.SetBounds(730, 18, 66, 34)
Style-FlatButton $btnLang $false

$hdrPanel.Controls.AddRange(@($lblTitle, $lblSubtitle, $lblStatusPill, $btnSwitchView, $btnLang))
$form.Controls.Add($hdrPanel)

# ==================== VIEW 1: WIZARD CONTAINER ====================
$wizContainer = [System.Windows.Forms.Panel]::new()
$wizContainer.SetBounds(24, 102, 812, 478)
$wizContainer.BackColor = $colBg

$btnStep1 = [System.Windows.Forms.Button]::new(); $btnStep1.SetBounds(0, 0, 262, 36); Style-FlatButton $btnStep1 $true
$btnStep2 = [System.Windows.Forms.Button]::new(); $btnStep2.SetBounds(275, 0, 262, 36); Style-FlatButton $btnStep2 $false
$btnStep3 = [System.Windows.Forms.Button]::new(); $btnStep3.SetBounds(550, 0, 262, 36); Style-FlatButton $btnStep3 $false
Register-HorizontalWrapGroup @($btnStep1, $btnStep2, $btnStep3)
$wizContainer.Controls.AddRange(@($btnStep1, $btnStep2, $btnStep3))

# Wizard Step 1 Card (Ingress mode + VPS SSH Key picker + Optional Cloudflare Named Tunnel)
$cardStep1 = New-CardPanel 0 48 812 374
$lblModeTitle = [System.Windows.Forms.Label]::new(); $lblModeTitle.SetBounds(20, 12, 760, 22); $lblModeTitle.Font = $fontH2; $lblModeTitle.ForeColor = $colInk

$rbCfQuick = [System.Windows.Forms.RadioButton]::new(); $rbCfQuick.SetBounds(22, 38, 760, 24); $rbCfQuick.Font = $fontBold; $rbCfQuick.Checked = ($script:cfg.connectionMode -ne 'vps-ssh')
$lblCfDesc = [System.Windows.Forms.Label]::new(); $lblCfDesc.SetBounds(44, 62, 740, 20); $lblCfDesc.Font = $fontSmall; $lblCfDesc.ForeColor = $colMuted

$rbVps = [System.Windows.Forms.RadioButton]::new(); $rbVps.SetBounds(22, 88, 760, 24); $rbVps.Font = $fontBold; $rbVps.Checked = ($script:cfg.connectionMode -eq 'vps-ssh')
$lblVpsDesc = [System.Windows.Forms.Label]::new(); $lblVpsDesc.SetBounds(44, 112, 740, 20); $lblVpsDesc.Font = $fontSmall; $lblVpsDesc.ForeColor = $colMuted

$lblInst = [System.Windows.Forms.Label]::new(); $lblInst.SetBounds(22, 144, 210, 20); $lblInst.Font = $fontBold
$txtInst = [System.Windows.Forms.TextBox]::new(); $txtInst.SetBounds(22, 166, 210, 26); $txtInst.Font = $fontBody; $txtInst.Text = [string]$script:cfg.instanceLabel

$lblHost = [System.Windows.Forms.Label]::new(); $lblHost.SetBounds(248, 144, 200, 20); $lblHost.Font = $fontBold
$txtHost = [System.Windows.Forms.TextBox]::new(); $txtHost.SetBounds(248, 166, 200, 26); $txtHost.Font = $fontBody; $txtHost.Text = [string]$script:cfg.vps.host

$lblPort = [System.Windows.Forms.Label]::new(); $lblPort.SetBounds(464, 144, 110, 20); $lblPort.Font = $fontBold
$txtPort = [System.Windows.Forms.TextBox]::new(); $txtPort.SetBounds(464, 166, 110, 26); $txtPort.Font = $fontBody; $txtPort.Text = [string]$script:cfg.vps.sshPort

$lblUser = [System.Windows.Forms.Label]::new(); $lblUser.SetBounds(590, 144, 196, 20); $lblUser.Font = $fontBold
$txtUser = [System.Windows.Forms.TextBox]::new(); $txtUser.SetBounds(590, 166, 196, 26); $txtUser.Font = $fontBody; $txtUser.Text = [string]$script:cfg.vps.user

$lblDom = [System.Windows.Forms.Label]::new(); $lblDom.SetBounds(22, 204, 350, 20); $lblDom.Font = $fontBold
$txtDom = [System.Windows.Forms.TextBox]::new(); $txtDom.SetBounds(22, 226, 350, 26); $txtDom.Font = $fontBody; $txtDom.Text = [string]$script:cfg.vps.domain

$lblSshKey = [System.Windows.Forms.Label]::new(); $lblSshKey.SetBounds(388, 204, 398, 20); $lblSshKey.Font = $fontBold
$txtSshKey = [System.Windows.Forms.TextBox]::new(); $txtSshKey.SetBounds(388, 226, 310, 26); $txtSshKey.Font = $fontMono; $txtSshKey.Text = [string]$script:cfg.vps.sshKeyPath
$btnBrowseKey = [System.Windows.Forms.Button]::new(); $btnBrowseKey.SetBounds(706, 224, 80, 30); Style-FlatButton $btnBrowseKey $false

$lblCfHost = [System.Windows.Forms.Label]::new(); $lblCfHost.SetBounds(22, 266, 350, 20); $lblCfHost.Font = $fontBold
$txtCfHost = [System.Windows.Forms.TextBox]::new(); $txtCfHost.SetBounds(22, 288, 350, 26); $txtCfHost.Font = $fontBody; $txtCfHost.Text = [string]$script:cfg.cloudflare.publicHostname

$lblCfTok = [System.Windows.Forms.Label]::new(); $lblCfTok.SetBounds(388, 266, 398, 20); $lblCfTok.Font = $fontBold
$txtCfTok = [System.Windows.Forms.TextBox]::new(); $txtCfTok.SetBounds(388, 288, 398, 26); $txtCfTok.UseSystemPasswordChar = $true; $txtCfTok.Font = $fontMono; $txtCfTok.Text = [string]$script:cfg.cloudflare.namedTunnelToken

$cardStep1.Controls.AddRange(@($lblModeTitle, $rbCfQuick, $lblCfDesc, $rbVps, $lblVpsDesc, $lblInst, $txtInst, $lblHost, $txtHost, $lblPort, $txtPort, $lblUser, $txtUser, $lblDom, $txtDom, $lblSshKey, $txtSshKey, $btnBrowseKey, $lblCfHost, $txtCfHost, $lblCfTok, $txtCfTok))

# Wizard Step 2 Card (Directories + Capabilities + Default Delete Guard + Opt-in Notifications & Vision)
$cardStep2 = New-CardPanel 0 48 812 374
$lblRootsHdr = [System.Windows.Forms.Label]::new(); $lblRootsHdr.SetBounds(20, 12, 580, 22); $lblRootsHdr.Font = $fontH2
$lstWizRoots = [System.Windows.Forms.ListBox]::new(); $lstWizRoots.SetBounds(20, 38, 610, 88); $lstWizRoots.Font = $fontMono
Register-ListBoxWrap $lstWizRoots
$btnWizAddRoot = [System.Windows.Forms.Button]::new(); $btnWizAddRoot.SetBounds(646, 38, 144, 36); Style-FlatButton $btnWizAddRoot $false
$btnWizRemRoot = [System.Windows.Forms.Button]::new(); $btnWizRemRoot.SetBounds(646, 82, 144, 36); Style-FlatButton $btnWizRemRoot $false

$lblToolsHdr = [System.Windows.Forms.Label]::new(); $lblToolsHdr.SetBounds(20, 136, 760, 22); $lblToolsHdr.Font = $fontH2
$chkFs = [System.Windows.Forms.CheckBox]::new(); $chkFs.SetBounds(24, 162, 766, 24); $chkFs.Checked = $true; $chkFs.Enabled = $false
$chkChrome = [System.Windows.Forms.CheckBox]::new(); $chkChrome.SetBounds(24, 189, 766, 24); $chkChrome.Checked = [bool]$script:cfg.gateway.enableChrome
$chkCmd = [System.Windows.Forms.CheckBox]::new(); $chkCmd.SetBounds(24, 216, 766, 24); $chkCmd.Checked = [bool]$script:cfg.gateway.enableCommands
$chkDelGuard = [System.Windows.Forms.CheckBox]::new(); $chkDelGuard.SetBounds(24, 243, 766, 24); $chkDelGuard.Font = $fontBold; $chkDelGuard.ForeColor = $colPrimary; $chkDelGuard.Checked = ($script:cfg.guardsAndHooks.enableDeleteGuard -ne $false)
$chkTrayNotify = [System.Windows.Forms.CheckBox]::new(); $chkTrayNotify.SetBounds(24, 271, 418, 24); $chkTrayNotify.Checked = [bool]$script:cfg.guardsAndHooks.enableTrayNotifications
$chkCtx = [System.Windows.Forms.CheckBox]::new(); $chkCtx.SetBounds(452, 271, 338, 24); $chkCtx.Checked = [bool]$script:cfg.gateway.enableContextTools

$lblVision = [System.Windows.Forms.Label]::new(); $lblVision.SetBounds(24, 312, 175, 24); $lblVision.Font = $fontBold
$cmbVision = [System.Windows.Forms.ComboBox]::new(); $cmbVision.SetBounds(202, 309, 162, 28); $cmbVision.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList; $cmbVision.Font = $fontBody
[void]$cmbVision.Items.AddRange(@('auto', 'gemini-api', 'openai-api', 'cli-auto', 'disabled'))
$curVis = [string]$script:cfg.guardsAndHooks.visionBackend
$cmbVision.SelectedItem = if ($cmbVision.Items.Contains($curVis)) { $curVis } else { 'auto' }

$lblVisionKey = [System.Windows.Forms.Label]::new(); $lblVisionKey.SetBounds(380, 312, 120, 24); $lblVisionKey.Font = $fontBold
$txtVisionKey = [System.Windows.Forms.TextBox]::new(); $txtVisionKey.SetBounds(504, 309, 286, 28); $txtVisionKey.UseSystemPasswordChar = $true; $txtVisionKey.Font = $fontMono
$txtVisionKey.Text = if ($script:cfg.guardsAndHooks.geminiApiKey) { [string]$script:cfg.guardsAndHooks.geminiApiKey } else { [string]$script:cfg.guardsAndHooks.openaiApiKey }

$cardStep2.Controls.AddRange(@($lblRootsHdr, $lstWizRoots, $btnWizAddRoot, $btnWizRemRoot, $lblToolsHdr, $chkFs, $chkChrome, $chkCmd, $chkDelGuard, $chkTrayNotify, $chkCtx, $lblVision, $cmbVision, $lblVisionKey, $txtVisionKey))

# Wizard Step 3 Card
$cardStep3 = New-CardPanel 0 48 812 374
$lblEnvHdr = [System.Windows.Forms.Label]::new(); $lblEnvHdr.SetBounds(20, 16, 760, 24); $lblEnvHdr.Font = $fontH2
$lblEnvBadges = [System.Windows.Forms.Label]::new(); $lblEnvBadges.SetBounds(20, 48, 770, 34); $lblEnvBadges.Font = $fontBold; $lblEnvBadges.BackColor = $colPrimarySoft; $lblEnvBadges.ForeColor = $colPrimary; $lblEnvBadges.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft; $lblEnvBadges.Padding = [System.Windows.Forms.Padding]::new(12, 0, 0, 0)
$lblDeployHint = [System.Windows.Forms.Label]::new(); $lblDeployHint.SetBounds(20, 96, 770, 36); $lblDeployHint.Font = $fontBody; $lblDeployHint.ForeColor = $colMuted
$btnOneClickStart = [System.Windows.Forms.Button]::new(); $btnOneClickStart.SetBounds(20, 140, 370, 44); Style-FlatButton $btnOneClickStart $true
$btnOneClickVps = [System.Windows.Forms.Button]::new(); $btnOneClickVps.SetBounds(410, 140, 380, 44); Style-FlatButton $btnOneClickVps $false
Register-HorizontalWrapGroup @($btnOneClickStart, $btnOneClickVps)
$txtDeployLog = [System.Windows.Forms.TextBox]::new(); $txtDeployLog.SetBounds(20, 198, 770, 156); $txtDeployLog.Multiline = $true; $txtDeployLog.ReadOnly = $true; $txtDeployLog.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical; $txtDeployLog.Font = $fontMono; $txtDeployLog.BackColor = [System.Drawing.Color]::FromArgb(17, 24, 39); $txtDeployLog.ForeColor = [System.Drawing.Color]::FromArgb(226, 232, 240)
$cardStep3.Controls.AddRange(@($lblEnvHdr, $lblEnvBadges, $lblDeployHint, $btnOneClickStart, $btnOneClickVps, $txtDeployLog))

$btnWizPrev = [System.Windows.Forms.Button]::new(); $btnWizPrev.SetBounds(0, 434, 130, 38); Style-FlatButton $btnWizPrev $false
$btnWizNext = [System.Windows.Forms.Button]::new(); $btnWizNext.SetBounds(682, 434, 130, 38); Style-FlatButton $btnWizNext $true
$wizContainer.Controls.AddRange(@($cardStep1, $cardStep2, $cardStep3, $btnWizPrev, $btnWizNext))
$form.Controls.Add($wizContainer)

# ==================== VIEW 2: DASHBOARD CONTAINER ====================
$dashContainer = [System.Windows.Forms.Panel]::new()
$dashContainer.SetBounds(24, 102, 812, 478)
$dashContainer.BackColor = $colBg

# Health Strip Card
$cardHealth = New-CardPanel 0 0 812 104
$lblHealthHdr = [System.Windows.Forms.Label]::new(); $lblHealthHdr.SetBounds(18, 10, 320, 22); $lblHealthHdr.Font = $fontH2
$lblSafetyBadge = [System.Windows.Forms.Label]::new(); $lblSafetyBadge.SetBounds(348, 10, 446, 22); $lblSafetyBadge.Font = $fontSmall; $lblSafetyBadge.ForeColor = $colPrimary; $lblSafetyBadge.TextAlign = [System.Drawing.ContentAlignment]::MiddleRight
$cardHealth.Controls.AddRange(@($lblHealthHdr, $lblSafetyBadge))

$script:healthTiles = @()
for ($i = 0; $i -lt 5; $i++) {
    $tile = [System.Windows.Forms.Panel]::new()
    $tile.SetBounds(18 + ($i * 157), 38, 147, 54)
    $tile.BackColor = $colGraySoft
    $tName = [System.Windows.Forms.Label]::new(); $tName.SetBounds(10, 6, 127, 20); $tName.Font = $fontBold; $tName.ForeColor = $colInk
    $tVal = [System.Windows.Forms.Label]::new(); $tVal.SetBounds(10, 28, 127, 20); $tVal.Font = $fontSmall; $tVal.ForeColor = $colMuted
    $tile.Controls.AddRange(@($tName, $tVal))
    $cardHealth.Controls.Add($tile)
    $script:healthTiles += [pscustomobject]@{ Panel = $tile; NameLabel = $tName; ValLabel = $tVal }
}

# Credentials Card
$cardCred = New-CardPanel 0 116 812 164
$lblCredHdr = [System.Windows.Forms.Label]::new(); $lblCredHdr.SetBounds(18, 12, 760, 22); $lblCredHdr.Font = $fontH2

$lblUrlCap = [System.Windows.Forms.Label]::new(); $lblUrlCap.SetBounds(18, 44, 195, 24); $lblUrlCap.Font = $fontBold
$txtMcpUrl = [System.Windows.Forms.TextBox]::new(); $txtMcpUrl.SetBounds(216, 42, 340, 28); $txtMcpUrl.ReadOnly = $true; $txtMcpUrl.Font = $fontMono; $txtMcpUrl.BackColor = $colGraySoft
$btnToggleUrl = [System.Windows.Forms.Button]::new(); $btnToggleUrl.SetBounds(564, 39, 68, 32); Style-FlatButton $btnToggleUrl $false
$btnCopyUrl = [System.Windows.Forms.Button]::new(); $btnCopyUrl.SetBounds(640, 39, 154, 32); Style-FlatButton $btnCopyUrl $true

$lblKeyCap = [System.Windows.Forms.Label]::new(); $lblKeyCap.SetBounds(18, 84, 195, 24); $lblKeyCap.Font = $fontBold
$txtAppKey = [System.Windows.Forms.TextBox]::new(); $txtAppKey.SetBounds(216, 82, 340, 28); $txtAppKey.ReadOnly = $true; $txtAppKey.Font = $fontMono; $txtAppKey.BackColor = $colGraySoft
$btnToggleKey = [System.Windows.Forms.Button]::new(); $btnToggleKey.SetBounds(564, 79, 68, 32); Style-FlatButton $btnToggleKey $false
$btnCopyKey = [System.Windows.Forms.Button]::new(); $btnCopyKey.SetBounds(640, 79, 154, 32); Style-FlatButton $btnCopyKey $false
Register-HorizontalWrapGroup @($btnToggleUrl, $btnCopyUrl)
Register-HorizontalWrapGroup @($btnToggleKey, $btnCopyKey)

$lblGuideLine = [System.Windows.Forms.Label]::new(); $lblGuideLine.SetBounds(18, 124, 776, 30); $lblGuideLine.Font = $fontSmall; $lblGuideLine.ForeColor = $colMuted
$cardCred.Controls.AddRange(@($lblCredHdr, $lblUrlCap, $txtMcpUrl, $btnToggleUrl, $btnCopyUrl, $lblKeyCap, $txtAppKey, $btnToggleKey, $btnCopyKey, $lblGuideLine))

# Roots & Actions Card
$cardBottom = New-CardPanel 0 292 812 184
$lblDashRootsHdr = [System.Windows.Forms.Label]::new(); $lblDashRootsHdr.SetBounds(18, 10, 770, 22); $lblDashRootsHdr.Font = $fontH2
$lstDashRoots = [System.Windows.Forms.ListBox]::new(); $lstDashRoots.SetBounds(18, 36, 776, 82); $lstDashRoots.Font = $fontMono
Register-ListBoxWrap $lstDashRoots

$btnStartStack = [System.Windows.Forms.Button]::new(); $btnStartStack.SetBounds(18, 130, 146, 38); Style-FlatButton $btnStartStack $true
$btnStopStack = [System.Windows.Forms.Button]::new(); $btnStopStack.SetBounds(174, 130, 140, 38); Style-FlatButton $btnStopStack $false
$btnBuildStack = [System.Windows.Forms.Button]::new(); $btnBuildStack.SetBounds(324, 130, 160, 38); Style-FlatButton $btnBuildStack $false
$btnGoWizard = [System.Windows.Forms.Button]::new(); $btnGoWizard.SetBounds(494, 130, 146, 38); Style-FlatButton $btnGoWizard $false
$btnHideTray = [System.Windows.Forms.Button]::new(); $btnHideTray.SetBounds(650, 130, 144, 38); Style-FlatButton $btnHideTray $false
$btnStartStack.Name = 'btnStartStack'
$btnStopStack.Name = 'btnStopStack'
$btnBuildStack.Name = 'btnBuildStack'
$btnGoWizard.Name = 'btnGoWizard'
$btnHideTray.Name = 'btnHideTray'

Register-HorizontalWrapGroup @($btnStartStack, $btnStopStack, $btnBuildStack, $btnGoWizard, $btnHideTray)
$cardBottom.Controls.AddRange(@($lblDashRootsHdr, $lstDashRoots, $btnStartStack, $btnStopStack, $btnBuildStack, $btnGoWizard, $btnHideTray))

$dashContainer.Controls.AddRange(@($cardHealth, $cardCred, $cardBottom))
$form.Controls.Add($dashContainer)

function Disable-ControlMnemonics([System.Windows.Forms.Control]$parent) {
    foreach ($c in $parent.Controls) {
        if ($null -ne $c.PSObject.Properties['UseMnemonic']) {
            $c.UseMnemonic = $false
        }
        if ($c.Controls.Count -gt 0) {
            Disable-ControlMnemonics $c
        }
    }
}
Disable-ControlMnemonics $form

# State variables
$script:currentMainView = 'dashboard'
$script:currentWizStep = 1
$script:showUrlPlain = $false
$script:showKeyPlain = $false
$script:rawMcpUrl = 'https://quick-bridge-demo.trycloudflare.com/4f9a82c1d0e7b3a5/mcp'
$script:rawApprovalKey = [string]$script:cfg.gateway.approvalKey
$script:stackProc = $null
$script:asyncJob = $null
$script:buttonClickCounter = 0
$script:devAddRootPath = ''
$script:devBrowseKeyPath = ''
$script:devBuildTriggered = $false
$script:devVpsDeployTriggered = $false
$script:tray = $null
$script:seenEventIds = [System.Collections.Generic.HashSet[string]]::new()
$script:eventCursorPrimed = $false

function Append-DeployLog([string]$Line) {
    if ([string]::IsNullOrWhiteSpace($Line)) { return }
    $stamp = (Get-Date).ToString('HH:mm:ss')
    $txtDeployLog.AppendText("[$stamp] $Line`r`n")
}

function Test-StackDependenciesReady {
    $gwMods = Test-Path -LiteralPath (Join-Path $repoRoot 'gateway\node_modules')
    $winMods = Test-Path -LiteralPath (Join-Path $repoRoot 'windows\node_modules')
    $wbBin = Test-Path -LiteralPath (Join-Path $repoRoot 'windows\ai-workbench\bin\WorkbenchJob.exe')
    return ($gwMods -and $winMods -and $wbBin)
}

function Start-StackBackgroundProcess {
    Set-ProjectRuntimeEnvironment
    $stackScript = Join-Path $repoRoot 'windows\bridge\stack-manager.mjs'
    $script:stackProc = Start-Process -FilePath 'node.exe' -WindowStyle Hidden -PassThru -ArgumentList @($stackScript, '--config', $ConfigPath, '--state-dir', $StateDir)
    Append-DeployLog "Started stack-manager (PID $($script:stackProc.Id))."
}

function Start-AsyncTaskToLog([string]$FileName, [string[]]$Arguments, [scriptblock]$OnSuccess) {
    if ($null -ne $script:asyncJob -and -not $script:asyncJob.Process.HasExited) {
        Append-DeployLog 'Another background build/deploy task is currently running...'
        return
    }
    $psi = [Diagnostics.ProcessStartInfo]::new($FileName)
    Set-ProjectRuntimeEnvironment
    $psi.WorkingDirectory = $repoRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    foreach ($a in $Arguments) { [void]$psi.ArgumentList.Add($a) }
    $proc = [Diagnostics.Process]::Start($psi)
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $timer = [System.Windows.Forms.Timer]::new()
    $timer.Interval = 300
    $script:asyncJob = [pscustomobject]@{ Process = $proc; OutTask = $outTask; ErrTask = $errTask; Timer = $timer; OnSuccess = $OnSuccess }
    $timer.Add_Tick({
        if (-not $script:asyncJob.Process.HasExited) { return }
        $script:asyncJob.Timer.Stop()
        $script:asyncJob.Timer.Dispose()
        $code = $script:asyncJob.Process.ExitCode
        $o = $script:asyncJob.OutTask.GetAwaiter().GetResult()
        $e = $script:asyncJob.ErrTask.GetAwaiter().GetResult()
        $cb = $script:asyncJob.OnSuccess
        $script:asyncJob.Process.Dispose()
        $script:asyncJob = $null
        if ($o) { Append-DeployLog ($o.Trim()) }
        if ($e) { Append-DeployLog ($e.Trim()) }
        $lblEnvBadges.Text = Check-LocalEnvSummary
        if ($code -eq 0) {
            Append-DeployLog 'Task completed successfully (exit 0).'
            if ($null -ne $cb) { & $cb }
        } else {
            Append-DeployLog "Task failed with exit code $code."
        }
    })
    $timer.Start()
}

function Sync-ControlsToConfig {
    $script:cfg.instanceLabel = $txtInst.Text.Trim()
    $cfHost = $txtCfHost.Text.Trim()
    $cfTok = $txtCfTok.Text.Trim()
    if ($rbVps.Checked) {
        $script:cfg.connectionMode = 'vps-ssh'
    } elseif ($cfHost -and $cfTok) {
        $script:cfg.connectionMode = 'cloudflare-named'
        $script:cfg.cloudflare.mode = 'named'
    } else {
        $script:cfg.connectionMode = 'cloudflare-quick'
        $script:cfg.cloudflare.mode = 'quick'
    }
    $script:cfg.cloudflare.publicHostname = $cfHost
    $script:cfg.cloudflare.namedTunnelToken = $cfTok
    $script:cfg.vps.host = $txtHost.Text.Trim()
    $portNum = 22
    [void][int]::TryParse($txtPort.Text.Trim(), [ref]$portNum)
    $script:cfg.vps.sshPort = $portNum
    $script:cfg.vps.user = $txtUser.Text.Trim()
    $script:cfg.vps.domain = $txtDom.Text.Trim()
    $script:cfg.vps.sshKeyPath = $txtSshKey.Text.Trim()
    $script:cfg.gateway.enableChrome = [bool]$chkChrome.Checked
    $script:cfg.gateway.enableCommands = [bool]$chkCmd.Checked
    $script:cfg.gateway.enableContextTools = [bool]$chkCtx.Checked
    $script:cfg.guardsAndHooks.enableDeleteGuard = [bool]$chkDelGuard.Checked
    $script:cfg.guardsAndHooks.enableTrayNotifications = [bool]$chkTrayNotify.Checked
    if ($cmbVision.SelectedItem) {
        $script:cfg.guardsAndHooks.visionBackend = [string]$cmbVision.SelectedItem
    }
    $visKey = $txtVisionKey.Text.Trim()
    if ($script:cfg.guardsAndHooks.visionBackend -eq 'openai-api') {
        $script:cfg.guardsAndHooks.openaiApiKey = $visKey
    } elseif ($visKey) {
        $script:cfg.guardsAndHooks.geminiApiKey = $visKey
    }
    Save-AppConfig
}

function Sync-RootsListBoxes {
    $lstWizRoots.Items.Clear()
    $lstDashRoots.Items.Clear()
    foreach ($r in @($script:cfg.allowedRoots)) {
        [void]$lstWizRoots.Items.Add([string]$r)
        [void]$lstDashRoots.Items.Add([string]$r)
    }
    if ($lstWizRoots.Items.Count -gt 0) { $lstWizRoots.SelectedIndex = 0 }
    if ($lstDashRoots.Items.Count -gt 0) { $lstDashRoots.SelectedIndex = 0 }
}

function Check-LocalEnvSummary {
    $nodeOk = [bool](Get-Command node.exe -ErrorAction SilentlyContinue)
    $pwshOk = [bool](Get-Command pwsh.exe -ErrorAction SilentlyContinue)
    $sshOk = [bool](Get-Command ssh.exe -ErrorAction SilentlyContinue)
    $dotnetOk = [bool](Get-Command dotnet.exe -ErrorAction SilentlyContinue)
    $wbExe = Test-Path -LiteralPath (Join-Path $repoRoot 'windows\ai-workbench\bin\WorkbenchJob.exe')
    $cfOk = [bool](Get-Command cloudflared.exe -ErrorAction SilentlyContinue)
    if ($script:isZh) {
        return ("Node: {0}  |  PWSH 7: {1}  |  SSH: {2}  |  .NET: {3}  |  WorkbenchJob: {4}  |  Cloudflared: {5}" -f $(if($nodeOk){'就绪 ✓'}else{'缺失 ✗'}), $(if($pwshOk){'就绪 ✓'}else{'缺失 ✗'}), $(if($sshOk){'就绪 ✓'}else{'缺失 ✗'}), $(if($dotnetOk){'就绪 ✓'}else{'缺失 ✗'}), $(if($wbExe){'已编译 ✓'}else{'待构建'}), $(if($cfOk){'已装 ✓'}else{'可选'}))
    }
    return ("Node: {0}  |  PWSH 7: {1}  |  SSH: {2}  |  .NET: {3}  |  WorkbenchJob: {4}  |  Cloudflared: {5}" -f $(if($nodeOk){'OK ✓'}else{'Missing ✗'}), $(if($pwshOk){'OK ✓'}else{'Missing ✗'}), $(if($sshOk){'OK ✓'}else{'Missing ✗'}), $(if($dotnetOk){'OK ✓'}else{'Missing ✗'}), $(if($wbExe){'Built ✓'}else{'Pending'}), $(if($cfOk){'OK ✓'}else{'Opt.'}))
}

function Set-WizardStep([int]$Step) {
    $script:currentWizStep = [Math]::Clamp($Step, 1, 3)
    $cardStep1.Visible = ($script:currentWizStep -eq 1)
    $cardStep2.Visible = ($script:currentWizStep -eq 2)
    $cardStep3.Visible = ($script:currentWizStep -eq 3)
    Style-FlatButton $btnStep1 ($script:currentWizStep -eq 1)
    Style-FlatButton $btnStep2 ($script:currentWizStep -eq 2)
    Style-FlatButton $btnStep3 ($script:currentWizStep -eq 3)
    $btnWizPrev.Enabled = ($script:currentWizStep -gt 1)
    $btnWizNext.Enabled = ($script:currentWizStep -lt 3)
}

function Set-MainView([string]$ViewName) {
    $script:currentMainView = $ViewName
    $wizContainer.Visible = ($ViewName -eq 'wizard')
    $dashContainer.Visible = ($ViewName -eq 'dashboard')
    $btnSwitchView.Text = if ($ViewName -eq 'wizard') { T 'BtnToDash' } else { T 'BtnToWizard' }
}

$script:lastStatusMtimeTicks = -1L
$script:lastStatusSnapshot = $null
$script:lastUiPaintedVisible = $false
$script:lastCfgGuardSig = ''

function Refresh-StatusFromState([switch]$Force) {
    $statusFile = Join-Path $StateDir 'runtime-status.json'
    $mtimeTicks = 0L
    if (Test-Path -LiteralPath $statusFile) {
        try { $mtimeTicks = (Get-Item -LiteralPath $statusFile).LastWriteTimeUtc.Ticks } catch { $mtimeTicks = 0L }
    }
    $guardOn = ($script:cfg.guardsAndHooks.enableDeleteGuard -ne $false)
    $notifyOn = [bool]$script:cfg.guardsAndHooks.enableTrayNotifications
    $cfgSig = "$guardOn|$notifyOn|$($script:isZh)|$($script:showUrlPlain)|$($script:showKeyPlain)"

    $fileChanged = ($mtimeTicks -ne $script:lastStatusMtimeTicks)
    $cfgChanged = ($cfgSig -ne $script:lastCfgGuardSig)
    if (-not $Force -and -not $fileChanged -and -not $cfgChanged -and (-not $form.Visible -or $script:lastUiPaintedVisible)) {
        return
    }

    if ($fileChanged -or $Force) {
        $stFetched = $null
        if ($mtimeTicks -gt 0L) {
            try { $stFetched = Get-Content -Raw -LiteralPath $statusFile | ConvertFrom-Json } catch {}
        }
        $script:lastStatusSnapshot = $stFetched
        $script:lastStatusMtimeTicks = $mtimeTicks
    }
    $script:lastCfgGuardSig = $cfgSig
    $st = $script:lastStatusSnapshot

    $running = [bool]($st -and $st.phase -eq 'running')
    if ($st -and $st.mcpUrl) { $script:rawMcpUrl = [string]$st.mcpUrl }
    if ($st -and $st.approvalKey) { $script:rawApprovalKey = [string]$st.approvalKey }

    if ($st -and $st.recentEvents) {
        $activeIds = [System.Collections.Generic.HashSet[string]]::new()
        foreach ($ev in @($st.recentEvents)) {
            $evId = [string]$ev.id
            if ([string]::IsNullOrWhiteSpace($evId)) { continue }
            [void]$activeIds.Add($evId)
            if (-not $script:eventCursorPrimed) {
                [void]$script:seenEventIds.Add($evId)
                continue
            }
            if ($script:seenEventIds.Add($evId) -and $notifyOn -and $null -ne $script:tray) {
                $tipIcon = switch ([string]$ev.level) {
                    'error'   { [System.Windows.Forms.ToolTipIcon]::Error }
                    'warning' { [System.Windows.Forms.ToolTipIcon]::Warning }
                    default   { [System.Windows.Forms.ToolTipIcon]::Info }
                }
                try { $script:tray.ShowBalloonTip(5000, [string]$ev.title, [string]$ev.message, $tipIcon) } catch {}
            }
        }
        if ($script:seenEventIds.Count -gt 250) {
            $script:seenEventIds.Clear()
            foreach ($aid in $activeIds) { [void]$script:seenEventIds.Add($aid) }
        }
        $script:eventCursorPrimed = $true
    } else {
        $script:eventCursorPrimed = $true
    }

    if (-not $Force -and -not $form.Visible) {
        $script:lastUiPaintedVisible = $false
        return
    }
    $script:lastUiPaintedVisible = $form.Visible

    if ($script:isZh) {
        $lblSafetyBadge.Text = ("删除守卫: {0}   |   托盘通知: {1}" -f $(if($guardOn){'已启用 ✓'}else{'已关闭'}), $(if($notifyOn){'已开启 🔔'}else{'按需可选'}))
    } else {
        $lblSafetyBadge.Text = ("Delete Guard: {0}   |   Tray Alerts: {1}" -f $(if($guardOn){'ON ✓'}else{'OFF'}), $(if($notifyOn){'ON 🔔'}else{'Opt-in'}))
    }

    if ($running) {
        $lblStatusPill.Text = T 'StatusRunning'
        $lblStatusPill.BackColor = $colGreenSoft
        $lblStatusPill.ForeColor = $colGreen
    } elseif ($st -and $st.phase -eq 'error') {
        $lblStatusPill.Text = T 'StatusError'
        $lblStatusPill.BackColor = [System.Drawing.Color]::FromArgb(254, 226, 226)
        $lblStatusPill.ForeColor = $colRed
    } else {
        $lblStatusPill.Text = T 'StatusStopped'
        $lblStatusPill.BackColor = $colGraySoft
        $lblStatusPill.ForeColor = $colMuted
    }

    $tileNames = @( (T 'TileIngress'), (T 'TileGateway'), (T 'TileFs'), (T 'TileChrome'), (T 'TileWb') )
    $tileStates = @(
        $(if ($st -and $st.services.tunnel.ok) { @{ ok=$true; txt=if($script:isZh){'在线 ✓'}else{'Online ✓'} } } else { @{ ok=$false; txt=if($script:isZh){'待机'}else{'Standby'} } }),
        $(if ($st -and $st.services.gateway.ok) { @{ ok=$true; txt=":$($st.services.gateway.port) ✓" } } else { @{ ok=$false; txt=":$($script:cfg.gateway.localPort)" } }),
        $(if ($st -and $st.services.fsMcp.ok) { @{ ok=$true; txt=":$($script:cfg.localPorts.fsBearer) ✓" } } else { @{ ok=$false; txt=":$($script:cfg.localPorts.fsBearer)" } }),
        $(if ($st -and $st.services.chromeMcp.ok) { @{ ok=$true; txt=":$($script:cfg.localPorts.chromeMcp) ✓" } } else { @{ ok=$false; txt=":$($script:cfg.localPorts.chromeMcp)" } }),
        $(if ($st -and $st.services.workbench.ok) { @{ ok=$true; txt=":$($script:cfg.localPorts.workbench) ✓" } } else { @{ ok=$false; txt=":$($script:cfg.localPorts.workbench)" } })
    )
    for ($i = 0; $i -lt 5; $i++) {
        $script:healthTiles[$i].NameLabel.Text = $tileNames[$i]
        $script:healthTiles[$i].ValLabel.Text = $tileStates[$i].txt
        if ($tileStates[$i].ok) {
            $script:healthTiles[$i].Panel.BackColor = $colGreenSoft
            $script:healthTiles[$i].ValLabel.ForeColor = $colGreen
        } else {
            $script:healthTiles[$i].Panel.BackColor = $colGraySoft
            $script:healthTiles[$i].ValLabel.ForeColor = $colMuted
        }
    }

    $txtMcpUrl.Text = if ($script:showUrlPlain) { $script:rawMcpUrl } else { Get-MaskedText $script:rawMcpUrl 'url' }
    $txtAppKey.Text = if ($script:showKeyPlain) { $script:rawApprovalKey } else { Get-MaskedText $script:rawApprovalKey 'key' }
}

function Apply-Language {
    $lblTitle.Text = T 'Title'
    $lblSubtitle.Text = T 'Subtitle'
    $btnLang.Text = T 'LangBtn'
    $btnStep1.Text = T 'Step1'
    $btnStep2.Text = T 'Step2'
    $btnStep3.Text = T 'Step3'
    $lblModeTitle.Text = T 'ModeTitle'
    $rbCfQuick.Text = T 'ModeCfQuick'
    $lblCfDesc.Text = T 'ModeCfQuickDesc'
    $rbVps.Text = T 'ModeVps'
    $lblVpsDesc.Text = T 'ModeVpsDesc'
    $lblInst.Text = T 'LblInstance'
    $lblHost.Text = T 'LblVpsIp'
    $lblPort.Text = T 'LblVpsPort'
    $lblUser.Text = T 'LblVpsUser'
    $lblDom.Text = T 'LblVpsDomain'
    $lblSshKey.Text = T 'LblSshKey'
    $btnBrowseKey.Text = T 'BtnBrowseKey'
    $lblCfHost.Text = T 'LblCfHost'
    $lblCfTok.Text = T 'LblCfTok'
    $lblRootsHdr.Text = T 'RootsTitle'
    $btnWizAddRoot.Text = T 'BtnAddRoot'
    $btnWizRemRoot.Text = T 'BtnRemoveRoot'
    $lblToolsHdr.Text = T 'ToolsTitle'
    $chkFs.Text = T 'ChkFs'
    $chkChrome.Text = T 'ChkChrome'
    $chkCmd.Text = T 'ChkCmd'
    $chkDelGuard.Text = T 'ChkDelGuard'
    $chkTrayNotify.Text = T 'ChkTrayNotify'
    $chkCtx.Text = T 'ChkCtx'
    $lblVision.Text = T 'LblVision'
    $lblVisionKey.Text = T 'LblVisionKey'
    $lblEnvHdr.Text = T 'EnvTitle'
    $lblEnvBadges.Text = Check-LocalEnvSummary
    $lblDeployHint.Text = T 'DeployHint'
    $btnOneClickStart.Text = T 'BtnOneClick'
    $btnOneClickVps.Text = T 'BtnDeployVps'
    $btnWizPrev.Text = T 'BtnPrev'
    $btnWizNext.Text = T 'BtnNext'
    $lblHealthHdr.Text = T 'HealthTitle'
    $lblCredHdr.Text = T 'CredTitle'
    $lblUrlCap.Text = T 'LblMcpUrl'
    $lblKeyCap.Text = T 'LblAppKey'
    $btnToggleUrl.Text = if ($script:showUrlPlain) { T 'BtnHide' } else { T 'BtnShow' }
    $btnCopyUrl.Text = T 'BtnCopyUrl'
    $btnToggleKey.Text = if ($script:showKeyPlain) { T 'BtnHide' } else { T 'BtnShow' }
    $btnCopyKey.Text = T 'BtnCopyKey'
    $lblGuideLine.Text = T 'GuideLine'
    $lblDashRootsHdr.Text = T 'DashRootsTitle'
    $btnStartStack.Text = T 'BtnStart'
    $btnStopStack.Text = T 'BtnStop'
    $btnBuildStack.Text = T 'BtnBuild'
    $btnGoWizard.Text = T 'BtnOpenWiz'
    $btnHideTray.Text = T 'BtnHideTray'
    $btnSwitchView.Text = if ($script:currentMainView -eq 'wizard') { T 'BtnToDash' } else { T 'BtnToWizard' }
    Refresh-StatusFromState -Force
}

# ==================== WIRE ALL INTERACTIVE EVENT HANDLERS ====================
$btnLang.Add_Click({
    $script:isZh = -not $script:isZh
    $script:cfg.language = if ($script:isZh) { 'zh' } else { 'en' }
    Save-AppConfig
    Apply-Language
})
$btnSwitchView.Add_Click({
    Sync-ControlsToConfig
    if ($script:currentMainView -eq 'wizard') { Set-MainView 'dashboard' } else { Set-MainView 'wizard' }
})
$btnGoWizard.Add_Click({ Set-MainView 'wizard'; Set-WizardStep 2 })
$btnStep1.Add_Click({ Sync-ControlsToConfig; Set-WizardStep 1 })
$btnStep2.Add_Click({ Sync-ControlsToConfig; Set-WizardStep 2 })
$btnStep3.Add_Click({ Sync-ControlsToConfig; Set-WizardStep 3 })
$btnWizPrev.Add_Click({ Sync-ControlsToConfig; Set-WizardStep ($script:currentWizStep - 1) })
$btnWizNext.Add_Click({ Sync-ControlsToConfig; Set-WizardStep ($script:currentWizStep + 1) })

foreach ($cb in @($chkChrome, $chkCmd, $chkDelGuard, $chkTrayNotify, $chkCtx)) {
    $cb.Add_CheckedChanged({
        if (-not $script:isRenderOnly) { Sync-ControlsToConfig; Refresh-StatusFromState -Force }
    })
}
$cmbVision.Add_SelectedIndexChanged({
    if (-not $script:isRenderOnly) { Sync-ControlsToConfig }
})

$btnBrowseKey.Add_Click({
    $script:buttonClickCounter++
    if ($Sandbox -or $script:isDevTest) {
        if ($script:devBrowseKeyPath) {
            $txtSshKey.Text = $script:devBrowseKeyPath
            Sync-ControlsToConfig
        }
        return
    }
    $ofd = [System.Windows.Forms.OpenFileDialog]::new()
    $sshFolder = Join-Path $HOME '.ssh'
    if (Test-Path -LiteralPath $sshFolder) { $ofd.InitialDirectory = $sshFolder }
    $ofd.Title = if ($script:isZh) { '选择 VPS SSH 私钥文件' } else { 'Select VPS SSH Private Key' }
    if ($ofd.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK) {
        $txtSshKey.Text = $ofd.FileName
        Sync-ControlsToConfig
    }
    $ofd.Dispose()
})

$btnWizAddRoot.Add_Click({
    $script:buttonClickCounter++
    if ($Sandbox -or $script:isDevTest) {
        if ($script:devAddRootPath -and ($script:cfg.allowedRoots -notcontains $script:devAddRootPath)) {
            $script:cfg.allowedRoots = @($script:cfg.allowedRoots) + @($script:devAddRootPath)
            Sync-RootsListBoxes
            Save-AppConfig
        }
        return
    }
    $fbd = [System.Windows.Forms.FolderBrowserDialog]::new()
    $fbd.Description = if ($script:isZh) { '选择允许 AI 访问的本机项目文件夹' } else { 'Select Workspace Folder Allowed for AI' }
    if ($fbd.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK -and $fbd.SelectedPath) {
        if ($script:cfg.allowedRoots -notcontains $fbd.SelectedPath) {
            $script:cfg.allowedRoots = @($script:cfg.allowedRoots) + @($fbd.SelectedPath)
            Sync-RootsListBoxes
            Save-AppConfig
        }
    }
    $fbd.Dispose()
})

$btnWizRemRoot.Add_Click({
    $script:buttonClickCounter++
    $selIdx = $lstWizRoots.SelectedIndex
    if ($selIdx -lt 0 -or $selIdx -ge $lstWizRoots.Items.Count) { return }
    $targetRoot = [string]$lstWizRoots.Items[$selIdx]
    $remaining = @($script:cfg.allowedRoots | Where-Object { [string]$_ -ne $targetRoot })
    $script:cfg.allowedRoots = $remaining
    Sync-RootsListBoxes
    Save-AppConfig
})

$btnToggleUrl.Add_Click({ $script:showUrlPlain = -not $script:showUrlPlain; Apply-Language })
$btnToggleKey.Add_Click({ $script:showKeyPlain = -not $script:showKeyPlain; Apply-Language })
$btnCopyUrl.Add_Click({ $script:buttonClickCounter++; [void](Set-SafeClipboard $script:rawMcpUrl) })
$btnCopyKey.Add_Click({ $script:buttonClickCounter++; [void](Set-SafeClipboard $script:rawApprovalKey) })

$btnBuildStack.Add_Click({
    $script:buttonClickCounter++
    Sync-ControlsToConfig
    if ($Sandbox -or $script:isDevTest) {
        $script:devBuildTriggered = $true
        Append-DeployLog '[DevTest] Install & Build pipeline triggered.'
        return
    }
    Set-MainView 'wizard'
    Set-WizardStep 3
    Append-DeployLog 'Running npm run setup (installing dependencies, patching Chrome MCP, building WorkbenchJob.exe)...'
    Start-AsyncTaskToLog 'cmd.exe' @('/c', 'npm', 'run', 'setup') {
        $lblEnvBadges.Text = Check-LocalEnvSummary
    }
})

$btnStartStack.Add_Click({
    $script:buttonClickCounter++
    Sync-ControlsToConfig
    if ($Sandbox -or $script:isDevTest) { return }
    if (-not (Test-StackDependenciesReady)) {
        Set-MainView 'wizard'
        Set-WizardStep 3
        Append-DeployLog 'First-run dependencies not built yet; running npm run setup automatically...'
        Start-AsyncTaskToLog 'cmd.exe' @('/c', 'npm', 'run', 'setup') {
            Start-StackBackgroundProcess
            Set-MainView 'dashboard'
        }
        return
    }
    Start-StackBackgroundProcess
})

$btnOneClickStart.Add_Click({
    $script:buttonClickCounter++
    Sync-ControlsToConfig
    if ($Sandbox -or $script:isDevTest) { return }
    if (-not (Test-StackDependenciesReady)) {
        Append-DeployLog 'Provisioning local dependencies & WorkbenchJob.exe (npm run setup)...'
        Start-AsyncTaskToLog 'cmd.exe' @('/c', 'npm', 'run', 'setup') {
            Start-StackBackgroundProcess
            Set-MainView 'dashboard'
        }
        return
    }
    Start-StackBackgroundProcess
    Set-MainView 'dashboard'
})

$btnOneClickVps.Add_Click({
    $script:buttonClickCounter++
    $rbVps.Checked = $true
    Sync-ControlsToConfig
    if ($Sandbox -or $script:isDevTest) {
        $script:devVpsDeployTriggered = $true
        Append-DeployLog '[DevTest] One-Click VPS deployment pipeline triggered.'
        return
    }
    if (-not $script:cfg.vps.host -or $script:cfg.vps.host -eq '203.0.113.10') {
        Append-DeployLog 'ERROR: Please enter your real VPS IPv4 address in Step 1 first.'
        Set-WizardStep 1
        return
    }
    $runDeploy = {
        $deployScript = Join-Path $repoRoot 'deploy\deploy-to-vps.ps1'
        $pwshExe = (Get-Process -Id $PID).Path
        Append-DeployLog "Deploying gateway to VPS $($script:cfg.vps.host):$($script:cfg.vps.sshPort)..."
        Start-AsyncTaskToLog $pwshExe @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $deployScript, '-ConfigPath', $ConfigPath) {
            $script:cfg = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
            $script:rawApprovalKey = [string]$script:cfg.gateway.approvalKey
            Start-StackBackgroundProcess
            Set-MainView 'dashboard'
        }
    }
    if (-not (Test-StackDependenciesReady)) {
        Append-DeployLog 'Building local Windows bridge components first (npm run setup)...'
        Start-AsyncTaskToLog 'cmd.exe' @('/c', 'npm', 'run', 'setup') $runDeploy
    } else {
        & $runDeploy
    }
})

$btnStopStack.Add_Click({
    $script:buttonClickCounter++
    $cmdFile = Join-Path $StateDir 'control-cmd.json'
    (@{ action = 'stop'; ts = (Get-Date -Format o) } | ConvertTo-Json) | Set-Content -LiteralPath $cmdFile -Encoding utf8
})

Sync-RootsListBoxes
$txtDeployLog.Text = "[Ready] Config: $ConfigPath`r`n[Ready] Mode: $($script:cfg.connectionMode)`r`n[Ready] Delete Guard: $(if($script:cfg.guardsAndHooks.enableDeleteGuard -ne $false){'ON'}else{'OFF'}) | Tray Alerts: $(if($script:cfg.guardsAndHooks.enableTrayNotifications){'ON'}else{'Opt-in OFF'})`r`n[Ready] Click One-Click Start (Cloudflare) or One-Click Deploy to VPS to launch."

if ($RenderView -eq 'wizard1') { Set-MainView 'wizard'; Set-WizardStep 1 }
elseif ($RenderView -eq 'wizard2') { Set-MainView 'wizard'; Set-WizardStep 2 }
elseif ($RenderView -eq 'wizard3') { Set-MainView 'wizard'; Set-WizardStep 3 }
elseif ($RenderView -eq 'dashboard') { Set-MainView 'dashboard' }
else {
    $isUnconfigured = ($script:cfg.gateway.secret -eq 'GENERATE_ON_FIRST_RUN')
    Set-MainView $(if ($isUnconfigured) { 'wizard' } else { 'dashboard' })
    Set-WizardStep 1
}
Apply-Language

# ==================== OFFSCREEN / HIDDEN-DESKTOP RENDER MODE (-RenderToPng) ====================
if ($script:isRenderOnly) {
    $form.Add_Shown({
        [System.Windows.Forms.Application]::DoEvents()
        foreach ($tb in @($txtMcpUrl, $txtAppKey, $txtInst, $txtCfHost, $txtCfTok, $txtHost, $txtPort, $txtUser, $txtDom, $txtSshKey, $txtVisionKey)) {
            if ($null -ne $tb) { $tb.SelectionStart = 0; $tb.SelectionLength = 0 }
        }
        [void]$btnSwitchView.Select()
        [System.Windows.Forms.Application]::DoEvents()
        $form.Refresh()
        [System.Windows.Forms.Application]::DoEvents()
        $bmp = [System.Drawing.Bitmap]::new($form.Width, $form.Height)
        $form.DrawToBitmap($bmp, [System.Drawing.Rectangle]::new(0, 0, $form.Width, $form.Height))
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $RenderToPng) | Out-Null
        $bmp.Save($RenderToPng, [System.Drawing.Imaging.ImageFormat]::Png)
        $bmp.Dispose()
        $form.Close()
    })
    [void]$form.ShowDialog()
    $form.Dispose()
    return
}

# ==================== HIDDEN DESKTOP AUTOMATED DEV VERIFICATION MODE ====================
if ($script:isDevTest) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DevKeyMsg {
    [DllImport("user32.dll")]
    public static extern IntPtr SendMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
    $WM_KEYDOWN = 0x0100
    $VK_LEFT = [IntPtr]0x25
    $VK_UP = [IntPtr]0x26
    $VK_RIGHT = [IntPtr]0x27
    $VK_DOWN = [IntPtr]0x28

    function Test-ChildBounds([System.Windows.Forms.Control]$Container) {
        foreach ($c in $Container.Controls) {
            if ($c.Left -lt 0 -or $c.Top -lt 0 -or $c.Right -gt $Container.ClientSize.Width -or $c.Bottom -gt $Container.ClientSize.Height) {
                return $false
            }
        }
        return $true
    }

    $form.Add_Shown({
        [System.Windows.Forms.Application]::DoEvents()

        # 1. Verify all 3 Wizard step cards + Dashboard cards have zero out-of-bounds controls
        $boundsOk = (Test-ChildBounds $hdrPanel) -and (Test-ChildBounds $cardStep1) -and (Test-ChildBounds $cardStep2) -and (Test-ChildBounds $cardStep3) -and (Test-ChildBounds $cardHealth) -and (Test-ChildBounds $cardCred) -and (Test-ChildBounds $cardBottom)

        # 2. Verify horizontal arrow wraparound on Dashboard buttons without auto-click
        Set-MainView 'dashboard'
        [System.Windows.Forms.Application]::DoEvents()
        $clicksBefore = $script:buttonClickCounter
        [void]$btnStartStack.Select()
        [System.Windows.Forms.Application]::DoEvents()
        $focusStart = $form.ActiveControl.Name

        [void][DevKeyMsg]::SendMessageW($form.ActiveControl.Handle, $WM_KEYDOWN, $VK_LEFT, [IntPtr]::Zero)
        [System.Windows.Forms.Application]::DoEvents()
        $focusAfterLeftWrap = $form.ActiveControl.Name

        [void][DevKeyMsg]::SendMessageW($form.ActiveControl.Handle, $WM_KEYDOWN, $VK_RIGHT, [IntPtr]::Zero)
        [System.Windows.Forms.Application]::DoEvents()
        $focusAfterRightWrap = $form.ActiveControl.Name
        $clicksAfterArrows = $script:buttonClickCounter

        # 3. Verify ListBox Up/Down wraparound
        $lstDashRoots.Items.Clear()
        [void]$lstDashRoots.Items.Add('C:\Projects\Alpha')
        [void]$lstDashRoots.Items.Add('C:\Projects\Beta')
        [void]$lstDashRoots.Items.Add('C:\Projects\Gamma')
        $lstDashRoots.SelectedIndex = 0
        [void]$lstDashRoots.Select()
        [System.Windows.Forms.Application]::DoEvents()
        [void][DevKeyMsg]::SendMessageW($lstDashRoots.Handle, $WM_KEYDOWN, $VK_UP, [IntPtr]::Zero)
        [System.Windows.Forms.Application]::DoEvents()
        $listIdxAfterUpWrap = $lstDashRoots.SelectedIndex
        [void][DevKeyMsg]::SendMessageW($lstDashRoots.Handle, $WM_KEYDOWN, $VK_DOWN, [IntPtr]::Zero)
        [System.Windows.Forms.Application]::DoEvents()
        $listIdxAfterDownWrap = $lstDashRoots.SelectedIndex

        # 4. Verify newly wired buttons: Browse SSH Key, Add/Remove Root, Rotate Key, Build Stack, Deploy VPS
        Set-MainView 'wizard'
        Set-WizardStep 1
        [System.Windows.Forms.Application]::DoEvents()
        $script:devBrowseKeyPath = 'C:\Users\Demo\.ssh\id_ed25519'
        $btnBrowseKey.PerformClick()
        [System.Windows.Forms.Application]::DoEvents()
        $browseKeyPersisted = ((Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json).vps.sshKeyPath -eq 'C:\Users\Demo\.ssh\id_ed25519')

        Set-WizardStep 2
        [System.Windows.Forms.Application]::DoEvents()
        $script:devAddRootPath = 'D:\Projects\SandboxAdded'
        $btnWizAddRoot.PerformClick()
        [System.Windows.Forms.Application]::DoEvents()
        $addedInCfg = ((Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json).allowedRoots -contains 'D:\Projects\SandboxAdded')
        $lstWizRoots.SelectedIndex = $lstWizRoots.Items.IndexOf('D:\Projects\SandboxAdded')
        $btnWizRemRoot.PerformClick()
        [System.Windows.Forms.Application]::DoEvents()
        $removedFromCfg = ((Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json).allowedRoots -notcontains 'D:\Projects\SandboxAdded')

        Set-WizardStep 3
        [System.Windows.Forms.Application]::DoEvents()
        $btnOneClickVps.PerformClick()
        [System.Windows.Forms.Application]::DoEvents()

        Set-MainView 'dashboard'
        [System.Windows.Forms.Application]::DoEvents()
        $btnBuildStack.PerformClick()
        [System.Windows.Forms.Application]::DoEvents()

        # 5. Verify Delete Guard ON by default & Tray Notification OFF by default + persistence on toggle
        $defaultGuardOn = [bool]$chkDelGuard.Checked
        $defaultNotifyOff = (-not [bool]$chkTrayNotify.Checked)
        $chkTrayNotify.Checked = $true
        [System.Windows.Forms.Application]::DoEvents()
        $savedCfg = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
        $persistedNotifyOn = [bool]$savedCfg.guardsAndHooks.enableTrayNotifications
        $chkTrayNotify.Checked = $false
        [System.Windows.Forms.Application]::DoEvents()

        $btnCopyUrl.PerformClick()
        [System.Windows.Forms.Application]::DoEvents()
        $sandboxClipFile = Join-Path $StateDir 'sandbox-clipboard.txt'

        $snapPath = Join-Path $StateDir 'hidden-desktop-dashboard.png'
        $bmp = [System.Drawing.Bitmap]::new($form.Width, $form.Height)
        $form.DrawToBitmap($bmp, [System.Drawing.Rectangle]::new(0, 0, $form.Width, $form.Height))
        $bmp.Save($snapPath, [System.Drawing.Imaging.ImageFormat]::Png)
        $bmp.Dispose()

        $report = [ordered]@{
            ok = $true
            allControlsInBounds = $boundsOk
            focusStart = $focusStart
            focusAfterLeftWrap = $focusAfterLeftWrap
            focusAfterRightWrap = $focusAfterRightWrap
            arrowMovedWithoutClick = ($clicksBefore -eq $clicksAfterArrows)
            listIdxAfterUpWrap = $listIdxAfterUpWrap
            listIdxAfterDownWrap = $listIdxAfterDownWrap
            browseKeyPersisted = $browseKeyPersisted
            addRootWorked = $addedInCfg
            remRootWorked = $removedFromCfg
            buildBtnWired = $script:devBuildTriggered
            vpsBtnWired = $script:devVpsDeployTriggered
            defaultGuardOn = $defaultGuardOn
            defaultNotifyOff = $defaultNotifyOff
            persistedNotifyOn = $persistedNotifyOn
            sandboxClipboardWritten = (Test-Path -LiteralPath $sandboxClipFile)
            screenshotPath = $snapPath
        }
        ($report | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $DevTestResultJson -Encoding utf8
        $form.Close()
    })
    [void]$form.ShowDialog()
    if ($script:appMutex) { $script:appMutex.Dispose() }
    return
}

# ==================== NORMAL INTERACTIVE + SYSTEM TRAY MODE ====================
$trayIconBmp = New-TrayIconBitmap $colPrimary
$script:tray = [System.Windows.Forms.NotifyIcon]::new()
$script:tray.Icon = [System.Drawing.Icon]::FromHandle($trayIconBmp.GetHicon())
$script:tray.Text = 'Remote PC MCP Gateway'
$script:tray.Visible = $true

$trayMenu = [System.Windows.Forms.ContextMenuStrip]::new()
$miOpen = $trayMenu.Items.Add('打开面板 / Open Panel')
$miCopyUrl = $trayMenu.Items.Add('复制 MCP URL / Copy URL')
$miCopyKey = $trayMenu.Items.Add('复制 Approval Key / Copy Key')
$miToggleNotify = $trayMenu.Items.Add('切换托盘通知 / Toggle Alerts')
[void]$trayMenu.Items.Add('-')
$miExit = $trayMenu.Items.Add('退出 / Exit')
$script:tray.ContextMenuStrip = $trayMenu

$miOpen.Add_Click({ $form.Show(); $form.WindowState = [System.Windows.Forms.FormWindowState]::Normal; $form.Activate() })
$miCopyUrl.Add_Click({ [void](Set-SafeClipboard $script:rawMcpUrl) })
$miCopyKey.Add_Click({ [void](Set-SafeClipboard $script:rawApprovalKey) })
$miToggleNotify.Add_Click({
    $chkTrayNotify.Checked = -not $chkTrayNotify.Checked
    Sync-ControlsToConfig
    Refresh-StatusFromState -Force
})
$script:allowExit = $false
$miExit.Add_Click({ $script:allowExit = $true; $script:tray.Visible = $false; $form.Close() })
$script:tray.Add_MouseClick({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        if ($form.Visible) { $form.Hide() } else { $form.Show(); $form.WindowState = [System.Windows.Forms.FormWindowState]::Normal; $form.Activate() }
    }
})
$btnHideTray.Add_Click({ $form.Hide() })
$form.Add_FormClosing({
    param($s, $e)
    if (-not $script:allowExit -and $e.CloseReason -eq [System.Windows.Forms.CloseReason]::UserClosing) {
        $e.Cancel = $true
        $form.Hide()
    }
})

$form.Add_VisibleChanged({
    if ($form.Visible) { Refresh-StatusFromState -Force }
})
$uiTimer = [System.Windows.Forms.Timer]::new()
$uiTimer.Interval = 2000
$uiTimer.Add_Tick({ Refresh-StatusFromState })
$uiTimer.Start()

if ($StartInTray) {
    $form.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
    $form.ShowInTaskbar = $false
    $form.Add_Shown({ $form.Hide(); $form.ShowInTaskbar = $true })
}

[System.Windows.Forms.Application]::Run($form)
$uiTimer.Stop()
$script:tray.Dispose()
if ($script:appMutex) { $script:appMutex.Dispose() }
