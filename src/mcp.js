'use strict';

// ---------------------------------------------------------------------------
// MCP 服务:让 Claude 等 AI 工具通过 Model Context Protocol 使用 SSH Studio
// 已保存的主机——列出主机、浏览 / 读取远程文件,以及(显式开启后)执行命令、写文件。
//
// 安全边界:
//   - 只能连接 SSH Studio 中已保存的主机,不接受任意地址。
//   - 每台主机在界面里单独设置「AI 权限」等级(见 src/mcp-policy.js),默认关闭:
//     关闭 → AI 看不到;只读 → 浏览 / 读文件;读写 → 可写文件;
//     执行命令 → 可执行命令但拦截高危命令;完全控制 → 不拦截,只在结果前加警告。
//   - `ssh-studio mcp --max-level <等级>` 可再给所有主机加一个上限。
//   - 主机指纹必须已在 known_hosts.json 中(先在界面里连接一次确认),
//     未知或变化的指纹一律拒绝,MCP 模式下不会自动信任。
//   - 命令有超时,输出和读取的文件有大小上限。
//   - 每次调用都追加写入审计日志 mcp-audit.log。
//   - 返回给 AI 的信息不包含密码、口令或私钥内容。
//
// 本模块不依赖 Electron:主机列表与指纹通过参数注入,便于测试。
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const { Client } = require('ssh2');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { fingerprintOf, hostKeyId, buildConnectConfig } = require('./ssh-auth');
const policy = require('./mcp-policy');

const DEFAULTS = {
  maxLevel: null,            // 全局上限(null = 不限,以各主机设置为准)
  timeoutSec: 60,           // run_command 默认超时
  maxTimeoutSec: 600,
  maxOutputBytes: 64 * 1024, // stdout / stderr 各自的上限
  maxReadBytes: 1024 * 1024,
  maxWriteBytes: 1024 * 1024,
  idleCloseMs: 2 * 60 * 1000, // 空闲连接自动断开
  auditFile: null,
};

class ToolError extends Error {}

const authOf = (h) => (h.privateKeyPath ? 'key' : h.password ? 'password' : 'none');
const addrOf = (h) => `${h.username}@${h.host}:${Number(h.port) || 22}`;

// POSIX shell 单引号转义
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function createMcpServer({ loadHosts, loadKnownHosts, version = '0.0.0', ...opts }) {
  const o = { ...DEFAULTS, ...opts };

  // ---- 审计日志 -----------------------------------------------------------
  function audit(entry) {
    if (!o.auditFile) return;
    try {
      fs.mkdirSync(path.dirname(o.auditFile), { recursive: true });
      fs.appendFileSync(o.auditFile, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, 'utf8');
    } catch { /* 日志失败不影响调用 */ }
  }

  // ---- 主机 ---------------------------------------------------------------
  const levelFor = (h) => policy.capLevel(policy.levelOf(h), o.maxLevel);

  function visibleHosts() {
    return loadHosts().filter((h) => levelFor(h) !== 'off');
  }

  const ACTION_TEXT = { read: '浏览或读取文件', write: '写入文件', exec: '执行命令' };

  function findHost(name, action) {
    const lc = String(name).toLowerCase();
    const list = visibleHosts();
    let m = list.filter((h) => (h.name || '').toLowerCase() === lc);
    if (!m.length) m = list.filter((h) => addrOf(h).toLowerCase() === lc || `${h.username}@${h.host}`.toLowerCase() === lc);
    if (!m.length) m = list.filter((h) => h.host.toLowerCase() === lc);
    if (m.length > 1) throw new ToolError(`"${name}" 匹配到多个主机:${m.map((h) => h.name || addrOf(h)).join(', ')},请用名称或 用户@地址:端口 指定。`);
    if (!m.length) {
      throw new ToolError(`没有可用的主机 "${name}"。可用主机:${list.map((h) => h.name || addrOf(h)).join(', ') || '(无)'}。`
        + ' 只能连接 SSH Studio 中已保存的主机,请先调用 list_hosts。');
    }
    const level = levelFor(m[0]);
    const need = policy.ACTION_LEVEL[action];
    if (!policy.atLeast(level, need)) {
      throw new ToolError(`主机 "${name}" 的 AI 权限是「${policy.labelOf(level)}」,不允许${ACTION_TEXT[action]}`
        + `(至少需要「${policy.labelOf(need)}」)。如确有需要,请用户在 SSH Studio 中编辑该主机的「AI 权限」。`);
    }
    if (authOf(m[0]) === 'none') {
      throw new ToolError(`主机 "${name}" 没有保存密码或私钥,MCP 模式无法弹窗询问。请在 SSH Studio 中为它保存凭据。`);
    }
    return m[0];
  }

  // ---- 连接池:每台主机复用一条连接,空闲一段时间后断开 --------------------
  const pool = new Map(); // key -> { conn, ready: Promise, sftp, timer, busy }

  function touch(entry, key) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (entry.busy > 0) return touch(entry, key);
      closeEntry(key);
    }, o.idleCloseMs);
    if (entry.timer.unref) entry.timer.unref();
  }

  function closeEntry(key) {
    const e = pool.get(key);
    if (!e) return;
    pool.delete(key);
    clearTimeout(e.timer);
    try { e.conn.end(); } catch { /* ignore */ }
  }

  function connect(host) {
    const key = `${host.id || ''}|${addrOf(host)}`;
    const existing = pool.get(key);
    if (existing) { touch(existing, key); return existing.ready.then(() => ({ entry: existing, key })); }

    const conn = new Client();
    let hostKeyProblem = null;
    const hostVerifier = (keyBuf) => {
      const fp = fingerprintOf(keyBuf);
      const id = hostKeyId(host.host, host.port);
      const known = loadKnownHosts()[id];
      if (known === fp) return true;
      hostKeyProblem = known
        ? `主机 ${id} 的指纹已变化(记录 ${known},现在 ${fp}),可能存在中间人攻击,已拒绝连接。确认无误后请在 SSH Studio 界面中重新连接并接受新指纹。`
        : `主机 ${id} 的指纹尚未被信任(${fp})。请先在 SSH Studio 界面中连接一次并确认指纹,之后 MCP 才能连接。`;
      return false;
    };
    const entry = { conn, sftp: null, timer: null, busy: 0 };
    entry.ready = new Promise((resolve, reject) => {
      let cfg;
      try {
        cfg = buildConnectConfig(conn, host, { hostVerifier });
      } catch (err) {
        reject(new ToolError(err.message));
        return;
      }
      conn.once('ready', resolve);
      conn.once('error', (err) => reject(new ToolError(hostKeyProblem || `连接 ${addrOf(host)} 失败: ${err.message}`)));
      conn.on('close', () => { if (pool.get(key) === entry) closeEntry(key); });
      conn.connect(cfg);
    });
    pool.set(key, entry);
    touch(entry, key);
    return entry.ready.then(
      () => ({ entry, key }),
      (err) => { closeEntry(key); throw err; },
    );
  }

  async function withConn(host, fn) {
    const { entry, key } = await connect(host);
    entry.busy++;
    try { return await fn(entry); } finally { entry.busy--; touch(entry, key); }
  }

  function sftpOf(entry) {
    if (entry.sftp) return Promise.resolve(entry.sftp);
    return new Promise((resolve, reject) => {
      entry.conn.sftp((err, sftp) => {
        if (err) return reject(new ToolError(`打开 SFTP 失败: ${err.message}`));
        entry.sftp = sftp;
        sftp.on('close', () => { entry.sftp = null; });
        resolve(sftp);
      });
    });
  }

  const pcall = (fn) => new Promise((resolve, reject) => fn((err, res) => (err ? reject(new ToolError(err.message)) : resolve(res))));

  // ---- 工具包装:统一的错误返回与审计 --------------------------------------
  const text = (t) => ({ content: [{ type: 'text', text: t }] });

  function wrap(name, fn, describeArgs) {
    return async (args) => {
      const started = Date.now();
      try {
        const res = await fn(args);
        audit({ tool: name, ...describeArgs(args), ok: true, ms: Date.now() - started });
        return res;
      } catch (err) {
        audit({ tool: name, ...describeArgs(args), ok: false, error: err.message, ms: Date.now() - started });
        if (err instanceof ToolError) return { ...text(err.message), isError: true };
        return { ...text(`内部错误: ${err.message}`), isError: true };
      }
    };
  }

  const server = new McpServer(
    { name: 'ssh-studio', version },
    {
      instructions:
        '通过 SSH Studio 已保存的主机操作远程服务器。先调用 list_hosts 查看可用主机和当前允许的操作;'
        + 'host 参数填主机名称。只能连接已保存且指纹已被信任的主机。'
        + ' 每台主机有各自的 AI 权限等级(只读 / 读写 / 执行命令 / 完全控制),超出等级的操作会被拒绝。'
        + ' 写文件和执行命令前,请先向用户说明要做什么;不要尝试绕过高危命令拦截。',
    },
  );

  const hostArg = z.string().describe('已保存主机的名称(见 list_hosts),也可写 用户@地址:端口');

  server.registerTool('list_hosts', {
    title: '列出主机',
    description: '列出 SSH Studio 中对 AI 开放的已保存主机(不含密码),以及每台主机的权限等级和允许的操作。',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, wrap('list_hosts', async () => {
    const hosts = visibleHosts().map((h) => {
      const level = levelFor(h);
      return {
        name: h.name || '',
        address: addrOf(h),
        auth: authOf(h),
        level,
        level_label: policy.labelOf(level),
        allowed: {
          read: policy.atLeast(level, 'read'),
          write_file: policy.atLeast(level, 'write'),
          run_command: policy.atLeast(level, 'exec'),
          dangerous_commands: level === 'full',
        },
      };
    });
    const out = {
      hosts,
      note: [
        hosts.length ? null : '没有对 AI 开放的主机:请用户在 SSH Studio 中编辑主机,把「AI 权限」设为只读或更高。',
        hosts.some((h) => h.auth === 'none') ? 'auth 为 none 的主机没有保存凭据,MCP 无法连接。' : null,
      ].filter(Boolean).join(' ') || undefined,
    };
    return text(JSON.stringify(out, null, 2));
  }, () => ({})));

  server.registerTool('list_directory', {
    title: '列出远程目录',
    description: '通过 SFTP 列出远程目录内容。path 留空时为登录用户的家目录。',
    inputSchema: {
      host: hostArg,
      path: z.string().optional().describe('远程目录路径,默认家目录'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap('list_directory', async ({ host, path: dir }) => {
    const h = findHost(host, 'read');
    return withConn(h, async (entry) => {
      const sftp = await sftpOf(entry);
      const abs = await pcall((cb) => sftp.realpath(dir || '.', cb));
      const list = await pcall((cb) => sftp.readdir(abs, cb));
      const rows = list
        .filter((it) => it.filename !== '.' && it.filename !== '..')
        .map((it) => {
          const a = it.attrs;
          const type = a.isDirectory() ? 'dir' : a.isSymbolicLink() ? 'link' : 'file';
          return { name: it.filename, type, size: a.size, mtime: new Date(a.mtime * 1000).toISOString() };
        })
        .sort((x, y) => (y.type === 'dir') - (x.type === 'dir') || x.name.localeCompare(y.name));
      return text(JSON.stringify({ path: abs, entries: rows }, null, 2));
    });
  }, (a) => ({ host: a.host, path: a.path || '~' })));

  server.registerTool('read_file', {
    title: '读取远程文件',
    description: `通过 SFTP 读取远程文本文件(UTF-8)。默认最多读取 ${o.maxReadBytes} 字节,超出部分截断。二进制文件会被拒绝。`,
    inputSchema: {
      host: hostArg,
      path: z.string().min(1).describe('远程文件路径'),
      max_bytes: z.number().int().positive().max(o.maxReadBytes).optional().describe('最多读取的字节数'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, wrap('read_file', async ({ host, path: file, max_bytes: maxBytes }) => {
    const h = findHost(host, 'read');
    const limit = maxBytes || o.maxReadBytes;
    return withConn(h, async (entry) => {
      const sftp = await sftpOf(entry);
      const st = await pcall((cb) => sftp.stat(file, cb));
      if (st.isDirectory()) throw new ToolError(`${file} 是目录,请用 list_directory`);
      const handle = await pcall((cb) => sftp.open(file, 'r', cb));
      const want = Math.min(limit, st.size);
      const buf = Buffer.alloc(want);
      let got = 0;
      try {
        while (got < want) {
          const n = await pcall((cb) => sftp.read(handle, buf, got, want - got, got, cb));
          if (!n) break;
          got += n;
        }
      } finally {
        sftp.close(handle, () => {});
      }
      const data = buf.subarray(0, got);
      if (data.includes(0)) throw new ToolError(`${file} 看起来是二进制文件(${st.size} 字节),read_file 只支持文本`);
      const truncated = st.size > got ? `\n\n[已截断:文件共 ${st.size} 字节,只读取了前 ${got} 字节]` : '';
      return text(data.toString('utf8') + truncated);
    });
  }, (a) => ({ host: a.host, path: a.path })));

  server.registerTool('write_file', {
    title: '写入远程文件',
    description: '⚠️ 会修改远程主机。通过 SFTP 把 UTF-8 文本写入远程文件,需要主机权限「读写」或以上。目标已存在时需要 overwrite=true 才会覆盖。',
    inputSchema: {
      host: hostArg,
      path: z.string().min(1).describe('远程文件路径'),
      content: z.string().describe('要写入的文本'),
      overwrite: z.boolean().optional().describe('目标已存在时是否覆盖,默认 false'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, wrap('write_file', async ({ host, path: file, content, overwrite }) => {
    const h = findHost(host, 'write');
    const data = Buffer.from(content, 'utf8');
    if (data.length > o.maxWriteBytes) throw new ToolError(`内容过大(${data.length} 字节),上限 ${o.maxWriteBytes}`);
    return withConn(h, async (entry) => {
      const sftp = await sftpOf(entry);
      const exists = await new Promise((resolve) => sftp.stat(file, (err, st) => resolve(err ? null : st)));
      if (exists && exists.isDirectory()) throw new ToolError(`${file} 是目录`);
      if (exists && !overwrite) throw new ToolError(`${file} 已存在;确认要覆盖时请传 overwrite=true`);
      await pcall((cb) => sftp.writeFile(file, data, cb));
      return text(`已写入 ${file}(${data.length} 字节${exists ? ',覆盖了原文件' : ''})`);
    });
  }, (a) => ({ host: a.host, path: a.path, bytes: Buffer.byteLength(a.content || ''), overwrite: !!a.overwrite })));

  server.registerTool('run_command', {
    title: '在远程主机执行命令',
    description: `⚠️ 高风险:在远程主机上用其默认 shell 执行一条非交互命令,返回退出码、stdout 和 stderr。`
      + '需要主机权限「执行命令」或以上;「执行命令」等级会拒绝 rm -rf、格式化、关机等高危命令,「完全控制」等级放行但会标注警告。'
      + `默认超时 ${o.timeoutSec} 秒;stdout / stderr 各最多保留 ${o.maxOutputBytes} 字节。不支持需要交互输入的命令。`,
    inputSchema: {
      host: hostArg,
      command: z.string().min(1).describe('要执行的 shell 命令'),
      cwd: z.string().optional().describe('执行前切换到的目录'),
      timeout_sec: z.number().int().positive().max(o.maxTimeoutSec).optional().describe('超时秒数'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, wrap('run_command', async ({ host, command, cwd, timeout_sec: timeoutSec }) => {
    const h = findHost(host, 'exec');
    const danger = policy.dangerousReasons(command);
    if (danger.length && levelFor(h) !== 'full') {
      throw new ToolError(`⛔ 已拦截高危命令(${danger.join('、')})。主机 "${host}" 的 AI 权限是「${policy.labelOf(levelFor(h))}」,`
        + '不允许执行此类命令。请把命令交给用户自己执行;如用户确认需要由 AI 执行,可把该主机的「AI 权限」改为「完全控制」。');
    }
    const warn = danger.length ? `⚠️ 高危命令警告:${danger.join('、')}(主机权限为「完全控制」,已放行)\n` : '';
    const full = cwd ? `cd -- ${shq(cwd)} && ${command}` : command;
    const limitMs = (timeoutSec || o.timeoutSec) * 1000;
    return withConn(h, (entry) => new Promise((resolve, reject) => {
      entry.conn.exec(full, (err, ch) => {
        if (err) return reject(new ToolError(`执行失败: ${err.message}`));
        const out = { stdout: [], stderr: [], n: { stdout: 0, stderr: 0 }, cut: { stdout: 0, stderr: 0 } };
        // 每路输出只保留前 maxOutputBytes 字节,其余只计数
        const collect = (k) => (d) => {
          const keep = Math.min(Math.max(o.maxOutputBytes - out.n[k], 0), d.length);
          if (keep) out[k].push(d.subarray(0, keep));
          out.n[k] += keep;
          out.cut[k] += d.length - keep;
        };
        ch.on('data', collect('stdout'));
        ch.stderr.on('data', collect('stderr'));
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try { ch.signal('KILL'); } catch { /* ignore */ }
          try { ch.close(); } catch { /* ignore */ }
        }, limitMs);
        let code = null;
        let signal = null;
        ch.on('exit', (c, sig) => { code = c; signal = sig || null; });
        ch.on('close', () => {
          clearTimeout(timer);
          const part = (k) => {
            const s = Buffer.concat(out[k]).toString('utf8');
            return out.cut[k] ? `${s}\n[已截断 ${out.cut[k]} 字节]` : s;
          };
          const head = timedOut
            ? `超时(${limitMs / 1000} 秒),已终止`
            : `退出码: ${code === null ? '未知' : code}${signal ? `(信号 ${signal})` : ''}`;
          const res = text(`${warn}${head}\n--- stdout ---\n${part('stdout')}\n--- stderr ---\n${part('stderr')}`);
          if (timedOut || (code !== null && code !== 0)) res.isError = true;
          resolve(res);
        });
      });
    }));
  }, (a) => ({ host: a.host, command: a.command, cwd: a.cwd, dangerous: policy.dangerousReasons(a.command || '').length > 0 || undefined })));

  server.closeAllConnections = () => { for (const k of [...pool.keys()]) closeEntry(k); };
  return server;
}

// 在 stdio 上运行(由 `ssh-studio mcp` 调用)。stdout 专用于协议,日志一律写 stderr。
async function runStdio(options, { onClose } = {}) {
  // eslint-disable-next-line no-console
  console.log = console.info = (...a) => process.stderr.write(`${a.join(' ')}\n`);
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();
  const done = () => { server.closeAllConnections(); if (onClose) onClose(); };
  transport.onclose = done;
  process.stdin.on('end', done);
  await server.connect(transport);
  const open = options.loadHosts().map((h) => [h, policy.capLevel(policy.levelOf(h), options.maxLevel)]).filter(([, l]) => l !== 'off');
  process.stderr.write(`ssh-studio MCP 服务已启动,对 AI 开放 ${open.length} 台主机`
    + `${open.length ? `:${open.map(([h, l]) => `${h.name || h.host}(${policy.labelOf(l)})`).join(', ')}` : '(请在界面中为主机设置 AI 权限)'}`
    + `${options.maxLevel ? `;全局上限「${policy.labelOf(options.maxLevel)}」` : ''}\n`);
  return server;
}

module.exports = { createMcpServer, runStdio, DEFAULTS, shq, auditPath: (dir) => path.join(dir, 'mcp-audit.log') };
