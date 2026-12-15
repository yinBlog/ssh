'use strict';

// ---------------------------------------------------------------------------
// 命令行入口:参数解析、已保存主机的匹配、列表输出。
// 本模块不依赖 Electron,主进程(src/main.js)和 bin/ssh-studio.js 共用。
// ---------------------------------------------------------------------------

const fs = require('fs');
const os = require('os');
const path = require('path');

const HELP = `SSH Studio 命令行

用法:
  ssh-studio                         启动图形界面
  ssh-studio <主机名>                 启动并连接一个已保存的主机
  ssh-studio [用户@]地址[:端口]        启动并连接一个临时地址(不保存)
  ssh-studio connect <目标>           同上
  ssh-studio list [--json]           列出已保存的主机,不打开窗口

选项:
  -p, --port <端口>        覆盖端口
  -l, --user <用户名>      覆盖用户名
  -i, --identity <路径>    使用私钥文件
      --json               list 以 JSON 输出(不含密码等敏感字段)
  -h, --help               显示本帮助
  -v, --version            显示版本

说明:
  <主机名> 按已保存主机的名称匹配(不区分大小写),其次匹配地址。
  应用已在运行时,命令会在已打开的窗口中新开一个会话标签。
  没有保存密码 / 私钥的主机,连接时会在窗口中询问密码。
`;

class CliError extends Error {}

// Electron / Chromium 可能自行追加的开关,解析时忽略
const PASSTHROUGH = /^--(dev|inspect|remote-debugging|no-sandbox|disable-|enable-|allow-|original-process-start-time|user-data-dir|lang)/;

function parseArgs(argv) {
  const out = { command: 'gui', target: null, port: null, user: null, identity: null, json: false };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined || v === '') throw new CliError(`选项 ${a} 需要一个值`);
      return v;
    };
    if (a === '-h' || a === '--help') out.command = 'help';
    else if (a === '-v' || a === '--version') out.command = 'version';
    else if (a === '--json') out.json = true;
    else if (a === '-p' || a === '--port') out.port = val();
    else if (a === '-l' || a === '--user') out.user = val();
    else if (a === '-i' || a === '--identity') out.identity = val();
    else if (a.startsWith('--port=')) out.port = a.slice(7);
    else if (a.startsWith('--user=')) out.user = a.slice(7);
    else if (a.startsWith('--identity=')) out.identity = a.slice(11);
    else if (PASSTHROUGH.test(a)) { /* 交给 Electron */ }
    else if (a.startsWith('-') && a !== '-') throw new CliError(`未知选项:${a}(用 --help 查看用法)`);
    else pos.push(a);
  }

  if (out.port !== null) {
    const n = Number(out.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new CliError(`端口需在 1–65535 之间:${out.port}`);
    out.port = n;
  }

  if (out.command === 'help' || out.command === 'version') return out;

  const [first, ...rest] = pos;
  if (first === 'list' || first === 'ls') {
    if (rest.length) throw new CliError(`list 不接受参数:${rest.join(' ')}`);
    out.command = 'list';
  } else if (first === 'help') {
    out.command = 'help';
  } else if (first === 'connect') {
    if (rest.length !== 1) throw new CliError('用法:ssh-studio connect <主机名 | 用户@地址[:端口]>');
    out.command = 'connect';
    out.target = rest[0];
  } else if (first !== undefined) {
    if (rest.length) throw new CliError(`多余的参数:${rest.join(' ')}`);
    out.command = 'connect';
    out.target = first;
  }
  if (out.command !== 'connect' && (out.port || out.user || out.identity)) {
    throw new CliError('-p / -l / -i 只能与连接目标一起使用');
  }
  return out;
}

// 解析 [user@]host[:port],支持 [IPv6]:port
function parseAddress(s) {
  let user = null;
  let rest = s;
  const at = s.lastIndexOf('@');
  if (at >= 0) { user = s.slice(0, at); rest = s.slice(at + 1); }
  let host = rest;
  let port = null;
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (v6) { host = v6[1]; port = v6[2] ? Number(v6[2]) : null; }
  else if ((rest.match(/:/g) || []).length === 1) {
    const [h, p] = rest.split(':');
    host = h;
    if (!/^\d+$/.test(p)) throw new CliError(`端口无效:${s}`);
    port = Number(p);
  }
  if (!host || /\s/.test(host)) throw new CliError(`地址无效:${s}`);
  if (user === '') throw new CliError(`用户名为空:${s}`);
  if (port !== null && (port < 1 || port > 65535)) throw new CliError(`端口需在 1–65535 之间:${s}`);
  return { user, host, port };
}

const looksLikeAddress = (s) => s.includes('@') || s.includes('.') || s.includes(':') || s === 'localhost';

// 按名称 / 地址匹配已保存主机;都匹配不到且像地址时,返回临时主机。
// 返回 { host, saved }:host 为连接配置(含已保存凭据),saved 表示是否来自已保存列表。
function resolveTarget(opts, hosts) {
  const t = opts.target;
  const lc = t.toLowerCase();
  let matches = hosts.filter((h) => (h.name || '').toLowerCase() === lc);
  if (!matches.length) matches = hosts.filter((h) => h.id === t);
  if (!matches.length) {
    matches = hosts.filter((h) => h.host.toLowerCase() === lc || `${h.username}@${h.host}`.toLowerCase() === lc
      || `${h.username}@${h.host}:${h.port || 22}`.toLowerCase() === lc);
  }
  if (matches.length > 1) {
    throw new CliError(`"${t}" 匹配到多个已保存主机:\n${matches.map((h) => `  - ${describe(h)}`).join('\n')}\n请改用更具体的名称或 用户@地址:端口。`);
  }

  let host;
  let saved = false;
  if (matches.length === 1) {
    host = { ...matches[0] };
    saved = true;
  } else {
    if (!looksLikeAddress(t)) {
      const names = hosts.map((h) => h.name).filter(Boolean);
      throw new CliError(`没有名为 "${t}" 的已保存主机。${names.length ? `\n已保存:${names.join(', ')}` : ''}\n连接临时地址请写成 用户@${t}`);
    }
    const a = parseAddress(t);
    host = { name: '', host: a.host, port: a.port || 22, username: a.user || os.userInfo().username, password: '', privateKeyPath: '', passphrase: '' };
  }

  if (opts.port) host.port = opts.port;
  if (opts.user) host.username = opts.user;
  if (opts.identity) host.privateKeyPath = path.resolve(opts.identity);
  return { host, saved };
}

function authOf(h) {
  if (h.privateKeyPath) return 'key';
  if (h.password) return 'password';
  return 'ask';
}

function describe(h) {
  return `${h.name || h.host}  ${h.username}@${h.host}:${h.port || 22}`;
}

// list 输出:不包含任何敏感字段
function formatList(hosts, json) {
  const rows = hosts.map((h) => ({
    name: h.name || '', host: h.host, port: Number(h.port) || 22, username: h.username, auth: authOf(h),
  }));
  if (json) return `${JSON.stringify(rows, null, 2)}\n`;
  if (!rows.length) return '还没有保存的主机。\n';
  const cols = [
    ['名称', (r) => r.name || '-'],
    ['地址', (r) => `${r.username}@${r.host}:${r.port}`],
    ['认证', (r) => ({ key: '私钥', password: '密码', ask: '连接时询问' })[r.auth]],
  ];
  // 中文按 2 列宽对齐
  const width = (s) => [...s].reduce((n, c) => n + (/[ᄀ-￿]/.test(c) ? 2 : 1), 0);
  const pad = (s, w) => s + ' '.repeat(Math.max(0, w - width(s)));
  const ws = cols.map(([t, f]) => Math.max(width(t), ...rows.map((r) => width(f(r)))));
  const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : pad(c, ws[i]))).join('  ');
  return `${[line(cols.map(([t]) => t)), ...rows.map((r) => line(cols.map(([, f]) => f(r))))].join('\n')}\n`;
}

// 读取 hosts.json 原文(不解密:列表与匹配只需要名称和地址)
function readHostsFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return []; }
}

// 与 Electron 的 app.getPath('userData') 一致:<appData>/<package name>
function defaultUserDataDir(appName) {
  const home = os.homedir();
  let base;
  if (process.platform === 'win32') base = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  else if (process.platform === 'darwin') base = path.join(home, 'Library', 'Application Support');
  else base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, appName);
}

module.exports = { HELP, CliError, parseArgs, parseAddress, resolveTarget, formatList, readHostsFile, defaultUserDataDir };
