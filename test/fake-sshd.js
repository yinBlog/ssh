'use strict';

// 测试用的最小 SSH 服务器:密码认证、exec(用本机 sh 执行)、SFTP(映射到本机文件系统)。
const fs = require('fs');
const { spawn } = require('child_process');
const { Server, utils } = require('ssh2');

const { STATUS_CODE, OPEN_MODE } = utils.sftp;

function attrsOf(st) {
  return { mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) };
}

function startFakeSshd({ username = 'tester', password = 'secret', home }) {
  const hostKey = utils.generateKeyPairSync('ed25519').private;
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === username && ctx.password === password) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('error', () => {});
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acc, _rej, info) => {
          const ch = acc();
          const p = spawn('sh', ['-c', info.command], { cwd: home });
          p.stdout.pipe(ch, { end: false });
          p.stderr.pipe(ch.stderr, { end: false });
          ch.on('signal', () => p.kill('SIGKILL'));
          ch.on('close', () => p.kill('SIGKILL'));
          p.on('close', (code, sig) => {
            if (sig) ch.exit(sig.replace(/^SIG/, ''), false, '');
            else ch.exit(code);
            ch.end();
          });
        });
        session.on('sftp', (acc) => {
          const sftp = acc();
          const handles = new Map();
          let seq = 0;
          const abs = (p) => (p.startsWith('/') ? p : `${home}/${p === '.' ? '' : p}`).replace(/\/+$/, '') || '/';
          const newHandle = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(++seq); handles.set(seq, v); return b; };
          const getHandle = (b) => handles.get(b.readUInt32BE(0));
          const fail = (id, e) => sftp.status(id, e && e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE, e && e.message);
          sftp.on('REALPATH', (id, p) => sftp.name(id, [{ filename: abs(p), longname: abs(p), attrs: {} }]));
          const doStat = (id, p) => fs.stat(abs(p), (e, st) => (e ? fail(id, e) : sftp.attrs(id, attrsOf(st))));
          sftp.on('STAT', doStat);
          sftp.on('LSTAT', doStat);
          sftp.on('FSTAT', (id, h) => fs.fstat(getHandle(h).fd, (e, st) => (e ? fail(id, e) : sftp.attrs(id, attrsOf(st)))));
          sftp.on('OPEN', (id, p, flags) => {
            const f = (flags & OPEN_MODE.WRITE) ? ((flags & OPEN_MODE.APPEND) ? 'a' : 'w') : 'r';
            fs.open(abs(p), f, (e, fd) => (e ? fail(id, e) : sftp.handle(id, newHandle({ fd }))));
          });
          sftp.on('READ', (id, h, offset, len) => {
            const buf = Buffer.alloc(len);
            fs.read(getHandle(h).fd, buf, 0, len, offset, (e, n) => {
              if (e) return fail(id, e);
              if (!n) return sftp.status(id, STATUS_CODE.EOF);
              sftp.data(id, buf.subarray(0, n));
            });
          });
          sftp.on('WRITE', (id, h, offset, data) => fs.write(getHandle(h).fd, data, 0, data.length, offset, (e) => (e ? fail(id, e) : sftp.status(id, STATUS_CODE.OK))));
          sftp.on('OPENDIR', (id, p) => fs.readdir(abs(p), (e, names) => (e ? fail(id, e) : sftp.handle(id, newHandle({ dir: abs(p), names, done: false })))));
          sftp.on('READDIR', (id, h) => {
            const d = getHandle(h);
            if (d.done) return sftp.status(id, STATUS_CODE.EOF);
            d.done = true;
            sftp.name(id, d.names.map((n) => ({ filename: n, longname: n, attrs: attrsOf(fs.lstatSync(`${d.dir}/${n}`)) })));
          });
          sftp.on('CLOSE', (id, h) => {
            const v = getHandle(h);
            handles.delete(h.readUInt32BE(0));
            if (v && v.fd !== undefined) fs.close(v.fd, () => sftp.status(id, STATUS_CODE.OK));
            else sftp.status(id, STATUS_CODE.OK);
          });
        });
      });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hostKey })));
}

module.exports = { startFakeSshd };
