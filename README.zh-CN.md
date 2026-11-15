# Remote PC MCP Gateway（ChatGPT & Google Gemini 远程电脑一键网关）

**[English Documentation (README.md)](./README.md)** | 简体中文

让 **ChatGPT 网页端**和 **Google Gemini 网页端**通过带 OAuth 2.1 授权的 **MCP 网关**，读取文件、执行你 **Windows 10/11 电脑**上的命令。原生双语向导引导安装：首次体验推荐 **Cloudflare 隧道**，也可用 **Linux VPS** 提供固定公网入口。**本项目的执行端就是 Windows，不需要 Mac。**

**从这里开始：**先检查下方 Gemini 章节的账号条件，再按「Windows 新手启动」操作。**接入模式选一种，网关运行一份即可。**目标 Windows 须保持唤醒、网关须保持运行；控制台不会自动打开、登录或绑定 Gemini。

![Windows 原生控制台面板（示例配置，待启动）](./docs/assets/gui-dashboard-zh.png)

---

## 核心亮点一览

- **ChatGPT + Google Gemini 双平台零改造同时在线**：同一个 HTTPS MCP 地址可同时绑定到 ChatGPT 与 Google Gemini 网页端。内置标准 **OAuth 2.1 + PKCE (`S256`) + 动态客户端注册 (`/oauth/register`)** 与 MCP 工具安全注解（`readOnlyHint` / `destructiveHint`），自动适配 Google 与 OpenAI 回调白名单，**全程免手动配置 Client ID / Secret**。
- **三种公网 HTTPS 接入方式自由切换**：
  - **Cloudflare Quick Tunnel（免 VPS、免账号）**：启动 `cloudflared`，生成临时 `https://*.trycloudflare.com` 入口并同步 `OAUTH_ISSUER`；识别 `198.18.0.0/15`（Clash / Mihomo / Sing-box TUN Fake-IP），选择 QUIC + Cloudflare Anycast 边缘节点。其他网络故障仍可能导致 `Error 1033`。
  - **Cloudflare Named Tunnel（免 VPS）**：在向导第一步填入已有 Cloudflare 隧道的域名与 Token；保留相同域名和隧道配置时，URL 可保持不变。
  - **自建 Linux VPS（Ubuntu / Debian）**：通过 `deploy/deploy-to-vps.ps1` 与 `deploy/install-vps.sh` 自动部署。普通安装会修改共享服务器配置；已有业务的 VPS 须按进阶章节配置隔离安装。支持自有域名或 `mcp.<IP>.sslip.io` HTTPS，仍需满足 DNS 可达和证书签发条件。
- **零管理端口 Windows 原生控制台 + 右下角小托盘**：双击 `Start-GUI.bat` 打开向导，首次按启动按钮时自动初始化缺少的依赖。凭据保存在本地配置，默认打码；Quick 隧道的域名会随隧道重启变化。支持中英切换、目录管理、方向键循环导航，关闭窗口自动缩到托盘。
- **访问控制与进程监护**：
  - **严格目录白名单 (`allowedRoots`)**：所有 `fs_*`（含跨平台防 `..` 目录穿越归一化校验与 `rg --files` 高速流式搜索）与只读 `git_*` 均强制限制在你授权的文件夹内。
  - **共享 Chrome 标签页级强隔离 (`pageId`)**：自动给 `chrome-devtools-mcp@1.5.0` 打补丁，多个云端会话复用同一个 `--remote-debugging-port=9222` Chrome 时强制按显式 `pageId` 操作，绝不误关或篡改你正在浏览的私人标签页。
  - **Windows Job Object 原生进程树监护 (`WorkbenchJob.exe`)**：PowerShell 7 命令（`run_command`）运行在内核级 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 作业对象内，超时连同全部孙进程彻底清理；干净退出的命令自动完成复核（`review_required: false`）。
  - **危险删除强制二次复核守卫 Hook（默认开启）**：内置 `windows/ai-workbench/delete-guard.ps1`，首次遇到 `rm -rf`、`Remove-Item -Recurse`、`git reset --hard` 等高危命令自动拦截暂停，核验无误后 10 分钟内原样重发单次放行。
  - **Gemini 网页端看图防空块保护与 `inspect_image` 真视觉核验**：自动屏蔽会被 Google 云端桥接剥成 `{}` 空对象的原始图片返回，支持选配 `GEMINI_API_KEY`、`OPENAI_API_KEY` 或本地 `codex` / `gemini` CLI 开启 `inspect_image` 本机多模态原图核验。

**权限边界：**`allowedRoots` 限制文件工具及命令的工作目录；PowerShell 命令仍以当前 Windows 账号权限执行，可以访问白名单以外的路径。Job Object 管理进程生命周期，不是文件系统沙箱。执行前核对命令，并保管好完整 MCP URL 与 Approval Key。

---

## 三种公网接入方案怎么选？

| 对比维度 | 方案 A1：Cloudflare Quick Tunnel（默认） | 方案 A2：Cloudflare Named Tunnel | 方案 B：自建 Linux VPS 常驻模式 |
| :--- | :--- | :--- | :--- |
| **需要服务器 / 域名吗？** | **全免**（0 成本、免账号） | 免 VPS（需自有 Cloudflare 域名） | 需 1 台 Ubuntu/Debian VPS（**免买域名**，自动用 `sslip.io`） |
| **安装准备** | 首次联网下载和构建依赖，耗时取决于网络 | 另需建立 Cloudflare 隧道并配置域名 | 另需准备 SSH、端口与 HTTPS，证书签发需要时间 |
| **重启后 MCP URL 是否相同？** | 隧道重启后随机域名变化，须重新绑定应用 | 保留相同域名和隧道配置时相同 | 保留相同域名/IP、端口和网关配置时相同 |
| **TUN / 代理兼容性** | 自动识别 `198.18.0.0/15` 绕过 Fake-IP | 自动识别 `198.18.0.0/15` 绕过 Fake-IP | 标准 SSH `-R` 反向隧道自动重连 |
| **适用场景** | 首次测试、临时演示 | 无 VPS 但希望固定访问地址 | 有服务器管理能力的长期使用 |

---

## 系统架构图

```text
  OpenAI ChatGPT 网页端 ──┐
                          ├──► HTTPS + OAuth 2.1（PKCE S256 + 动态客户端注册 DCR）
  Google Gemini 网页端  ──┘            │
        ┌──────────────────────────────┴──────────────────────────────┐
        ▼ 模式 A：免服务器 Cloudflare 隧道                             ▼ 模式 B：自建 Linux VPS 常驻
 [Quick 临时域名 / Named 固定域名]                              [Ubuntu/Debian VPS：Caddy HTTPS 入口]
        │ 自动绕过 TUN Fake-IP 加密隧道                                  │ Gateway (:8787) + SSH -R 反向隧道
        ▼                                                              ▼
 ┌────────────────────────────────────────────────────────────────────────────────────────┐
 │                               你的 Windows 10 / 11 本机电脑                             │
 │   Start-GUI.bat（原生 WinForms 配置向导 + 状态面板 + 右下角小托盘 · 占用 0 个管理端口）  │
 │    ├── 文件系统 MCP 监护与鉴权代理   (fs_* / git_* · 严格限制在 allowedRoots 白名单内)   │
 │    ├── 共享 Chrome MCP 隔离网关      (chrome_* · 1.5.0 补丁强制按 pageId 隔离标签页)     │
 │    └── AI Workbench 命令工作台       (run_command · C# WorkbenchJob.exe 进程树监护)     │
 └────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 本机环境要求（Windows 10 / 11）

| 组件 | 版本要求 | 用途说明 |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.0`（推荐 22 LTS） | 从[官网](https://nodejs.org/en/download)安装，保留 npm 和加入 PATH 的选项 |
| **PowerShell 7** | `pwsh.exe` | 按[微软 Windows 安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/installing-powershell-on-windows)安装并加入 PATH；只有系统自带 Windows PowerShell 5.1 不够 |
| **.NET SDK** | `.NET 8.0` | `npm run setup` 优先复用已有 8.x SDK；缺少时自动安装到项目 `tools/dotnet` 并构建 `WorkbenchJob.exe`，不修改系统 PATH |
| **OpenSSH Client** | `ssh.exe`、`scp.exe`、`ssh-keygen.exe` | 仅模式 B 使用；缺少时安装 Windows「可选功能」中的 OpenSSH 客户端，并准备已获 VPS 授权的密钥 |
| **Cloudflared** | 初始化自动下载 | `npm run setup` 下载到项目 `tools/cloudflared.exe`，供 Cloudflare 模式使用 |
| **Google Chrome** | 可选（启用 `chrome_*` 时） | 启动参数加上 `--remote-debugging-port=9222` 即可共享浏览器能力 |

---

## Windows 新手启动

### 第一步：下载 ZIP 并解压

先按上表安装 Node.js 和 PowerShell 7。打开 [GitHub 仓库](https://github.com/dqIndieGames/remote-pc-mcp-gateway)，点击 **Code → Download ZIP**，在资源管理器中选择 **全部解压缩**，进入含 `Start-GUI.bat` 的文件夹。不要在压缩包内直接运行。这条路径不需要 Git。

已经使用 Git 的用户也可选择命令行：

```powershell
git clone https://github.com/dqIndieGames/remote-pc-mcp-gateway.git
cd remote-pc-mcp-gateway
npm run setup
```

> **自动初始化：**缺少依赖时，点击启动或 **「⚙ 安装依赖与构建」** 会下载软件包、项目内的 .NET 8 SDK（缺少时）和 Cloudflared，再构建命令助手。等待日志显示完成即可；首次安装不承诺固定耗时。

### 第二步：双击 `Start-GUI.bat` 完成三步图形向导

双击仓库根目录下的 `Start-GUI.bat`，首次启动会自动打开原生配置向导：

![Windows 原生中文配置向导（示例配置，待启动）](./docs/assets/gui-wizard-zh.png)

*向导与面板图片来自真实 Windows 程序的独立示例配置，用于说明控件，不代表已连通。请填写自己的配置，并按下方流程验证真实文件读取。*

1. **① 接入模式与服务器**：
   - **首次推荐 Cloudflare Quick**：保持勾选「免服务器公网隧道」，固定域名与 Named Tunnel Token 都留空，不需要 VPS。
   - **VPS 替代路径**：准备好可用的 SSH 密钥登录后，再选「自建 Linux VPS 生产常驻模式」，填主机、SSH 端口和用户名，选择已获服务器授权的私钥。域名留空使用 `mcp.<IP>.sslip.io`。已有业务的服务器须先阅读进阶章节。
2. **② 目录、守卫与可选通知**：在 Windows「文档」中新建空文件夹 `MCP-Demo`，用 **`+ 添加目录`** 加入其完整路径，移除不用的示例路径。保持删除守卫开启。首次文件/命令测试先关闭 Chrome 自动化、通知和识图后端；这些是可选功能。
3. **③ 环境体检与一键启动**：
   - 使用 Cloudflare 模式点击 **「⚡ 一键初始化并启动服务」**；
   - 使用 VPS 模式点击 **「🚀 一键部署到远程 VPS 并启动」**，完成远程部署、证书签发、凭据回写及已启用本地服务的启动。

### 第三步：在运行面板一键复制连接凭据

当顶部变成绿色 **「● 运行中 · 公网入口已就绪」** 且已启用服务的健康卡片点亮后（未启用 Chrome 时该卡保持灰色），按下方网页流程分别使用 **「复制 MCP URL」** 与 **「复制 Approval Key」**。Approval Key 保存在本地配置中；Quick 隧道的域名会随隧道重启变化。

接着执行下方 Gemini 绑定教程。控制台负责网关服务，Gemini 需自行在用于聊天的电脑浏览器中打开；工具实际作用于运行网关的 Windows。若要在同一台电脑完成全流程自测，就在该电脑浏览器里打开、绑定和测试，并保留测试对话供查看。使用期间保持 Windows 和网关运行；关闭面板会缩到托盘，停止服务须点 **「停止」**。

---

## 图文傻瓜式教程一：接入 Google Gemini 网页端 (`gemini.google.com`)

**适用范围与前提（核验于 2026-11-14）**

本项目的本机执行端面向 Windows 10/11，Linux VPS 用于公网网关。[LINUX DO 第 4 楼](https://linux.do/t/topic/3177742/4)的「Mac 独享」是在回复上一楼「Gemini 桌面 App 直接操作本机、内嵌 Antigravity」。Google 分别提供了 [Mac 原生文件任务](https://support.google.com/gemini/answer/17208717)、[Mac App 内嵌 Antigravity](https://support.google.com/gemini/answer/18755601)及 [Windows App](https://support.google.com/gemini/answer/18263854)的说明。本项目走 **Gemini 网页 → 自定义应用 → HTTPS MCP → Windows 工具**，不提供 Mac 原生界面，也不等价替代 Antigravity 的全部功能。

安装前先确认 Gemini 账号能看到 **Settings → Connected Apps → Custom apps**。Google 公布的条件包括美国、18 岁以上、个人账号、Keep Activity 开启及英语；Task 需要 Pro 或 Ultra，当前模型表把 Carbon 列在 Ultra 下。缺少入口可能涉及账号或功能开放条件，安装网关不会解锁这些权限。请核对官方[自定义应用要求](https://support.google.com/gemini/answer/17209137)、[Task 条件](https://support.google.com/gemini/answer/17094507)与[模型表](https://support.google.com/gemini/answer/18648722)。

网关不增加订阅额度。Gemini 仍有[使用限制](https://support.google.com/gemini/answer/16275805)，包括适用的 5 小时及周额度。可选 `inspect_image` 使用配置的 API 或本机 CLI，并将识图结果作为文字返回；这不等于网页模型直接收到原图，后端额度与费用需另行确认。

按钮文案可能因账号和界面版本不同而变化，请对照下方步骤与当前网页操作。

![Gemini 网页真实新增 MCP 表单，凭据字段为空](./docs/assets/gemini-setup-zh.png)

*2026-11-14 实际打开网页截取的表单，未包含账号与连接秘密。展开 Additional settings 是为展示本项目可以留空的 Client ID/Secret。Next 灰色表示尚未填写，不代表连接已通过；英文界面配合下方中文步骤操作。*

1. **打开 Connected Apps**：在 Gemini 网页端进入 **Settings → Connected Apps**；部分界面需先进入 **Personal Intelligence**。日常绑定走 Connected Apps；`https://gemini.google.com/devmode` 是独立开发调试入口，用于检查协议请求与 schema。
2. **新建自定义应用**：在 **Custom apps** 区域使用添加链接输入框，或点击 **Add a custom app / Create custom app**；部分界面显示 **`+ Custom`**，按账号实际表单继续。
3. **粘贴 MCP Server URL（本项目支持 DCR）**：将面板复制的完整 HTTPS 链接（形如 `https://xxx.trycloudflare.com/<secret>/mcp` 或 `https://mcp.xx-xx-xx-xx.sslip.io/<secret>/mcp`）粘贴到 **MCP server URL**，保留手动 Client ID / Secret 为空，点击 **Next** 使用动态客户端注册。Google 也支持手动注册；DCR 不是平台唯一的注册方式。
4. **粘贴 Approval Key 完成授权**：在弹出的本机网关中文授权确认页中，粘贴面板复制的 **Approval Key**，点击 **「确认授权并连接 Google Gemini」**：

![本机网关 OAuth 2.1 中文授权确认页](./docs/assets/oauth-consent-zh.png)

5. **选择应用并验证工具调用**：绑定后输入 `@` 并选择你的自定义应用。多步骤执行任务优先使用 **Task**；Google 当前也支持在 **Chat** 中使用自定义应用。先读取授权目录中的一个测试文件，确认返回内容和工具调用记录一致。已连接但不调用时，依次检查账号功能、应用选择、OAuth 和工具日志。

### 验证确实操作了目标 Windows

1. 在已授权的 `MCP-Demo` 文件夹里，用记事本保存 `input.txt`，内容随手写一行唯一标记。资源管理器打开 **查看 → 显示 → 文件扩展名**，确认文件名准确；不要把标记内容贴给 Gemini。
2. 输入 `@` 选择应用，将下列 `<TEST_FOLDER>` 换成该文件夹的完整 Windows 路径，在 **Chat** 中发送。

中文含义：读取目标 Windows 的测试文件，只报告真实内容，不写入、不删除。

```text
Use the selected custom app to read <TEST_FOLDER>\input.txt from the Windows PC. Return its exact contents and the tool result. Do not write or delete anything. If the tool is unavailable, report that instead of guessing.
```

3. 要验命令和写入时，切到 **Task**（账号支持时），选择同一应用，替换 `<TEST_FOLDER>` 后发送下列内容。

中文含义：读取输入文件，执行主机名与 PowerShell 版本查询，写入新文件后回读；已有结果文件时停止，不覆盖、不影响其他文件或服务。

```text
Use only the selected custom app. Read <TEST_FOLDER>\input.txt. Run hostname and $PSVersionTable.PSVersion.ToString() on the connected Windows PC, with <TEST_FOLDER> as cwd. Create result.txt in that folder containing the input text, hostname and PowerShell version, then read it back. If result.txt already exists, stop without overwriting it. Do not change other files, settings or services. Report the actual tool results and any failed step.
```

4. 在目标 Windows 上亲自打开 `result.txt`，与工具输出核对；主机名须匹配 **设置 → 系统 → 关于 → 设备名称**，PowerShell 主版本须为 7。面板全绿或模型口头说「完成」都不算通过。保留对话和测试文件供查看，确认完毕后只删除这次测试文件。

**验证范围：**部署/API 检查、Gemini 网页真实工具调用、目标电脑本机浏览器流程是三项不同检查。在另一台电脑上调用成功，证明远程访问成功，不能算作目标电脑浏览器已经实测。

---

## 新手教程二：接入 OpenAI ChatGPT 网页端 (`chatgpt.com`)

当前[官方连接教程](https://developers.openai.com/plugins/deploy/connect-chatgpt)使用 **Plugins → Add custom MCP server**，取代旧的 Connectors/Developer Mode 步骤；仍受账号和工作区策略限制。2026-11-14 已在真实网页打开入口与表单；表单截图不代表 ChatGPT 工具执行已经端到端通过。

![ChatGPT 网页真实 Add custom MCP server 表单](./docs/assets/chatgpt-setup-zh.png)

*真实空白表单，Authentication 已选 OAuth；未包含账号与连接秘密。英文界面配合下方中文步骤，填入自己的信息后完成授权。*

1. **打开 Plugins**：登录 [ChatGPT Plugins](https://chatgpt.com/plugins)，点击 **加号 → Add custom MCP server**。
2. **填写连接信息**：
   - **Name（名称）**：`My Windows PC`
   - **Connection / Server URL**：粘贴 Windows 面板复制的完整 HTTPS MCP URL，保留其中的秘密路径和 `/mcp`。
   - **Authentication（身份验证）**：选择 **OAuth**。本项目提供动态客户端注册 DCR，手动 Client ID/Secret 留空；表单询问注册方式时选择 DCR。
3. **创建并授权**：读完界面提示，勾选 **I understand and want to continue**，点击 **Create as a plugin**。出现网关授权页时输入 **Approval Key** 并确认，然后检查发现的工具。
4. **安装并选中**：安装创建出的插件，新建对话，输入 `@` 选择 **My Windows PC**。
5. **验证读取**：使用上方读取 `input.txt` 的提示词，对照 Windows 文件核验真实工具输出。缺少创建或安装入口可能是工作区限制，安装网关不会绕过这些限制。

---

## 进阶：命令行一键部署与管理自建 Linux VPS

全新或专用 Ubuntu / Debian VPS 的普通部署命令如下：

```powershell
pwsh -File .\deploy\deploy-to-vps.ps1 `
  -VpsHost 203.0.113.10 `
  -VpsUser root `
  -AllowedRoot "D:\Workspace\MyWebApp"
```

- **先准备 SSH 登录权限**：选择已获 VPS 用户授权的私钥。未配置时，脚本依次检查 `~/.ssh/id_ed25519`、`~/.ssh/id_rsa`；都不存在时，在 `~/.ssh/remote-pc-mcp/` 生成密钥并停止，提示先把公钥加入 VPS 对应用户的 `authorized_keys`。明确配置了不存在的私钥路径会直接报错。部署使用非交互 SSH（`BatchMode=yes`），生成密钥不等于获得服务器登录权限。
- **共享安装与隔离安装**：普通部署会修改共享 Caddy 配置，并可能调整 SSH、systemd 与 ufw。已有业务的 VPS 应先在 `config/config.local.json` 的 `vps` 中填写独立的 `destRoot`、`gatewayPort`、`httpPort`、`httpsPort`、`remoteFsPort`、`remoteChromeMcpPort`、`remoteWorkbenchPort`，再点击向导的一键部署。隔离模式要求 VPS 已有 Node.js、npm、Caddy，使用独立配置、状态和进程，不修改共享服务；已有证书可通过 `tlsCertPath`、`tlsKeyPath` 只读复用。隔离运维入口位于 `<destRoot>/usr/local/sbin/`，其中卸载命令只停止本实例进程并保留文件。
- **内置远程运维命令**（可在 VPS 上直接执行）：
  - 查看网关健康状态：`sudo mcp-gateway-status`
  - 干净卸载网关并无损保留其余 Caddy 站点：`sudo mcp-gateway-uninstall`

---

## 可选配件：安装 Chrome 后台移窗扩展 (`RC Tab Mover`)

若希望 AI 在共享 Chrome 中调用 `chrome_move_pages_to_new_window` 将新建测试标签页无感移入独立后台窗口（不抢占你当前窗口焦点）：

1. 在开启 `--remote-debugging-port=9222` 的 Chrome 地址栏打开 `chrome://extensions`；
2. 开启右上角「开发者模式」→ 点击「加载已解压的扩展程序」→ 选择仓库内的 `windows/chrome-mcp/chrome-tab-mover-extension`。

---

## 常见问题排查（FAQ）

| 现象 / 问题 | 原因说明 | 一步解决办法 |
| :--- | :--- | :--- |
| **Gemini 显示已连接，但不调用本机工具？** | 可能涉及账号功能、应用未选中、授权或工具发现；不能仅按 Chat/Task 判断 | 先用 `@` 选择应用并读取测试文件；多步骤任务使用 Task。失败时核对 OAuth、tools/list 与 tools/call 日志 |
| **开了 Clash / Mihomo / Sing-box TUN 模式报 `Error 1033`？** | TUN Fake-IP (`198.18.0.0/15`) 劫持了默认 UDP/HTTP2 隧道解析 | 无需手动关代理，直接用面板或 `stack-manager` 启动，内置编排器会自动识别 Fake-IP 并切换 QUIC + Anycast IP 直连 |
| **重启电脑后 Gemini / ChatGPT 提示连不上原临时地址？** | Quick 隧道重新运行会生成新的随机域名 | 复制新的完整 MCP URL 并重新绑定应用；若不能编辑 URL，移除旧应用后重新添加。Named Tunnel 或 VPS 可保留固定地址 |
| **Gemini 为什么没打开，或者为什么有两个网关窗口？** | 网关控制台不负责打开 Gemini；多份网关可各有一个窗口 | 自行在准备使用的浏览器打开 Gemini。通常只需一种接入模式和一份网关，ChatGPT 与 Gemini 共用时也不需要两个实例 |
| **AI 执行删除或重置命令第一次被拦截暂停？** | 内置 `delete-guard.ps1` 危险删除强制二次复核守卫生效（默认开启） | 核对命令确认无误后，让 AI 在 10 分钟内**原样重发同一条命令**即可单次放行（也可在向导第 2 步关闭守卫） |
| **如何通过 `inspect_image` 检查本机截图？** | 该工具让配置的多模态后端读取图片，再返回文字分析 | 在向导第 2 步选择 `gemini-api`、`openai-api` 或 `cli-auto`；核对后端凭据、额度与费用。网页模型得到的是分析文字 |

---

## 自动化测试与安全扫描

```powershell
# 运行全套自动化测试（OAuth 2.1 双平台、工具注解、Fake-IP 隧道、AI Workbench、VPS 部署脚本干跑）
npm test

# 扫描全仓是否包含任何真实 IP、私钥、邮箱、Token 或个人路径（确保 0 命中）
npm run scan:secrets
```

---

## 社区与致谢

感谢 [LINUX DO](https://linux.do/) 社区的交流与支持。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源发布。
