# Remote PC MCP Gateway（ChatGPT & Google Gemini 远程电脑一键网关）

**[English Documentation (README.md)](./README.md)** | 简体中文

让 **OpenAI ChatGPT 网页端 (`https://chatgpt.com/`)** 与 **Google Gemini 网页端 (`https://gemini.google.com/`)** 同时、安全地连接并操作你的本机 Windows 10/11 电脑 —— **零额外本地管理端口**、自带 **Windows 原生双语傻瓜式向导 + 右下角系统小托盘**，支持 **30 秒免服务器一键体验（Cloudflare Quick / Named Tunnel）** 与 **自建 Linux VPS 一键无损常驻部署（免买域名自动配 `sslip.io` HTTPS 证书）**。

![Windows 原生控制台运行面板](./docs/assets/gui-dashboard-zh.png)

---

## 核心亮点一览

- **ChatGPT + Google Gemini 双平台零改造同时在线**：同一个 HTTPS MCP 地址可同时绑定到 ChatGPT 与 Google Gemini 网页端。内置标准 **OAuth 2.1 + PKCE (`S256`) + 动态客户端注册 (`/oauth/register`)** 与 MCP 工具安全注解（`readOnlyHint` / `destructiveHint`），自动适配 Google 与 OpenAI 回调白名单，**全程免手动配置 Client ID / Secret**。
- **三种公网 HTTPS 接入方式自由切换**：
  - **免服务器快速隧道（Cloudflare Quick Tunnel）**：零成本、免注册，30 秒生成合法 `https://*.trycloudflare.com` 公网入口并实时同步 `OAUTH_ISSUER`；**内置 `198.18.0.0/15`（Clash / Mihomo / Sing-box TUN Fake-IP）智能识别**，自动切换 QUIC + Cloudflare Anycast 边缘节点直连，彻底解决开启 TUN 代理时的 `Error 1033`。
  - **免服务器固定域名隧道（Cloudflare Named Tunnel）**：无需购买 VPS，在向导第一步填入 Cloudflare 域名与 Tunnel Token，重启电脑 URL 永久不变。
  - **自建 Linux VPS 一键无损部署（Ubuntu / Debian）**：向导按钮或一条 PowerShell 命令自动完成远程安装；采用 `/etc/caddy/conf.d/remote-pc-mcp-gateway.caddy` **无损子配置挂载 + 原配置自动备份**（绝不破坏服务器上已有的网站），留空域名自动申请免费 `mcp.<IP>.sslip.io` HTTPS 证书。
- **零管理端口 Windows 原生控制台 + 右下角小托盘**：双击 `Start-GUI.bat` 即开即用（首次运行若尚未安装依赖会自动引导初始化构建）；URL 与 Approval Key 首次自动生成后永久固定、默认打码防窥（录屏/截图安全）；支持中英实时切换、目录增删、方向键循环导航，关闭窗口自动缩到右下角托盘静默常驻。
- **五层本机纵深安全防护**：
  - **严格目录白名单 (`allowedRoots`)**：所有 `fs_*`（含跨平台防 `..` 目录穿越归一化校验与 `rg --files` 高速流式搜索）与只读 `git_*` 均强制限制在你授权的文件夹内。
  - **共享 Chrome 标签页级强隔离 (`pageId`)**：自动给 `chrome-devtools-mcp@1.5.0` 打补丁，多个云端会话复用同一个 `--remote-debugging-port=9222` Chrome 时强制按显式 `pageId` 操作，绝不误关或篡改你正在浏览的私人标签页。
  - **Windows Job Object 原生进程树监护 (`WorkbenchJob.exe`)**：PowerShell 7 命令（`run_command`）运行在内核级 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 作业对象内，超时连同全部孙进程彻底清理；干净退出的命令自动完成复核（`review_required: false`）。
  - **危险删除强制二次复核守卫 Hook（默认开启）**：内置 `windows/ai-workbench/delete-guard.ps1`，首次遇到 `rm -rf`、`Remove-Item -Recurse`、`git reset --hard` 等高危命令自动拦截暂停，核验无误后 10 分钟内原样重发单次放行。
  - **Gemini 网页端看图防空块保护与 `inspect_image` 真视觉核验**：自动屏蔽会被 Google 云端桥接剥成 `{}` 空对象的原始图片返回，支持选配 `GEMINI_API_KEY`、`OPENAI_API_KEY` 或本地 `codex` / `gemini` CLI 开启 `inspect_image` 本机多模态原图核验。

---

## 三种公网接入方案怎么选？

| 对比维度 | 方案 A1：Cloudflare Quick Tunnel（默认） | 方案 A2：Cloudflare Named Tunnel | 方案 B：自建 Linux VPS 常驻模式 |
| :--- | :--- | :--- | :--- |
| **需要服务器 / 域名吗？** | **全免**（0 成本、免账号） | 免 VPS（需自有 Cloudflare 域名） | 需 1 台 Ubuntu/Debian VPS（**免买域名**，自动用 `sslip.io`） |
| **上手耗时** | **约 30 秒** | 约 2 分钟 | **一键自动部署约 1–2 分钟** |
| **重启后 MCP URL 是否固定？** | 每次重启生成新随机域名（适合快速体验） | **永久固定**（免重新绑定） | **永久固定**（免重新绑定） |
| **TUN / 代理兼容性** | 自动识别 `198.18.0.0/15` 绕过 Fake-IP | 自动识别 `198.18.0.0/15` 绕过 Fake-IP | 标准 SSH `-R` 反向隧道自动重连 |
| **适用场景** | 零门槛尝鲜、临时联调演示 | 无 VPS 但希望固定访问地址 | 长期主力日常使用、双平台 7×24 稳定在线 |

---

## 系统架构图

```text
  OpenAI ChatGPT 网页端 ──┐
                          ├──► HTTPS + OAuth 2.1（PKCE S256 + 动态客户端注册 DCR）
  Google Gemini 网页端  ──┘            │
        ┌──────────────────────────────┴──────────────────────────────┐
        ▼ 模式 A：免服务器 Cloudflare 隧道                             ▼ 模式 B：自建 Linux VPS 常驻
 [Quick 临时域名 / Named 固定域名]                              [Ubuntu/Debian VPS：Caddy conf.d 无损 HTTPS]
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
| **Node.js** | `>= 20.0`（推荐 22 LTS） | 运行 OAuth 网关、文件系统 MCP、Chrome MCP 与 AI 工作台 |
| **PowerShell 7** | `pwsh.exe` | 执行 `run_command` 工作台命令与一键部署脚本 |
| **.NET SDK** | `.NET 8.0+` | 离线 1 秒编译原生进程树监护器 `WorkbenchJob.exe` |
| **OpenSSH Client** | 系统自带 `ssh.exe` | 仅模式 B（连接自建 VPS 建立反向隧道）使用 |
| **Cloudflared** | 可选（模式 A 使用） | 免 VPS 隧道工具，可通过 `winget install Cloudflare.cloudflared` 一键安装 |
| **Google Chrome** | 可选（启用 `chrome_*` 时） | 启动参数加上 `--remote-debugging-port=9222` 即可共享浏览器能力 |

---

## 三步傻瓜式一键启动（Windows 本机）

### 第一步：克隆仓库并一键构建（或直接双击界面构建）

```powershell
git clone https://github.com/dqIndieGames/remote-pc-mcp-gateway.git
cd remote-pc-mcp-gateway
npm run setup
```

> **懒人提示**：即使跳过命令行直接双击 `Start-GUI.bat`，点击启动或面板上的 **「⚙ 安装依赖与构建」** 按钮也会自动在后台完成 `npm run setup`！

### 第二步：双击 `Start-GUI.bat` 完成三步图形向导

双击仓库根目录下的 `Start-GUI.bat`，首次启动会自动打开原生配置向导：

![Windows 原生中文配置向导](./docs/assets/gui-wizard-zh.png)

1. **① 接入模式与服务器**：
   - **30 秒免服务器体验**：保持默认勾选「免服务器公网隧道」；若有 Cloudflare 固定隧道，可在下方选填固定域名与 Named Tunnel Token；
   - **自建 Linux VPS 常驻**：勾选「自建 Linux VPS 生产常驻模式」，填入 VPS IPv4、SSH 端口与用户名，点击 **「浏览...」** 选择 SSH 私钥（留空会自动检测或生成 `~/.ssh/id_ed25519`），没有域名直接留空即可自动启用免费 `mcp.<IP>.sslip.io` HTTPS。
2. **② 目录、守卫与可选通知**：点击 **`+ 添加目录`** 添加允许 AI 访问的项目文件夹（如 `D:\Workspace\MyWebApp`）。**危险删除二次复核守卫**默认开启；托盘气泡通知与 `inspect_image` 多模态识图后端可按需勾选。
3. **③ 环境体检与一键启动**：
   - 使用 Cloudflare 模式点击 **「⚡ 一键初始化并启动服务」**；
   - 使用 VPS 模式点击 **「🚀 一键部署到远程 VPS 并启动」**，向导会自动完成远程部署、证书签发、密钥回写与本地全栈拉起！

### 第三步：在运行面板一键复制连接凭据

当顶部状态变成绿色的 **「● 运行中 · 公网入口已就绪」** 且五张健康卡片全部点亮后，点击 **「复制 MCP URL」** 与 **「复制 Approval Key」** 即可去网页端绑定。

---

## 图文傻瓜式教程一：接入 Google Gemini 网页端 (`gemini.google.com`)

![Google Gemini 五步傻瓜式配置图解](./docs/assets/gemini-setup-zh.png)

1. **打开 Connected Apps**：浏览器访问 `https://gemini.google.com/`，点击左下角 **Settings（设置）→ Connected Apps**（或直接打开 `https://gemini.google.com/devmode`）。
2. **新建自定义应用**：在 **Custom apps** 区域右上角点击蓝色 **`+ Custom`**（或 **`Add a custom app`**）。
3. **粘贴 MCP Server URL（免填 Client ID）**：将面板复制的完整 HTTPS 链接（形如 `https://xxx.trycloudflare.com/<secret>/mcp` 或 `https://mcp.xx-xx-xx-xx.sslip.io/<secret>/mcp`）粘贴到 **MCP server URL**，**不要展开填写手动 Client ID / Secret**，直接点击 **Next**。
4. **粘贴 Approval Key 完成授权**：在弹出的本机网关中文授权确认页中，粘贴面板复制的 **Approval Key**，点击 **「确认授权并连接 Google Gemini」**：

![本机网关 OAuth 2.1 中文授权确认页](./docs/assets/oauth-consent-zh.png)

5. **【必看关键一步】切换为 `Task` 模式**：回到 Gemini 对话输入框，**务必将输入框右下角的模式选择器从默认的 `Chat` 切换为 `Task` 模式**！
   - 原因说明：Gemini 网页端的 `Chat` 普通闲聊模式不会加载自定义 MCP 工具；切到 **`Task`** 模式后，输入 `@` 即可看到你的远程电脑连接器，直接让 Gemini 读写代码、运行终端测试或调用 Chrome 自动化！

---

## 图文傻瓜式教程二：接入 OpenAI ChatGPT 网页端 (`chatgpt.com`)

![OpenAI ChatGPT 五步傻瓜式配置图解](./docs/assets/chatgpt-setup-zh.png)

1. **开启 Developer Mode**：登录 `https://chatgpt.com/`（Plus / Pro / Team / Enterprise / Edu）→ 左下角 **Settings → Connectors（连接器与应用）→ Advanced** → 开启 **Developer Mode（开发者模式）**。
2. **点击 Create 新建连接器**：返回 **Connectors** 页面，点击右上角蓝色 **`Create`**（Add custom MCP server）。
3. **填写 MCP URL 并选 OAuth**：
   - **Name（名称）**：`My Windows PC`
   - **MCP Server URL**：粘贴从 Windows 面板复制的完整 `https://.../<secret>/mcp` 地址
   - **Authentication（身份验证）**：选择 **`OAuth`**
4. **粘贴 Approval Key 批准连接**：点击 **Create** 跳转到本机网关授权页，粘贴 **Approval Key** 并确认连接。
5. **在对话中启用**：新建对话后点击输入框左下角 **`+`** 勾选 **`My Windows PC`**，即可与 Google Gemini 同时在线协同操作！

---

## 进阶：命令行一键部署与管理自建 Linux VPS

除了在图形向导点击「🚀 一键部署到远程 VPS 并启动」，你也可以直接用一行 PowerShell 命令完成全新或已有网站的 Ubuntu / Debian VPS 部署：

```powershell
pwsh -File .\deploy\deploy-to-vps.ps1 `
  -VpsHost 203.0.113.10 `
  -VpsUser root `
  -AllowedRoot "D:\Workspace\MyWebApp"
```

- **智能 SSH 密钥检测与生成**：若未传 `-SshKeyPath`（或传入路径不存在），脚本会自动查找本机 `~/.ssh/id_ed25519`，若还没有密钥会自动用 `ssh-keygen` 生成并配置 Windows ACL 权限。
- **无损挂载已有 Caddy 站点**：自动备份原 `/etc/caddy/Caddyfile` 并通过 `/etc/caddy/conf.d/remote-pc-mcp-gateway.caddy` 独立子配置挂载，**绝不覆盖或影响服务器上已有的其他业务网站**。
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
| **Gemini 显示已连接，但对话里不调用本机工具？** | Gemini 默认处于 `Chat` 模式，该模式不挂载自定义 MCP | 将 Gemini 输入框右下角从 **`Chat`** 切换为 **`Task`** 模式，再发指令或输入 `@` |
| **开了 Clash / Mihomo / Sing-box TUN 模式报 `Error 1033`？** | TUN Fake-IP (`198.18.0.0/15`) 劫持了默认 UDP/HTTP2 隧道解析 | 无需手动关代理，直接用面板或 `stack-manager` 启动，内置编排器会自动识别 Fake-IP 并切换 QUIC + Anycast IP 直连 |
| **重启电脑后 Gemini / ChatGPT 提示连不上原临时地址？** | 免账号 Cloudflare Quick Tunnel 每次重启会生成新的 `*.trycloudflare.com` 域名 | 重新复制新 MCP URL 更新绑定，或在向导切到 **Cloudflare Named Tunnel** / **Linux VPS (`sslip.io`)** 获得永久固定 URL |
| **AI 执行删除或重置命令第一次被拦截暂停？** | 内置 `delete-guard.ps1` 危险删除强制二次复核守卫生效（默认开启） | 核对命令确认无误后，让 AI 在 10 分钟内**原样重发同一条命令**即可单次放行（也可在向导第 2 步关闭守卫） |
| **想让 Gemini 网页端真正看清本机截图 (`inspect_image`)？** | Gemini 云端桥接会将普通 MCP 图片块剥成 `{}` 空对象 | 在向导第 2 步将识图后端设为 `gemini-api`、`openai-api` 或 `cli-auto`，截图落盘后调用 `inspect_image` 即可真看图 |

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
