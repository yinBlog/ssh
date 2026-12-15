#!/usr/bin/env node
'use strict';

// 终端命令 `ssh-studio`(npm link / npm i -g 后可用)。
// help / version / list 直接在 Node 里完成,不启动 Electron;
// 连接与启动界面则把参数原样交给 Electron 主进程(src/main.js)。

const path = require('path');
const { spawn } = require('child_process');
const cli = require('../src/cli');
const pkg = require('../package.json');

const args = process.argv.slice(2);

function fail(msg) {
  process.stderr.write(`ssh-studio: ${msg}\n`);
  process.exit(1);
}

let opts;
try {
  opts = cli.parseArgs(args);
} catch (e) {
  if (e instanceof cli.CliError) fail(e.message);
  throw e;
}

const userData = process.env.SSH_STUDIO_USER_DATA || cli.defaultUserDataDir(pkg.name);
const hosts = () => cli.readHostsFile(path.join(userData, 'hosts.json'));

if (opts.command === 'help') { process.stdout.write(cli.HELP); process.exit(0); }
if (opts.command === 'version') { process.stdout.write(`${pkg.version}\n`); process.exit(0); }
if (opts.command === 'list') { process.stdout.write(cli.formatList(hosts(), opts.json)); process.exit(0); }

// 先在终端里校验目标,错误能直接显示在命令行
if (opts.command === 'connect') {
  try { cli.resolveTarget(opts, hosts()); } catch (e) {
    if (e instanceof cli.CliError) fail(e.message);
    throw e;
  }
}

let electron;
try { electron = require('electron'); } catch { fail('找不到 Electron,请先在项目目录运行 npm install'); }

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [path.join(__dirname, '..'), ...args], { detached: true, stdio: 'ignore', env });
child.unref();
