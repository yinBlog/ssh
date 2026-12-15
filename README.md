# SSH Studio

一个基于 **Electron + ssh2 + xterm.js** 的中文图形化 SSH 客户端,支持密钥与密码两种认证方式。

![SSH Studio 界面](./docs/screenshot.png)

## 功能

- 📋 **主机管理** —— 保存常用主机(地址、端口、用户名、认证信息),支持搜索、右键编辑 / 复制 / 删除,双击连接
- 🔑 **双认证** —— 支持密码登录,也支持 SSH 私钥(可带口令 passphrase);未保存凭据时连接前弹窗询问密码
- 🖥️ **真实终端** —— 基于 xterm.js,支持彩色输出、光标、自动适配窗口大小(交互式 shell)
- 🗂️ **多标签** —— 同时打开多个会话,标签页切换,连接状态用颜色指示(黄=连接中,绿=已连,红=断开/出错);同名会话自动编号
- 🔁 **断线重连** —— 会话断开/出错时终端底部出现提示条,按 Enter 或点击即可复用已填凭据重连,之前的输出仍可回看
- 🛡️ **连接前 TCP 预检** —— 先探测 host:port 可达性,端口不通时给出明确提示,而非含糊的握手错误
- 📊 **服务器状态栏** —— 实时显示响应延迟、CPU 负载、内存、磁盘、运行时长、本次连接时长;**指标超阈值自动变色告警**(琥珀=警告/红=严重),采集间隔可在状态栏切换(2s/5s/10s/30s/关闭)并记忆
- 📁 **文件管理(SFTP)** —— 浏览远程目录,上传 / 下载 / 新建文件夹 / 重命名 / 删除,复用当前 SSH 连接
- 🔀 **端口转发** —— 本地转发(Local)和动态 SOCKS5 代理,随会话断开自动关闭
- 🛡️ **主机指纹校验** —— 首次连接确认并记住主机指纹(TOFU),指纹变化时警告,防范中间人攻击
- 🔐 **凭据加密** —— 保存的密码 / 私钥口令用系统级加密(Windows DPAPI)落盘
- ⌨️ **keyboard-interactive** —— 兼容需要交互式认证的服务器
- 💻 **命令行入口** —— `ssh-studio list` 列出已保存主机,`ssh-studio <主机名>` 直接打开会话;应用已运行时在现有窗口中新开标签
- 🤖 **MCP 服务** —— `ssh-studio mcp` 让 Claude 等 AI 工具使用已保存的主机(浏览 / 读写文件、执行命令),每台主机单独设置 AI 权限等级,界面有警告标识

## 安装与运行

```bash
npm install
npm start
```

> Node 18+(已在 Node 24 上验证)。首次 `npm install` 会下载 Electron,可能较慢。
>
> 调试时用 `npm run dev`,会自动打开开发者工具;平时 `npm start` 不会打开,需要时按 `F12`。

## 使用

1. 点击左侧栏右上角 **＋**(或 `Ctrl+Shift+N`)新增主机,填写地址 / 端口 / 用户名,可直接「保存并连接」。
2. 选择认证方式:
   - **密码**:填写密码(留空则连接时弹窗询问)。
   - **密钥**:填写私钥文件的绝对路径,如 `C:\Users\you\.ssh\id_rsa`;私钥若加密再填口令。
3. **双击**主机(或选中后按 Enter、点悬停出现的 ▶)连接;右键主机可编辑、复制、删除。主机多时可用顶部搜索框过滤。
4. 连接后,标签栏右侧的 **文件** / **隧道** 按钮打开 SFTP 和端口转发。
5. 断线后终端底部会出现提示条,按 **Enter** 或点「重新连接」即可重连,之前的输出仍可回看。
6. 标签页的 **✕**、鼠标中键或 `Ctrl+Shift+W` 关闭并断开会话。
7. 想让 Claude 等 AI 工具使用这些主机,点标题栏的 **🤖 AI 接入**,按面板里的三步操作(详见下文「接入 AI(MCP)」)。

### 命令行

在项目目录执行一次 `npm link`(或 `npm i -g .`)后即可在任意终端使用 `ssh-studio`;不想全局安装时可用 `npm run cli -- <参数>`。

```bash
ssh-studio                      # 启动界面
ssh-studio list                 # 列出已保存主机及其 AI 权限(不打开窗口);--json 输出 JSON
ssh-studio mcp                  # 以 MCP 服务运行,见下文「接入 AI(MCP)」
ssh-studio prod                 # 按名称连接已保存主机(不区分大小写),也可写它的地址
ssh-studio root@10.0.0.5:2222   # 连接临时地址(不保存),无凭据时在窗口中询问密码
ssh-studio prod -p 2200 -l admin -i ~/.ssh/id_ed25519   # 覆盖端口 / 用户名 / 私钥
ssh-studio --help
```

- 应用已在运行时,命令不会再开一个窗口,而是在现有窗口中新开会话标签(应用改为单实例)。
- `list` 只输出名称、地址和认证方式,不会输出密码或口令。
- 名称拼错时命令会报错并列出已保存的名称;要连接未保存的短主机名,请写成 `用户@主机名`。
- 开发时也可以直接 `npx electron . <参数>`;打包后的可执行文件同样接受这些参数。

### 接入 AI(MCP)

`ssh-studio mcp` 以 [MCP](https://modelcontextprotocol.io) 服务(stdio)运行,让 Claude Code、Claude Desktop 等 AI 工具使用 SSH Studio 里已保存的主机。提供 5 个工具:

| 工具 | 作用 | 需要的等级 |
| --- | --- | --- |
| `list_hosts` | 列出对 AI 开放的主机及其等级(不含密码) | — |
| `list_directory` | 浏览远程目录(SFTP) | 只读 |
| `read_file` | 读取远程文本文件,默认上限 1 MB | 只读 |
| `write_file` | 写入远程文件,覆盖已有文件需显式 `overwrite` | 读写 |
| `run_command` | 执行非交互命令,默认超时 60 秒,输出上限 64 KB | 执行命令 |

**第一步:给主机设置 AI 权限。** 在界面里编辑主机,设置「AI 权限(MCP)」。默认是「关闭」,AI 看不到这台主机。

| 等级 | AI 能做什么 | 界面标识 |
| --- | --- | --- |
| 关闭 | 看不到这台主机(默认) | 无 |
| 只读 | 浏览目录、读取文件 | `AI 只读` |
| 读写 | 只读 + 写入 / 覆盖文件 | `AI 读写` |
| 执行命令 | 读写 + 执行命令;`rm -rf`、格式化、关机、`curl \| sh` 等高危命令会被拦截 | `⚠ AI 执行`(黄) |
| 完全控制 | 执行任意命令,不拦截,结果前会加 ⚠️ 警告 | `⚠ AI 完全`(红) |

把等级提升到「执行命令」或「完全控制」时,界面会再弹窗确认一次。

**第二步:在主机上确认一次指纹。** 在界面里正常连接这台主机一次,接受主机指纹。MCP 模式不会自动信任未知指纹,指纹变化时也会拒绝连接。没有保存密码或私钥的主机,MCP 无法连接,因为没法弹窗询问密码。

**第三步:配置到 AI 工具。** 最简单的方法是点标题栏右上角的 **🤖 AI 接入**:面板里会列出当前对 AI 开放的主机,并按本机的实际路径生成 Claude Code 命令和 Claude Desktop 配置,点「复制」即可;还可以直接打开 Claude Desktop 配置文件所在位置和审计日志所在的数据目录。

也可以手动配置,把下面的路径换成本仓库在你电脑上的绝对路径。

Claude Code:

```bash
claude mcp add --scope user ssh-studio -- node /path/to/ssh/bin/ssh-studio.js mcp
```

Claude Desktop:编辑 `claude_desktop_config.json`(Windows:`%APPDATA%\Claude\claude_desktop_config.json`,macOS:`~/Library/Application Support/Claude/claude_desktop_config.json`),加入后重启 Claude Desktop:

```json
{
  "mcpServers": {
    "ssh-studio": {
      "command": "node",
      "args": ["C:\\path\\to\\ssh\\bin\\ssh-studio.js", "mcp"]
    }
  }
}
```

执行过 `npm link` 的话,也可以直接写 `"command": "ssh-studio", "args": ["mcp"]`。

**安全说明**

- AI 只能连接已保存、且等级不为「关闭」的主机,不接受任意地址。
- 可以在启动参数里给所有主机加一个上限,例如 `ssh-studio mcp --max-level read` 让 AI 在这次会话里只能读。
- 高危命令拦截是防误操作的护栏,不是沙箱:命令可以被改写绕过。真正的边界是权限等级,生产机建议最多给「只读」。
- 每次调用(时间、工具、主机、命令或路径、是否成功)都追加记录到数据目录的 `mcp-audit.log`,不记录密码和文件内容。
- MCP 服务和界面可以同时运行,互不影响。密码由 Electron 解密,所以 MCP 服务在 Electron 里运行;没有图形界面的 Linux 上会自动用 headless 模式。

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+Shift+N` | 新增主机 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 切换标签 |
| `Ctrl+Shift+W` | 关闭当前标签 |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | 复制 / 粘贴(有选区时 `Ctrl+C` 也是复制) |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0`、`Ctrl+滚轮` | 调整终端字号 |
| `Ctrl+Shift+B` | 显示 / 隐藏主机栏(可拖动边缘调整宽度) |
| `F12` | 开发者工具(`npm run dev` 启动时自动打开) |

## 数据存储

数据保存在 Electron 用户数据目录(Windows: `%APPDATA%\ssh-connect-tool\`)下:

| 文件 | 内容 |
| --- | --- |
| `hosts.json` | 已保存的主机 |
| `settings.json` | 应用设置(采集间隔、终端字号) |
| `known_hosts.json` | 已信任的主机指纹(MCP 只连接这里已有指纹的主机) |
| `mcp-audit.log` | AI 通过 MCP 的每次调用记录 |

界面布局偏好(主机栏宽度、是否折叠)保存在浏览器 localStorage 中。

> 🔐 密码 / 私钥口令使用 Electron `safeStorage`(Windows 上为 DPAPI)加密后写入该 JSON;系统不支持加密时会回退为明文。生产环境仍建议使用密钥认证。

## 项目结构

```
bin/
  ssh-studio.js        `ssh-studio` 命令(npm link 后可用)
src/
  main.js              主进程:窗口、主机持久化、ssh2 连接管理
  cli.js               命令行参数解析、主机匹配、list 输出(不依赖 Electron)
  mcp.js               MCP 服务:工具定义、连接池、审计日志
  mcp-policy.js        AI 权限等级与高危命令规则
  ssh-auth.js          界面与 MCP 共用的 SSH 认证配置、指纹计算
  preload.js           安全桥接(contextBridge 暴露 window.sshBridge)
  renderer/
    index.html         界面结构
    styles.css         样式
    renderer.js        界面逻辑、xterm 终端、标签、SFTP、隧道
  lib/                 校验 / 错误处理 / 日志模块(尚未接入,见 DEVELOPMENT.md)
test/
  cli.test.js          命令行解析的单元测试(npm test)
  mcp.test.js          MCP 工具与权限的测试(连接内置的模拟 SSH 服务器)
  fake-sshd.js         测试用的最小 SSH / SFTP 服务器
docs/
  screenshot.png       README 截图
```

## 技术说明

- SSH 连接运行在主进程(Node 环境),通过 IPC 与渲染进程通信;渲染进程关闭了 `nodeIntegration`,只通过 `contextBridge` 暴露受限 API,较为安全。
- 终端输入输出通过 `ssh2` 的 shell channel 双向流转;窗口尺寸变化会调用 `setWindow` 同步到远端。
- 服务器指标通过独立的 exec 通道定时采集,不干扰交互终端。
- 应用移除了 Electron 默认菜单,避免其隐藏快捷键(Ctrl+R 重载、Ctrl+W 关窗)抢走终端按键。

开发相关说明见 [DEVELOPMENT.md](./DEVELOPMENT.md),改动记录见 [OPTIMIZATION_SUMMARY.md](./OPTIMIZATION_SUMMARY.md)。

## 许可证

[Apache License 2.0](./LICENSE)
