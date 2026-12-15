# SSH Studio 开发指南

## 环境要求

- **Node.js** 18 或更高版本(已在 Node 24 上验证)
- **npm** 8 或更高版本
- 主要在 **Windows** 上使用和测试;macOS / Linux 理论可运行,但未系统验证

## 快速开始

```bash
git clone https://github.com/yinBlog/ssh.git
cd ssh
npm install      # 首次会下载 Electron,可能较慢
npm start        # 普通启动
npm run dev      # 调试启动:自动打开开发者工具
```

也可以设置环境变量 `SSH_STUDIO_DEVTOOLS=1` 后用 `npm start` 启动,效果同 `npm run dev`。

### 可用脚本

| 脚本 | 作用 |
| --- | --- |
| `npm start` | 启动应用 |
| `npm run dev` | 启动应用并打开开发者工具 |
| `npm run cli -- <参数>` | 运行命令行入口(同 `ssh-studio <参数>`),如 `npm run cli -- list` |
| `npm test` | 运行测试(Node 内置 `node:test`):命令行解析、MCP 工具与权限(用 `test/fake-sshd.js` 模拟 SSH 服务器,不需要真实主机) |
| `npm run rebuild` | 调用 `electron-rebuild` 重建原生模块(需要自行安装 `electron-rebuild`) |

项目目前**没有**打包脚本和 CI;自动化测试覆盖命令行和 MCP 服务,界面部分仍需手动验证。

设置环境变量 `SSH_STUDIO_USER_DATA=<目录>` 可让应用和命令行使用另一份数据目录,便于测试时不碰真实的主机列表。

## 项目结构

```
ssh/
├── bin/ssh-studio.js        `ssh-studio` 命令:help / list 在 Node 中完成,其余交给 Electron
├── src/
│   ├── cli.js               命令行参数解析、主机匹配、list 输出(主进程与 bin 共用)
│   ├── mcp.js               MCP 服务(ssh-studio mcp):工具、连接池、审计日志
│   ├── mcp-policy.js        AI 权限等级与高危命令规则(renderer.js 的 MCP_LEVELS 需与之同步)
│   ├── ssh-auth.js          界面与 MCP 共用的认证配置和指纹计算
│   ├── main.js              主进程:窗口、主机持久化、ssh2 连接、SFTP、端口转发、指纹校验
│   ├── preload.js           contextBridge 安全桥接,暴露 window.sshBridge
│   ├── renderer/
│   │   ├── index.html       界面结构(标题栏、主机栏、标签栏、状态栏、各弹窗)
│   │   ├── styles.css       样式(深色主题,CSS 变量定义在 :root)
│   │   └── renderer.js      界面逻辑:主机列表、终端标签、SFTP、隧道、快捷键
│   └── lib/                 校验 / 错误处理 / 日志模块(尚未接入,见下文)
├── test/                    cli / mcp 测试与模拟 SSH 服务器
├── docs/screenshot.png      README 截图
├── package.json
├── README.md
├── DEVELOPMENT.md           本文件
└── OPTIMIZATION_SUMMARY.md  改动记录
```

## 架构要点

- **SSH 全部运行在主进程**。渲染进程关闭了 `nodeIntegration`,只能通过 `window.sshBridge` 调用主进程。
- **标签和会话分离**。渲染进程里一个标签(`tabId`)对应一个 xterm 终端;底层 SSH 会话(`sessionId`)在重连时会变,标签不变。主进程事件通过 `sessionToTab` 路由到对应标签。
- **会话状态**:`connecting` → `connected` → `error` / `closed`。进入结束状态后,同一会话的后续状态事件会被忽略(ssh2 在 error 后常再发 end)。
- **弹窗栈**:所有弹窗通过 `openOverlay` / `closeOverlay` 管理,Esc 只关闭最上层并走它的取消逻辑。需要确认时用 `confirmDialog()`,不要用系统 `confirm` / `alert`。
- **快捷键**:应用级快捷键集中在 `isAppShortcut()`,终端的 `attachCustomKeyEventHandler` 会把这些键让给应用。新增快捷键时注意不要占用终端常用键(如 `Ctrl+R`、`Ctrl+W`、`Ctrl+B`)。
- **命令行入口**:主进程启动时先用 `src/cli.js` 解析参数。`list` / `--help` / `--version` 打印后直接退出,不建窗口;连接目标会先校验,再通过 `requestSingleInstanceLock` 转交给已运行的实例(`second-instance`)。要打开的会话排进队列,等渲染进程发出 `cli:ready` 后以 `cli:open` 事件投递,渲染进程调用已有的 `connectHost()` 打开标签。
- **MCP 服务**:`ssh-studio mcp` 不建窗口、不占单实例锁,在 Electron 里跑是为了用 `safeStorage` 解密密码;`src/mcp.js` 本身不依赖 Electron,主机列表和指纹通过参数注入,测试里直接用。stdout 只能写 MCP 协议,日志一律写 stderr。权限检查都在 `findHost(name, action)` 里,新增工具时务必传入正确的 action。标题栏的「🤖 AI 接入」面板通过 `mcp:info` 拿到按本机路径生成的配置(开发态为 `electron <应用目录> mcp`,打包后为 `<可执行文件> mcp`)。
- **默认菜单已移除**(`Menu.setApplicationMenu(null)`),原因同上;`F12` 通过 `before-input-event` 单独处理。

## 新增 IPC 接口

1. 主进程 `src/main.js`:

   ```javascript
   ipcMain.handle('feature:action', async (_e, arg) => {
     return doSomething(arg); // 抛出的异常会在渲染进程变成 rejected Promise
   });
   ```

2. 预加载 `src/preload.js`,加到 `sshBridge` 对象里:

   ```javascript
   featureAction: (arg) => ipcRenderer.invoke('feature:action', arg),
   ```

3. 渲染进程 `src/renderer/renderer.js`:

   ```javascript
   try {
     const result = await api.featureAction(arg);
   } catch (e) {
     toast(cleanErr(e), true); // cleanErr 会去掉 Electron 包装的冗长前缀
   }
   ```

## `src/lib/` 模块的现状

`src/lib/` 下的 `validators.js`、`error-handler.js`、`logger.js` 是后来添加的,目前有两个问题:

1. 文件里的换行被写成了字面的 `\n`,整个文件只有一行,**无法被 `require`**。
2. `main.js` 和 `renderer.js` 都**没有引用**它们。

在修复并接入之前,请不要依赖这些模块。目前主机表单的校验在 `renderer.js` 的 `readHostForm()` 里完成。

## 调试

- `npm run dev` 启动时自动打开开发者工具,任何时候按 `F12` 切换。
- 终端获得焦点时 `F12` 仍然有效(由主进程拦截)。
- 用户数据目录(Windows):`%APPDATA%\ssh-connect-tool\`,包含 `hosts.json`、`settings.json`、`known_hosts.json`。删除 `known_hosts.json` 可以重置已信任的主机指纹。

## 代码风格

- 文件顶部 `'use strict'`,2 空格缩进,使用 `const` / `let`
- 函数用 camelCase,常量用 UPPER_SNAKE_CASE
- 注释和界面文案使用中文
- 插入用户数据到 DOM 时用 `textContent`,不要拼进 `innerHTML`

## 提交信息

使用 [Conventional Commits](https://www.conventionalcommits.org/) 格式,例如 `feat: ...`、`fix: ...`、`docs: ...`。

## 许可证

Apache License 2.0,见 [LICENSE](./LICENSE)。
