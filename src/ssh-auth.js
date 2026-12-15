'use strict';

// ---------------------------------------------------------------------------
// 共用的 SSH 连接配置:界面(src/main.js)与 MCP 服务(src/mcp.js)都用它,
// 保证两边的认证方式和主机指纹格式一致。不依赖 Electron。
// ---------------------------------------------------------------------------

const fs = require('fs');
const crypto = require('crypto');

function fingerprintOf(keyBuf) {
  return `SHA256:${crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '')}`;
}

// known_hosts.json 的键
const hostKeyId = (host, port) => `${host}:${Number(port) || 22}`;

// 根据主机配置生成 ssh2 的 connect 参数,并在需要时为 conn 挂上
// keyboard-interactive 应答。读取私钥失败时抛出 Error。
function buildConnectConfig(conn, cfg, { hostVerifier, readyTimeout = 20000, keepaliveInterval = 15000 } = {}) {
  const auth = {
    host: cfg.host,
    port: Number(cfg.port) || 22,
    username: cfg.username,
    readyTimeout,
    keepaliveInterval,
  };
  if (hostVerifier) auth.hostVerifier = hostVerifier;

  // 认证方式:密钥优先,其次密码;两者可同时提供
  if (cfg.privateKeyPath) {
    try {
      auth.privateKey = fs.readFileSync(cfg.privateKeyPath);
    } catch (err) {
      throw new Error(`读取私钥失败: ${err.message}`);
    }
    if (cfg.passphrase) auth.passphrase = cfg.passphrase;
  }
  if (cfg.password) {
    auth.password = cfg.password;
    // 支持需要 keyboard-interactive 的服务器(用密码应答)
    auth.tryKeyboard = true;
    conn.on('keyboard-interactive', (_name, _instr, _lang, _prompts, finish) => finish([cfg.password]));
  }
  return auth;
}

module.exports = { fingerprintOf, hostKeyId, buildConnectConfig };
