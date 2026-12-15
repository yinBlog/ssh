'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const cli = require('../src/cli');

const hosts = [
  { id: 'h_1', name: 'prod', host: '10.0.0.1', port: 22, username: 'root', password: 'enc:xxx' },
  { id: 'h_2', name: 'Dev', host: 'dev.example.com', port: 2222, username: 'alice', privateKeyPath: '/k' },
  { id: 'h_3', name: 'web1', host: 'web.example.com', port: 22, username: 'www' },
  { id: 'h_4', name: 'web2', host: 'web.example.com', port: 22, username: 'deploy' },
];

test('无参数 = 启动界面;--dev 等 Electron 开关被忽略', () => {
  assert.strictEqual(cli.parseArgs([]).command, 'gui');
  assert.strictEqual(cli.parseArgs(['--dev']).command, 'gui');
});

test('help / version / list', () => {
  assert.strictEqual(cli.parseArgs(['-h']).command, 'help');
  assert.strictEqual(cli.parseArgs(['help']).command, 'help');
  assert.strictEqual(cli.parseArgs(['--version']).command, 'version');
  const l = cli.parseArgs(['list', '--json']);
  assert.strictEqual(l.command, 'list');
  assert.strictEqual(l.json, true);
  assert.throws(() => cli.parseArgs(['list', 'x']), cli.CliError);
});

test('连接目标与选项', () => {
  const o = cli.parseArgs(['connect', 'prod', '-p', '2200', '-l', 'admin', '--identity=~/k']);
  assert.deepStrictEqual([o.command, o.target, o.port, o.user, o.identity], ['connect', 'prod', 2200, 'admin', '~/k']);
  assert.strictEqual(cli.parseArgs(['prod']).target, 'prod');
  assert.throws(() => cli.parseArgs(['-p', '99999', 'prod']), cli.CliError);
  assert.throws(() => cli.parseArgs(['-p']), cli.CliError);
  assert.throws(() => cli.parseArgs(['-x', 'prod']), cli.CliError);
  assert.throws(() => cli.parseArgs(['a', 'b']), cli.CliError);
  assert.throws(() => cli.parseArgs(['-p', '22']), cli.CliError);
});

test('地址解析', () => {
  assert.deepStrictEqual(cli.parseAddress('u@h.com:2022'), { user: 'u', host: 'h.com', port: 2022 });
  assert.deepStrictEqual(cli.parseAddress('h.com'), { user: null, host: 'h.com', port: null });
  assert.deepStrictEqual(cli.parseAddress('u@[::1]:22'), { user: 'u', host: '::1', port: 22 });
  assert.deepStrictEqual(cli.parseAddress('fe80::1'), { user: null, host: 'fe80::1', port: null });
  assert.throws(() => cli.parseAddress('u@h:abc'), cli.CliError);
  assert.throws(() => cli.parseAddress('@h'), cli.CliError);
});

test('按名称匹配(不区分大小写)并保留已保存凭据', () => {
  const r = cli.resolveTarget({ target: 'dev' }, hosts);
  assert.strictEqual(r.saved, true);
  assert.strictEqual(r.host.id, 'h_2');
  assert.strictEqual(r.host.privateKeyPath, '/k');
});

test('按地址匹配,歧义时报错', () => {
  assert.strictEqual(cli.resolveTarget({ target: '10.0.0.1' }, hosts).host.id, 'h_1');
  assert.strictEqual(cli.resolveTarget({ target: 'www@web.example.com' }, hosts).host.id, 'h_3');
  assert.throws(() => cli.resolveTarget({ target: 'web.example.com' }, hosts), /多个/);
});

test('选项覆盖已保存主机的字段', () => {
  const r = cli.resolveTarget({ target: 'prod', port: 2200, user: 'admin', identity: 'id_rsa' }, hosts);
  assert.deepStrictEqual([r.host.port, r.host.username, r.host.privateKeyPath], [2200, 'admin', path.resolve('id_rsa')]);
  assert.strictEqual(hosts[0].port, 22); // 不修改原数据
});

test('临时地址;无法识别的裸名称报错', () => {
  const r = cli.resolveTarget({ target: 'bob@1.2.3.4:2022' }, hosts);
  assert.strictEqual(r.saved, false);
  assert.deepStrictEqual([r.host.username, r.host.host, r.host.port, r.host.id], ['bob', '1.2.3.4', 2022, undefined]);
  assert.throws(() => cli.resolveTarget({ target: 'prdo' }, hosts), /没有名为/);
  assert.strictEqual(cli.resolveTarget({ target: 'bob@prdo' }, hosts).host.host, 'prdo');
});

test('list 输出不含敏感字段', () => {
  const text = cli.formatList(hosts, false);
  assert.match(text, /prod\s+root@10\.0\.0\.1:22\s+密码/);
  assert.match(text, /连接时询问/);
  assert.doesNotMatch(text, /enc:/);
  const json = JSON.parse(cli.formatList(hosts, true));
  assert.deepStrictEqual(Object.keys(json[0]).sort(), ['aiLevel', 'auth', 'host', 'name', 'port', 'username']);
  assert.strictEqual(cli.formatList([], false), '还没有保存的主机。\n');
});
