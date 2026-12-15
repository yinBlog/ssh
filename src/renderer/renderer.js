'use strict';

/* global Terminal, FitAddon */

// xterm.js 通过全局变量暴露(见 index.html 的 <script> 顺序)
const { Terminal } = window;
const FitAddonCtor = window.FitAddon.FitAddon;

const api = window.sshBridge;
const $ = (id) => document.getElementById(id);

// 标签页:tabId -> tab。tab 里保存 term/界面引用、主机配置,以及当前底层会话 id。
// 重连时 sessionId 会变,但 tabId / 终端 / 界面保持不变。
const tabs = new Map();          // tabId -> tab(Map 保持插入顺序 = 标签顺序)
const sessionToTab = new Map();  // sessionId -> tab(用于把主进程事件路由到对应标签)
let tabSeq = 0;
let activeTab = null;            // 当前激活的 tabId

let hosts = [];                  // 已保存主机(最近一次加载)
let selectedHostId = null;       // 侧栏中选中的主机
let fontSize = 14;

// ---------------------------------------------------------------------------
// 弹窗栈:Esc 只关闭最上层弹窗,且走各自的「取消」逻辑
// ---------------------------------------------------------------------------
const overlayStack = []; // [{ el, onCancel }]

function openOverlay(el, onCancel) {
  closeCtxMenu();
  el.classList.remove('hidden');
  const i = overlayStack.findIndex((o) => o.el === el);
  if (i >= 0) overlayStack.splice(i, 1);
  overlayStack.push({ el, onCancel });
}
function closeOverlay(el) {
  el.classList.add('hidden');
  const i = overlayStack.findIndex((o) => o.el === el);
  if (i >= 0) overlayStack.splice(i, 1);
  if (!overlayStack.length) focusActiveTerm();
}
function cancelTopOverlay() {
  const top = overlayStack[overlayStack.length - 1];
  if (!top) return false;
  if (top.onCancel) top.onCancel();
  else closeOverlay(top.el);
  return true;
}
// 点击遮罩空白处关闭(只对带 data-backdrop-close 的弹窗,避免误触丢失表单内容)
document.querySelectorAll('.overlay[data-backdrop-close]').forEach((el) => {
  el.addEventListener('mousedown', (e) => {
    if (e.target === el) cancelTopOverlay();
  });
});

function focusActiveTerm() {
  const t = activeTab ? tabs.get(activeTab) : null;
  if (t) t.term.focus();
}

// ---------------------------------------------------------------------------
// 轻提示
// ---------------------------------------------------------------------------
let toastTimer = 0;
function toast(msg, err = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('err', !!err);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

// ---------------------------------------------------------------------------
// 通用确认框(替代系统 confirm/alert,与无边框窗口风格一致)
// ---------------------------------------------------------------------------
const cfModal = $('confirm-modal');
const cfQueue = [];
let cfBusy = false;

function confirmDialog(opts) {
  return new Promise((resolve) => {
    cfQueue.push({ ...opts, resolve });
    pumpConfirm();
  });
}
function pumpConfirm() {
  if (cfBusy || !cfQueue.length) return;
  cfBusy = true;
  const { title, message, okText = '确定', cancelText = '取消', danger = false, resolve } = cfQueue.shift();
  $('cf-title').textContent = title;
  $('cf-body').textContent = message || '';
  const ok = $('cf-ok');
  const cancel = $('cf-cancel');
  ok.textContent = okText;
  ok.classList.toggle('danger', !!danger);
  cancel.textContent = cancelText;
  cancel.classList.toggle('hidden', cancelText === null);

  const done = (val) => {
    ok.removeEventListener('click', onOk);
    cancel.removeEventListener('click', onCancel);
    closeOverlay(cfModal);
    cfBusy = false;
    resolve(val);
    pumpConfirm();
  };
  const onOk = () => done(true);
  const onCancel = () => done(false);
  ok.addEventListener('click', onOk);
  cancel.addEventListener('click', onCancel);
  openOverlay(cfModal, onCancel);
  // 危险操作默认聚焦「取消」,防止回车误确认
  setTimeout(() => (danger ? cancel : ok).focus(), 0);
}

// ---------------------------------------------------------------------------
// 右键菜单
// ---------------------------------------------------------------------------
const ctxMenu = $('ctx-menu');
function openCtxMenu(x, y, items) {
  ctxMenu.innerHTML = '';
  for (const it of items) {
    const li = document.createElement('li');
    if (it === '-') { li.className = 'sep'; ctxMenu.appendChild(li); continue; }
    li.textContent = it.label;
    if (it.danger) li.classList.add('danger');
    if (it.hint) {
      const k = document.createElement('kbd');
      k.textContent = it.hint;
      li.appendChild(k);
    }
    li.addEventListener('click', () => { closeCtxMenu(); it.run(); });
    ctxMenu.appendChild(li);
  }
  ctxMenu.classList.remove('hidden');
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = `${Math.min(x, window.innerWidth - r.width - 6)}px`;
  ctxMenu.style.top = `${Math.min(y, window.innerHeight - r.height - 6)}px`;
}
function closeCtxMenu() { ctxMenu.classList.add('hidden'); }
document.addEventListener('mousedown', (e) => { if (!ctxMenu.contains(e.target)) closeCtxMenu(); });
window.addEventListener('blur', closeCtxMenu);

// ---------------------------------------------------------------------------
// 侧边栏:主机列表
// ---------------------------------------------------------------------------
const hostListEl = $('host-list');
const searchEl = $('host-search');

const hostLabel = (h) => h.name || h.host;

// AI 权限(MCP)等级:与 src/mcp-policy.js 的 LEVELS 保持一致
const MCP_LEVELS = {
  off: { label: '关闭', short: '', warn: '' },
  read: { label: '只读', short: 'AI 只读', warn: 'AI 可以浏览目录、读取这台主机上的文件(包括配置文件中的敏感信息)。' },
  write: { label: '读写', short: 'AI 读写', warn: 'AI 可以读取,并写入 / 覆盖这台主机上的文件。' },
  exec: { label: '执行命令', short: '⚠ AI 执行', warn: '⚠ AI 可以在这台主机上执行命令。rm -rf、格式化、关机等高危命令会被拦截,但拦截规则无法覆盖所有破坏性操作。' },
  full: { label: '完全控制', short: '⚠ AI 完全', warn: '⚠ 危险:AI 可以在这台主机上执行任意命令,包括删除数据、关机等高危操作,不做拦截。只建议用于可随时重建的测试机。' },
};
const mcpLevelOf = (h) => (MCP_LEVELS[h && h.mcpLevel] ? h.mcpLevel : 'off');
const hostAddr = (h) => `${h.username}@${h.host}${Number(h.port) && Number(h.port) !== 22 ? `:${h.port}` : ''}`;

// 某主机当前打开的标签状态:用于侧栏显示在线指示
function hostSessionState(hostId) {
  let open = 0;
  let connected = 0;
  for (const t of tabs.values()) {
    if (t.host.id !== hostId) continue;
    open++;
    if (t.state === 'connected') connected++;
  }
  return { open, connected };
}

async function refreshHosts() {
  hosts = await api.listHosts();
  renderHosts();
  renderWelcome();
}

function renderHosts() {
  const q = searchEl.value.trim().toLowerCase();
  const list = q
    ? hosts.filter((h) => [h.name, h.host, h.username].some((v) => String(v || '').toLowerCase().includes(q)))
    : hosts;

  $('host-count').textContent = hosts.length ? String(hosts.length) : '';
  hostListEl.innerHTML = '';

  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'host-empty';
    li.textContent = hosts.length ? '没有匹配的主机' : '还没有主机,点击右上角 ＋ 添加';
    hostListEl.appendChild(li);
    return;
  }

  for (const h of list) {
    const li = document.createElement('li');
    li.className = 'host-item';
    li.tabIndex = 0;
    li.dataset.id = h.id;
    const st = hostSessionState(h.id);
    if (st.connected) li.classList.add('online');
    if (h.id === selectedHostId) li.classList.add('selected');
    li.innerHTML = `
      <span class="h-dot"></span>
      <span class="h-text"><span class="name"></span><span class="addr"></span></span>
      <span class="h-ai"></span>
      <span class="h-badge"></span>
      <span class="actions">
        <button data-act="connect" title="连接">▶</button>
        <button data-act="edit" title="编辑">✎</button>
      </span>`;
    li.querySelector('.name').textContent = hostLabel(h);
    li.querySelector('.addr').textContent = hostAddr(h);
    li.title = `${hostAddr(h)}\n双击连接 · 右键更多操作`;
    const lvl = mcpLevelOf(h);
    const ai = li.querySelector('.h-ai');
    if (lvl === 'off') ai.remove();
    else {
      ai.textContent = MCP_LEVELS[lvl].short;
      ai.classList.add(`lvl-${lvl}`);
      ai.title = `AI 权限:${MCP_LEVELS[lvl].label}\n${MCP_LEVELS[lvl].warn}`;
    }
    const badge = li.querySelector('.h-badge');
    if (st.open > 1) badge.textContent = String(st.open);

    li.addEventListener('click', (e) => {
      const act = e.target.dataset.act;
      if (act === 'connect') { e.stopPropagation(); connectHost(h); return; }
      if (act === 'edit') { e.stopPropagation(); openHostModal(h); return; }
      selectHost(h.id);
    });
    li.addEventListener('dblclick', (e) => {
      if (e.target.dataset.act) return;
      connectHost(h);
    });
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') connectHost(h);
      else if (e.key === 'Delete') deleteHost(h);
      else if (e.key === 'F2') openHostModal(h);
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const sib = e.key === 'ArrowDown' ? li.nextElementSibling : li.previousElementSibling;
        if (sib && sib.dataset.id) { selectHost(sib.dataset.id); sib.focus(); }
      }
    });
    li.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      selectHost(h.id);
      openCtxMenu(e.clientX, e.clientY, [
        { label: '连接', hint: 'Enter', run: () => connectHost(h) },
        '-',
        { label: '编辑', hint: 'F2', run: () => openHostModal(h) },
        { label: '复制为新主机', run: () => openHostModal({ ...h, id: undefined, name: `${hostLabel(h)} 副本` }) },
        { label: '复制地址', run: () => { api.clipboardWrite(hostAddr(h)); toast('已复制地址'); } },
        '-',
        { label: '删除', hint: 'Del', danger: true, run: () => deleteHost(h) },
      ]);
    });
    hostListEl.appendChild(li);
  }
}

function selectHost(id) {
  selectedHostId = id;
  hostListEl.querySelectorAll('.host-item').forEach((el) => el.classList.toggle('selected', el.dataset.id === id));
}

async function deleteHost(h) {
  const ok = await confirmDialog({
    title: '删除主机',
    message: `确定删除「${hostLabel(h)}」(${hostAddr(h)})?\n已打开的终端不受影响。`,
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  await api.deleteHost(h.id);
  if (selectedHostId === h.id) selectedHostId = null;
  refreshHosts();
}

searchEl.addEventListener('input', renderHosts);
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { searchEl.value = ''; renderHosts(); e.stopPropagation(); }
  else if (e.key === 'Enter') {
    const first = hostListEl.querySelector('.host-item');
    if (first) connectHost(hosts.find((h) => h.id === first.dataset.id));
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    const first = hostListEl.querySelector('.host-item');
    if (first) { selectHost(first.dataset.id); first.focus(); }
  }
});

// ---- 侧栏折叠 / 拖动宽度(记忆在 localStorage) ----
const sidebar = $('sidebar');
const resizer = $('sidebar-resizer');

function setSidebarWidth(w) {
  w = Math.max(190, Math.min(420, w));
  sidebar.style.width = `${w}px`;
  localStorage.setItem('sidebarWidth', String(w));
}
function toggleSidebar(force) {
  const hide = force !== undefined ? !force : !document.body.classList.contains('sidebar-hidden');
  document.body.classList.toggle('sidebar-hidden', hide);
  localStorage.setItem('sidebarHidden', hide ? '1' : '');
  refitActive();
}
setSidebarWidth(Number(localStorage.getItem('sidebarWidth')) || 250);
if (localStorage.getItem('sidebarHidden')) document.body.classList.add('sidebar-hidden');

resizer.addEventListener('mousedown', (e) => {
  e.preventDefault();
  const startX = e.clientX;
  const startW = sidebar.getBoundingClientRect().width;
  document.body.classList.add('resizing');
  const move = (ev) => { setSidebarWidth(startW + ev.clientX - startX); refitActive(); };
  const up = () => {
    document.body.classList.remove('resizing');
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
});
resizer.addEventListener('dblclick', () => setSidebarWidth(250));
$('tb-sidebar').addEventListener('click', () => toggleSidebar());

// ---------------------------------------------------------------------------
// 欢迎页:无标签时显示;有主机时给出快速连接入口
// ---------------------------------------------------------------------------
function renderWelcome() {
  const box = $('quick-hosts');
  box.innerHTML = '';
  if (!hosts.length) {
    $('welcome-text').textContent = '还没有保存的主机,先添加一台吧。';
    $('welcome-new').classList.remove('hidden');
    return;
  }
  $('welcome-text').textContent = '选择一台主机开始连接,或在左侧双击主机。';
  $('welcome-new').classList.add('hidden');
  for (const h of hosts.slice(0, 6)) {
    const b = document.createElement('button');
    b.className = 'quick-host';
    b.innerHTML = '<span class="qh-name"></span><span class="qh-addr"></span>';
    b.querySelector('.qh-name').textContent = hostLabel(h);
    b.querySelector('.qh-addr').textContent = hostAddr(h);
    b.addEventListener('click', () => connectHost(h));
    box.appendChild(b);
  }
  const add = document.createElement('button');
  add.className = 'quick-host add';
  add.textContent = '＋ 新增主机';
  add.addEventListener('click', () => openHostModal(null));
  box.appendChild(add);
}
$('welcome-new').addEventListener('click', () => openHostModal(null));

function updateEmptyState() {
  const empty = tabs.size === 0;
  $('welcome').classList.toggle('hidden', !empty);
  $('topbar').classList.toggle('hidden', empty);
  $('terminals').classList.toggle('hidden', empty);
}

// ---------------------------------------------------------------------------
// 主机编辑弹窗
// ---------------------------------------------------------------------------
const modal = $('modal');
const form = $('host-form');

function setAuthMode(mode) {
  document.querySelectorAll('.auth-tab').forEach((t) =>
    t.classList.toggle('active', t.dataset.auth === mode)
  );
  document.querySelectorAll('.auth-pane').forEach((p) =>
    p.classList.toggle('hidden', p.dataset.pane !== mode)
  );
}
document.querySelectorAll('.auth-tab').forEach((t) =>
  t.addEventListener('click', () => setAuthMode(t.dataset.auth))
);
document.querySelectorAll('.pw-eye').forEach((b) =>
  b.addEventListener('click', () => {
    const input = $(b.dataset.for);
    input.type = input.type === 'password' ? 'text' : 'password';
    b.classList.toggle('on', input.type === 'text');
  })
);

function formError(msg, field) {
  $('form-error').textContent = msg || '';
  form.querySelectorAll('.invalid').forEach((el) => el.classList.remove('invalid'));
  if (field) { $(field).classList.add('invalid'); $(field).focus(); }
}

function openHostModal(host) {
  $('modal-title').textContent = host && host.id ? '编辑主机' : '新增主机';
  $('f-id').value = host?.id || '';
  $('f-name').value = host?.name || '';
  $('f-host').value = host?.host || '';
  $('f-port').value = host?.port || 22;
  $('f-username').value = host?.username || '';
  $('f-password').value = host?.password || '';
  $('f-keypath').value = host?.privateKeyPath || '';
  $('f-passphrase').value = host?.passphrase || '';
  $('f-mcp').value = mcpLevelOf(host);
  renderMcpWarn();
  ['f-password', 'f-passphrase'].forEach((id) => { $(id).type = 'password'; });
  document.querySelectorAll('.pw-eye').forEach((b) => b.classList.remove('on'));
  setAuthMode(host?.privateKeyPath ? 'key' : 'password');
  formError('');
  // 回车的默认动作:新建时「保存并连接」,编辑时只「保存」
  const editing = !!(host && host.id);
  $('btn-save').type = editing ? 'submit' : 'button';
  $('btn-save').classList.toggle('primary', editing);
  $('btn-save-connect').type = editing ? 'button' : 'submit';
  $('btn-save-connect').classList.toggle('primary', !editing);
  openOverlay(modal, closeHostModal);
  setTimeout(() => $('f-host').focus(), 0);
}
function renderMcpWarn() {
  const lvl = $('f-mcp').value;
  const el = $('mcp-warn');
  el.className = `mcp-warn lvl-${lvl}`;
  el.textContent = MCP_LEVELS[lvl].warn;
  el.classList.toggle('hidden', lvl === 'off');
  $('f-mcp').className = `lvl-${lvl}`;
}
$('f-mcp').addEventListener('change', renderMcpWarn);

function closeHostModal() { closeOverlay(modal); }

$('btn-new').addEventListener('click', () => openHostModal(null));
$('btn-cancel').addEventListener('click', closeHostModal);

function readHostForm() {
  const keyMode = document.querySelector('.auth-tab.active').dataset.auth === 'key';
  const host = {
    id: $('f-id').value || undefined,
    name: $('f-name').value.trim(),
    host: $('f-host').value.trim(),
    port: Number($('f-port').value) || 22,
    username: $('f-username').value.trim(),
    // 两种凭据都保留(主进程优先用密钥,失败再用密码),避免编辑时误删
    password: $('f-password').value,
    privateKeyPath: $('f-keypath').value.trim(),
    passphrase: $('f-passphrase').value,
    mcpLevel: $('f-mcp').value,
  };
  if (!host.host) { formError('请填写主机地址', 'f-host'); return null; }
  if (/\s/.test(host.host)) { formError('主机地址不能包含空格', 'f-host'); return null; }
  if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) { formError('端口需在 1–65535 之间', 'f-port'); return null; }
  if (!host.username) { formError('请填写用户名', 'f-username'); return null; }
  if (keyMode && !host.privateKeyPath) { formError('请填写私钥文件路径', 'f-keypath'); return null; }
  formError('');
  return host;
}

async function saveHostForm(andConnect) {
  const host = readHostForm();
  if (!host) return;
  // 把 AI 权限提升到「执行命令」或「完全控制」时再确认一次
  const prev = host.id ? mcpLevelOf(hosts.find((h) => h.id === host.id)) : 'off';
  const risky = ['exec', 'full'];
  if (risky.includes(host.mcpLevel) && risky.indexOf(host.mcpLevel) > risky.indexOf(prev)) {
    const ok = await confirmDialog({
      title: `允许 AI ${MCP_LEVELS[host.mcpLevel].label}?`,
      message: `${MCP_LEVELS[host.mcpLevel].warn}\n\n主机:${host.username}@${host.host}:${host.port}\n所有 AI 调用都会记录在数据目录的 mcp-audit.log 中。`,
      okText: `允许${MCP_LEVELS[host.mcpLevel].label}`,
      danger: true,
    });
    if (!ok) return;
  }
  const saved = await api.saveHost(host);
  closeHostModal();
  await refreshHosts();
  // 新建时主进程会分配 id:取列表里地址/用户一致的最后一项
  const target = host.id
    ? saved.find((h) => h.id === host.id)
    : [...saved].reverse().find((h) => h.host === host.host && h.username === host.username);
  if (target) selectHost(target.id);
  toast(host.id ? '已保存修改' : '已添加主机');
  if (andConnect && target) connectHost(target);
}

$('btn-save').addEventListener('click', (e) => { e.preventDefault(); saveHostForm(false); });
$('btn-save-connect').addEventListener('click', (e) => { e.preventDefault(); saveHostForm(true); });
form.addEventListener('submit', (e) => {
  e.preventDefault();
  saveHostForm($('btn-save-connect').type === 'submit');
});

// ---------------------------------------------------------------------------
// 通用输入弹窗:用于连接密码、新建文件夹、重命名等
// ---------------------------------------------------------------------------
const askModal = $('ask-modal');

function promptModal({ title, label = '', value = '', password = false }) {
  return new Promise((resolve) => {
    $('ask-title').textContent = title;
    const labelEl = $('ask-label');
    const input = $('ask-input');
    labelEl.childNodes[0].nodeValue = label;       // 改 label 文本(input 仍在其中)
    input.type = password ? 'password' : 'text';
    input.value = value;

    const askForm = $('ask-form');
    const cancelBtn = $('ask-cancel');
    const done = (val) => {
      closeOverlay(askModal);
      askForm.removeEventListener('submit', onSubmit);
      cancelBtn.removeEventListener('click', onCancel);
      resolve(val);
    };
    const onSubmit = (e) => { e.preventDefault(); done(input.value); };
    const onCancel = () => done(null);
    askForm.addEventListener('submit', onSubmit);
    cancelBtn.addEventListener('click', onCancel);

    openOverlay(askModal, onCancel);
    setTimeout(() => {
      input.focus();
      // 重命名时只选中主文件名,不选扩展名
      const dot = value.lastIndexOf('.');
      if (value && dot > 0) input.setSelectionRange(0, dot); else input.select();
    }, 0);
  });
}

// ---------------------------------------------------------------------------
// 终端复制 / 粘贴 / 字号
// ---------------------------------------------------------------------------
function termCopy(term) {
  const sel = term.getSelection();
  if (sel) { api.clipboardWrite(sel); toast('已复制'); }
}
function termPaste(tab) {
  if (!tab.sessionId || tab.state !== 'connected') return;
  const text = api.clipboardRead();
  if (text) tab.term.paste(text); // 走 xterm 的 paste:支持 bracketed paste,换行符规范化
}
function setFontSize(n) {
  fontSize = Math.max(9, Math.min(28, n));
  for (const t of tabs.values()) t.term.options.fontSize = fontSize;
  refitActive();
  api.setSettings({ fontSize });
  toast(`字号 ${fontSize}`);
}

// ---------------------------------------------------------------------------
// 建立连接 + 创建终端标签
// ---------------------------------------------------------------------------
function uniqueTabLabel(base) {
  const used = new Set([...tabs.values()].map((t) => t.label));
  if (!used.has(base)) return base;
  let i = 2;
  while (used.has(`${base} (${i})`)) i++;
  return `${base} (${i})`;
}

async function connectHost(host) {
  if (!host) return;
  const cfg = { ...host };

  // 既无密码也无密钥 -> 弹窗询问密码
  if (!cfg.password && !cfg.privateKeyPath) {
    const pw = await promptModal({ title: `连接 ${cfg.username}@${cfg.host}`, label: '密码', password: true });
    if (pw === null) return;
    cfg.password = pw;
  }

  const id = `t_${++tabSeq}`;
  const term = new Terminal({
    fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, "Microsoft YaHei Mono", monospace',
    fontSize,
    cursorBlink: true,
    letterSpacing: 0.3,
    scrollback: 5000,
    theme: {
      background: '#151a28',
      foreground: '#e7eaf3',
      cursor: '#6c8cff',
      cursorAccent: '#151a28',
      selectionBackground: 'rgba(108,140,255,.32)',
      black: '#1b2132', brightBlack: '#5c627a',
      blue: '#6c8cff', brightBlue: '#8aa3ff',
      cyan: '#57c9e4', brightCyan: '#7fd8ee',
      green: '#46d6a0', brightGreen: '#6ee2b6',
      red: '#ff6b8b', brightRed: '#ff8da5',
      yellow: '#f5c451', brightYellow: '#f7d07a',
      magenta: '#b292ff', brightMagenta: '#c5acff',
      white: '#e7eaf3', brightWhite: '#ffffff',
    },
  });
  const fit = new FitAddonCtor();
  term.loadAddon(fit);

  const paneEl = document.createElement('div');
  paneEl.className = 'term-pane';
  const termEl = document.createElement('div');
  termEl.className = 'term-host';
  paneEl.appendChild(termEl);
  // 断线提示条(放在底部,不遮挡终端内容,方便回看报错输出)
  const banner = document.createElement('div');
  banner.className = 'reconnect-bar hidden';
  paneEl.appendChild(banner);
  $('terminals').appendChild(paneEl);

  const label = uniqueTabLabel(hostLabel(host));
  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.title = `${hostAddr(host)}\n中键关闭 · 右键更多操作`;
  tabEl.innerHTML = '<span class="dot"></span><span class="label"></span><button class="close" title="关闭 (Ctrl+Shift+W)">✕</button>';
  tabEl.querySelector('.label').textContent = label;
  $('tabbar').appendChild(tabEl);

  // tab 保存稳定引用;cfg 为已解析(含弹窗输入的密码)的配置,供重连复用
  const tab = {
    id, host, cfg, label, term, fit, paneEl, tabEl, banner, sessionId: null,
    state: 'connecting', stats: null, rtt: null, connectedAt: null, disconnectedAt: null,
  };
  tabs.set(id, tab);
  updateEmptyState();

  term.open(termEl);

  tabEl.addEventListener('mousedown', (e) => {
    if (e.button === 1) { e.preventDefault(); closeTab(id); } // 中键关闭
  });
  tabEl.addEventListener('click', (e) => {
    if (e.target.classList.contains('close')) return;
    activateTab(id);
  });
  tabEl.querySelector('.close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(id);
  });
  tabEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    activateTab(id);
    openCtxMenu(e.clientX, e.clientY, [
      { label: '复制此会话', run: () => connectHost(tab.cfg) },
      { label: '重新连接', run: () => reconnect(tab) },
      '-',
      { label: '关闭', hint: 'Ctrl+Shift+W', run: () => closeTab(id) },
      { label: '关闭其他标签', run: () => [...tabs.keys()].filter((k) => k !== id).forEach(closeTab) },
    ]);
  });

  // 键盘输入 / 尺寸变化 -> 发往「当前」底层会话(重连后 sessionId 会更新)
  term.onData((data) => {
    if (tab.state === 'connected' && tab.sessionId) { api.sendData(tab.sessionId, data); return; }
    // 已断开时按回车直接重连
    if ((tab.state === 'error' || tab.state === 'closed') && data === '\r') reconnect(tab);
  });
  term.onResize(({ cols, rows }) => { if (tab.sessionId) api.resize(tab.sessionId, cols, rows); });

  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    if (isAppShortcut(e)) return false; // 交给全局快捷键处理
    if (!e.ctrlKey || e.altKey) return true;
    if (e.shiftKey && e.code === 'KeyC') { e.preventDefault(); termCopy(term); return false; }
    if (e.shiftKey && e.code === 'KeyV') { e.preventDefault(); termPaste(tab); return false; }
    if (!e.shiftKey && e.code === 'KeyC') {
      const sel = term.getSelection();
      if (sel && sel.length) { e.preventDefault(); termCopy(term); term.clearSelection(); return false; }
      return true; // 无选区 -> 正常发送 ^C 中断
    }
    if (!e.shiftKey && e.code === 'KeyV') { e.preventDefault(); termPaste(tab); return false; }
    return true;
  });

  // 右键:有选区则复制,否则粘贴(与 PuTTY / Windows Terminal 习惯一致)
  paneEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const sel = term.getSelection();
    if (sel && sel.length) { termCopy(term); term.clearSelection(); }
    else termPaste(tab);
  });
  // Ctrl + 滚轮调字号
  paneEl.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setFontSize(fontSize + (e.deltaY < 0 ? 1 : -1));
  }, { passive: false });

  activateTab(id);
  await openSession(tab);
}

// 为某个已存在的标签建立(或重建)底层 SSH 会话
async function openSession(tab) {
  if (tab.sessionId) {
    api.disconnect(tab.sessionId); // 确保旧会话(若仍在连接中)被放弃
    sessionToTab.delete(tab.sessionId);
  }
  tab.sessionId = null;
  tab.banner.classList.add('hidden');
  tab.state = 'connecting';
  tab.stats = null;
  tab.rtt = null;
  tab.connectedAt = null;
  renderTabState(tab);
  const { cfg, term } = tab;
  term.writeln(`\x1b[36m正在连接 ${cfg.username}@${cfg.host}:${cfg.port || 22} ...\x1b[0m`);

  try {
    const { sessionId } = await api.connect({ ...cfg, cols: term.cols, rows: term.rows });
    if (!tabs.has(tab.id)) { api.disconnect(sessionId); return; } // 连接期间标签已被关闭
    tab.sessionId = sessionId;
    sessionToTab.set(sessionId, tab);
    api.resize(sessionId, term.cols, term.rows); // 等待期间终端尺寸可能已变化
  } catch (e) {
    setTabEnded(tab, 'error', cleanErr(e));
  }
}

function reconnect(tab) {
  if (tab.state === 'connecting') return;
  try { tab.term.reset(); } catch { /* ignore */ }
  openSession(tab);
}

// 进入断开状态:显示底部提示条
function setTabEnded(tab, state, message) {
  tab.state = state;
  tab.disconnectedAt = Date.now();
  if (state === 'error') tab.term.writeln(`\r\n\x1b[31m✗ ${message}\x1b[0m`);
  else tab.term.writeln(`\r\n\x1b[33m— ${message || '连接已关闭'} —\x1b[0m`);

  tab.banner.innerHTML = '';
  const msg = document.createElement('span');
  msg.className = 'rc-msg';
  msg.textContent = state === 'error' ? `连接出错:${message}` : (message || '连接已关闭');
  const hint = document.createElement('span');
  hint.className = 'rc-hint';
  hint.textContent = '按 Enter 重新连接';
  const btn = document.createElement('button');
  btn.className = 'rc-btn';
  btn.textContent = '↻ 重新连接';
  btn.addEventListener('click', () => reconnect(tab));
  const close = document.createElement('button');
  close.className = 'rc-close';
  close.textContent = '关闭标签';
  close.addEventListener('click', () => closeTab(tab.id));
  tab.banner.append(msg, hint, btn, close);
  tab.banner.classList.toggle('error', state === 'error');
  tab.banner.classList.remove('hidden');
  renderTabState(tab);
}

function renderTabState(tab) {
  tab.tabEl.classList.remove('connected', 'error', 'connecting');
  if (tab.state === 'connected') tab.tabEl.classList.add('connected');
  else if (tab.state === 'connecting') tab.tabEl.classList.add('connecting');
  else tab.tabEl.classList.add('error');
  if (activeTab === tab.id) { renderStatusBar(); renderTools(); }
  renderHosts();
}

function activateTab(id) {
  activeTab = id;
  for (const [tid, t] of tabs) {
    const on = tid === id;
    t.tabEl.classList.toggle('active', on);
    t.paneEl.classList.toggle('active', on);
    if (on) {
      t.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      try { t.fit.fit(); } catch { /* 尚未完成布局 */ }
      refitActive();
      t.term.focus();
    }
  }
  renderStatusBar();
  renderTools();
}

function cycleTab(dir) {
  const ids = [...tabs.keys()];
  if (ids.length < 2) return;
  const i = ids.indexOf(activeTab);
  activateTab(ids[(i + dir + ids.length) % ids.length]);
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  const ids = [...tabs.keys()];
  const idx = ids.indexOf(id);
  if (t.sessionId) {
    api.disconnect(t.sessionId);
    sessionToTab.delete(t.sessionId);
  }
  t.term.dispose();
  t.paneEl.remove();
  t.tabEl.remove();
  tabs.delete(id);

  if (activeTab === id) {
    // 关闭后激活相邻标签(优先右侧),而不是跳回第一个
    const next = ids[idx + 1] || ids[idx - 1];
    if (next && tabs.has(next)) activateTab(next);
    else {
      activeTab = null;
      renderStatusBar();
      renderTools();
    }
  }
  updateEmptyState();
  renderHosts();
}

// ---------------------------------------------------------------------------
// 主进程事件
// ---------------------------------------------------------------------------
api.onOutput(({ sessionId, data }) => {
  const t = sessionToTab.get(sessionId);
  if (t) t.term.write(data);
});

api.onStatus(({ sessionId, status, message }) => {
  const t = sessionToTab.get(sessionId);
  if (!t) return;
  // 会话一旦结束就不再接受后续状态:ssh2 在 error 后常再发 end/close,
  // 否则真正的错误原因会被「连接结束」覆盖,且终端里重复打印
  if (t.state === 'error' || t.state === 'closed') return;
  if (status === 'connected') {
    t.state = 'connected';
    t.connectedAt = Date.now();
    t.disconnectedAt = null;
    renderTabState(t);
  } else if (status === 'error' || status === 'closed') {
    setTabEnded(t, status, message);
  }
});

// ---------------------------------------------------------------------------
// 标签栏右侧的会话工具:仅在当前标签已连接时可用
// ---------------------------------------------------------------------------
function activeConnectedTab() {
  const t = activeTab ? tabs.get(activeTab) : null;
  return t && t.state === 'connected' && t.sessionId ? t : null;
}
function renderTools() {
  const on = !!activeConnectedTab();
  ['open-fm', 'open-tunnel'].forEach((bid) => {
    const b = $(bid);
    b.disabled = !on;
  });
}

// ---------------------------------------------------------------------------
// 底部状态栏:服务器指标 + 连接时长
// ---------------------------------------------------------------------------
const sb = {
  bar: $('statusbar'),
  host: $('st-host'),
  rtt: $('st-rtt'),
  load: $('st-load'),
  mem: $('st-mem'),
  disk: $('st-disk'),
  up: $('st-up'),
  dur: $('st-dur'),
  stateText: document.querySelector('#statusbar .st-state-text'),
};

function fmtUptime(sec) {
  sec = Number(sec) || 0;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}天${h}时`;
  if (h) return `${h}时${m}分`;
  return `${m}分`;
}

function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

function parseStats(raw) {
  if (!raw || raw[0] !== 'S') return null;
  const [, load, cores, mem, disk, up] = raw.split('|');
  return { load, cores, mem, disk, up };
}

// ---- 阈值告警 ----
function setLevel(el, lvl) {
  el.classList.remove('warn', 'crit');
  if (lvl) el.classList.add(lvl);
}
// 数值落在 [warnAt, critAt) 为 warn,>= critAt 为 crit
function level(v, warnAt, critAt) {
  if (!isFinite(v)) return null;
  if (v >= critAt) return 'crit';
  if (v >= warnAt) return 'warn';
  return null;
}
function parsePct(s) { return parseFloat(String(s).replace('%', '')); }
function memLevel(mem) {
  // mem 形如 "used/total"(MB)
  const m = /^(\d+)\/(\d+)$/.exec(String(mem));
  if (!m) return null;
  const total = Number(m[2]);
  if (!total) return null;
  return level((Number(m[1]) / total) * 100, 75, 90);
}
function fmtMem(mem) {
  const m = /^(\d+)\/(\d+)$/.exec(String(mem));
  if (!m) return mem;
  const gb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)}G` : `${n}M`);
  return `${gb(Number(m[1]))} / ${gb(Number(m[2]))}`;
}
function loadLevel(load, cores) {
  const l = parseFloat(load);
  const c = Number(cores) || 1;
  if (!isFinite(l)) return null;
  return level(l / c, 0.7, 1.0); // 每核负载:>=0.7 警告,>=1.0 严重
}

function renderStatusBar() {
  const t = activeTab ? tabs.get(activeTab) : null;
  if (!t) { sb.bar.classList.add('hidden'); return; }
  sb.bar.classList.remove('hidden', 'connected', 'error');
  sb.host.textContent = hostAddr(t.host);

  if (t.state === 'connected') {
    sb.bar.classList.add('connected');
    sb.stateText.textContent = '已连接';
  } else if (t.state === 'error' || t.state === 'closed') {
    sb.bar.classList.add('error');
    sb.stateText.textContent = '已断开';
  } else {
    sb.stateText.textContent = '连接中…';
  }

  const live = t.state === 'connected';
  sb.rtt.textContent = live && t.rtt != null ? `${t.rtt}ms` : '—';
  setLevel(sb.rtt, live && t.rtt != null ? level(t.rtt, 300, 800) : null);

  const s = live ? t.stats : null;
  sb.load.textContent = s && s.load ? `${s.load}${s.cores ? ` / ${s.cores}核` : ''}` : '—';
  sb.mem.textContent = s && s.mem ? fmtMem(s.mem) : '—';
  sb.disk.textContent = s && s.disk ? s.disk : '—';
  sb.up.textContent = s && s.up ? fmtUptime(s.up) : '—';

  setLevel(sb.load, s ? loadLevel(s.load, s.cores) : null);
  setLevel(sb.mem, s ? memLevel(s.mem) : null);
  setLevel(sb.disk, s ? level(parsePct(s.disk), 80, 90) : null);

  if (t.connectedAt) {
    const end = live ? Date.now() : (t.disconnectedAt || Date.now());
    sb.dur.textContent = fmtDur(end - t.connectedAt);
  } else {
    sb.dur.textContent = '00:00';
  }
}

// 主机指纹确认(TOFU)
api.onHostKey(async ({ reqId, hostId, fingerprint, type }) => {
  const changed = type === 'changed';
  const accept = await confirmDialog(changed
    ? {
      title: '⚠ 主机指纹已变化',
      message: `主机 ${hostId} 的指纹与上次记录不一致:\n\n${fingerprint}\n\n这可能是中间人攻击,也可能是服务器重装或更换了密钥。请确认无误后再继续。`,
      okText: '仍然信任并继续',
      cancelText: '中止连接',
      danger: true,
    }
    : {
      title: '首次连接此主机',
      message: `${hostId}\n\n主机指纹(SHA256):\n${fingerprint}\n\n确认信任并记住该主机?`,
      okText: '信任并连接',
      cancelText: '取消',
    });
  api.hostKeyReply(reqId, accept);
});

// 服务器指标推送
api.onStats(({ sessionId, rtt, raw }) => {
  const t = sessionToTab.get(sessionId);
  if (!t) return;
  t.rtt = rtt;
  const parsed = parseStats(raw);
  if (parsed) t.stats = parsed;
  if (activeTab === t.id) renderStatusBar();
});

// 每秒刷新「已连接时长」
setInterval(() => { if (activeTab) renderStatusBar(); }, 1000);

// 重新适配当前激活终端(放到 rAF,等布局稳定再测量,避免分数缩放下少算/切行)
let refitRaf = 0;
function refitActive() {
  if (refitRaf) cancelAnimationFrame(refitRaf);
  refitRaf = requestAnimationFrame(() => {
    refitRaf = 0;
    if (!activeTab) return;
    const t = tabs.get(activeTab);
    if (t) { t.fit.fit(); if (t.sessionId) api.resize(t.sessionId, t.term.cols, t.term.rows); }
  });
}

window.addEventListener('resize', refitActive);
const ro = new ResizeObserver(() => refitActive());
ro.observe($('terminals'));

// ---------------------------------------------------------------------------
// 文件管理(SFTP)
// ---------------------------------------------------------------------------
const fmState = { sessionId: null, path: '' };
const fmModal = $('fm-modal');
const fmBox = fmModal.querySelector('.fm-box');
let fmReqSeq = 0; // 请求令牌:只采用最新一次 list 的结果

function posixDirname(p) {
  if (!p || p === '/') return '/';
  const t = p.replace(/\/+$/, '');
  const i = t.lastIndexOf('/');
  return i <= 0 ? '/' : t.slice(0, i);
}
function posixJoin(dir, name) {
  return (dir.endsWith('/') ? dir : `${dir}/`) + name;
}
function fmtSize(b) {
  if (b == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i === 0 ? n : n.toFixed(1)} ${u[i]}`;
}
function fmtMtime(sec) {
  if (!sec) return '';
  try {
    const d = new Date(sec * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch { return ''; }
}
function fmStatus(msg, err = false) {
  const el = $('fm-status');
  el.textContent = msg;
  el.classList.toggle('err', !!err);
}
function fmBtn(text, fn, cls) {
  const b = document.createElement('button');
  b.textContent = text;
  if (cls) b.classList.add(cls);
  b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
  return b;
}

// 包装一次「会修改远端」的操作:统一显示加载态、禁止并发、自动收尾与报错
async function fmBusy(label, op) {
  if (fmBox.classList.contains('busy')) return;
  fmBox.classList.add('loading', 'busy');
  fmStatus(label);
  try {
    await op();
  } catch (e) {
    fmStatus(`失败:${cleanErr(e)}`, true);
  } finally {
    fmBox.classList.remove('loading', 'busy');
  }
}

async function fmLoad(dir) {
  const token = ++fmReqSeq;
  fmBox.classList.add('loading');
  fmStatus('加载中 …');
  try {
    const res = await api.sftpList(fmState.sessionId, dir);
    if (token !== fmReqSeq) return;
    fmState.path = res.path;
    $('fm-path').value = res.path;
    fmRender(res.entries);
    fmStatus(`${res.entries.length} 项 · 双击文件夹进入,双击文件下载`);
  } catch (e) {
    if (token !== fmReqSeq) return;
    fmStatus(`错误:${cleanErr(e)}`, true);
  } finally {
    if (token === fmReqSeq) fmBox.classList.remove('loading');
  }
}

function fmRender(entries) {
  const ul = $('fm-list');
  ul.innerHTML = '';
  entries.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
  if (!entries.length) {
    const li = document.createElement('li');
    li.className = 'fm-empty';
    li.textContent = '空目录';
    ul.appendChild(li);
  }
  for (const e of entries) {
    const li = document.createElement('li');
    li.className = 'fm-row';
    const icon = e.isDir ? '📁' : (e.isLink ? '🔗' : '📄');
    li.innerHTML =
      `<span class="c-name ${e.isDir ? 'dir' : ''}"><span>${icon}</span><span class="nm"></span></span>` +
      '<span class="c-size"></span><span class="c-time"></span><span class="c-act"></span>';
    li.querySelector('.nm').textContent = e.name;
    li.querySelector('.c-size').textContent = e.isDir ? '' : fmtSize(e.size);
    li.querySelector('.c-time').textContent = fmtMtime(e.mtime);

    const full = posixJoin(fmState.path, e.name);
    const open = () => (e.isDir ? fmLoad(full) : fmDownload(full, e.name));
    li.addEventListener('dblclick', open);
    if (e.isDir) li.querySelector('.c-name').addEventListener('click', () => fmLoad(full));

    const act = li.querySelector('.c-act');
    if (!e.isDir) act.appendChild(fmBtn('下载', () => fmDownload(full, e.name)));
    act.appendChild(fmBtn('重命名', () => fmRename(full, e.name)));
    act.appendChild(fmBtn('删除', () => fmDelete(full, e.name, e.isDir), 'del'));
    li.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      openCtxMenu(ev.clientX, ev.clientY, [
        { label: e.isDir ? '打开' : '下载', run: open },
        { label: '重命名', run: () => fmRename(full, e.name) },
        { label: '复制路径', run: () => { api.clipboardWrite(full); toast('已复制路径'); } },
        '-',
        { label: '删除', danger: true, run: () => fmDelete(full, e.name, e.isDir) },
      ]);
    });
    ul.appendChild(li);
  }
}

function fmDownload(remotePath, name) {
  return fmBusy(`下载 ${name} …`, async () => {
    const r = await api.sftpDownload(fmState.sessionId, remotePath, name);
    fmStatus(r.canceled ? '已取消' : `已保存到 ${r.local}`);
  });
}

function fmUpload() {
  return fmBusy('上传中 …', async () => {
    const r = await api.sftpUpload(fmState.sessionId, fmState.path);
    if (r.canceled) { fmStatus('已取消'); return; }
    await fmLoad(fmState.path);
    fmStatus(`已上传 ${r.count} 个文件`);
  });
}

async function fmMkdir() {
  const name = await promptModal({ title: '新建文件夹', label: '文件夹名称' });
  if (!name) return;
  await fmBusy('创建中 …', async () => {
    await api.sftpMkdir(fmState.sessionId, fmState.path, name);
    await fmLoad(fmState.path);
  });
}

async function fmRename(oldPath, oldName) {
  const name = await promptModal({ title: '重命名', label: '新名称', value: oldName });
  if (!name || name === oldName) return;
  await fmBusy('重命名中 …', async () => {
    await api.sftpRename(fmState.sessionId, oldPath, posixJoin(fmState.path, name));
    await fmLoad(fmState.path);
  });
}

async function fmDelete(target, name, isDir) {
  const ok = await confirmDialog({
    title: isDir ? '删除文件夹' : '删除文件',
    message: `确定删除「${name}」?此操作无法撤销。${isDir ? '\n(仅能删除空文件夹)' : ''}`,
    okText: '删除',
    danger: true,
  });
  if (!ok) return;
  await fmBusy('删除中 …', async () => {
    await api.sftpDelete(fmState.sessionId, target, isDir);
    await fmLoad(fmState.path);
  });
}

// 去掉 Electron IPC 包裹的冗长前缀,只留服务器返回的核心错误
function cleanErr(e) {
  return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
}

function openFM() {
  const t = activeConnectedTab();
  if (!t) return;
  // 同一会话再次打开时停留在上次的目录
  const same = fmState.sessionId === t.sessionId && fmState.path;
  fmState.sessionId = t.sessionId;
  openOverlay(fmModal);
  fmLoad(same ? fmState.path : ''); // 空路径 -> 主进程解析为家目录
}

$('open-fm').addEventListener('click', openFM);
$('fm-close').addEventListener('click', () => closeOverlay(fmModal));
$('fm-up').addEventListener('click', () => fmLoad(posixDirname(fmState.path)));
$('fm-refresh').addEventListener('click', () => fmLoad(fmState.path));
$('fm-path').addEventListener('keydown', (e) => { if (e.key === 'Enter') fmLoad(e.target.value.trim()); });
$('fm-mkdir').addEventListener('click', fmMkdir);
$('fm-upload').addEventListener('click', fmUpload);
fmModal.addEventListener('keydown', (e) => {
  if (e.key === 'Backspace' && e.target.tagName !== 'INPUT') { e.preventDefault(); fmLoad(posixDirname(fmState.path)); }
  else if (e.key === 'F5') { e.preventDefault(); fmLoad(fmState.path); }
});

// ---------------------------------------------------------------------------
// 端口转发 / SSH 隧道
// ---------------------------------------------------------------------------
const tnState = { sessionId: null };
const tnModal = $('tunnel-modal');
const tnType = $('tn-type');

function tnStatus(msg, err = false) {
  const el = $('tn-status');
  el.textContent = msg || '';
  el.classList.toggle('err', !!err);
}

function tnSyncFields() {
  const dynamic = tnType.value === 'dynamic';
  document.querySelectorAll('#tunnel-modal .tn-dst, #tunnel-modal .tn-dport')
    .forEach((el) => el.classList.toggle('hidden', dynamic));
}

async function tnRefresh() {
  const list = await api.tunnelList(tnState.sessionId);
  const ul = $('tn-list');
  ul.innerHTML = '';
  for (const t of list) {
    const li = document.createElement('li');
    li.className = 'tn-row';
    const badge = t.type === 'dynamic' ? 'SOCKS5' : '本地';
    const desc = t.type === 'dynamic'
      ? `127.0.0.1:${t.srcPort}  (浏览器代理)`
      : `127.0.0.1:${t.srcPort}  →  ${t.dstHost}:${t.dstPort}`;
    li.innerHTML = '<span class="tn-badge"></span><span class="tn-desc"></span><button class="tn-copy" title="复制本地地址">复制</button><button class="tn-del">移除</button>';
    li.querySelector('.tn-badge').textContent = badge;
    li.querySelector('.tn-desc').textContent = desc;
    li.querySelector('.tn-copy').addEventListener('click', () => {
      api.clipboardWrite(`127.0.0.1:${t.srcPort}`);
      toast('已复制本地地址');
    });
    li.querySelector('.tn-del').addEventListener('click', async () => {
      await api.tunnelRemove(tnState.sessionId, t.id);
      tnRefresh();
    });
    ul.appendChild(li);
  }
}

async function tnAdd() {
  const type = tnType.value;
  const srcPort = Number($('tn-src').value);
  const dstHost = $('tn-dhost').value.trim() || '127.0.0.1';
  const dstPort = Number($('tn-dport').value);
  const okPort = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;
  if (!okPort(srcPort)) { tnStatus('请填写有效的本地端口(1–65535)', true); $('tn-src').focus(); return; }
  if (type === 'local' && !okPort(dstPort)) { tnStatus('请填写有效的目标端口', true); $('tn-dport').focus(); return; }
  tnStatus('正在创建 …');
  try {
    await api.tunnelAdd({ sessionId: tnState.sessionId, type, srcPort, dstHost, dstPort });
    tnStatus(type === 'dynamic'
      ? `已启动 SOCKS5 代理:127.0.0.1:${srcPort}`
      : `已建立转发:127.0.0.1:${srcPort} → ${dstHost}:${dstPort}`);
    $('tn-src').value = '';
    $('tn-dhost').value = '';
    $('tn-dport').value = '';
    $('tn-src').focus();
    tnRefresh();
  } catch (e) {
    tnStatus(`创建失败:${cleanErr(e)}(端口可能被占用)`, true);
  }
}

function openTunnel() {
  const t = activeConnectedTab();
  if (!t) return;
  tnState.sessionId = t.sessionId;
  $('tn-host').textContent = t.label;
  tnStatus('');
  tnSyncFields();
  openOverlay(tnModal);
  tnRefresh();
  setTimeout(() => $('tn-src').focus(), 0);
}

$('open-tunnel').addEventListener('click', openTunnel);
$('tn-close').addEventListener('click', () => closeOverlay(tnModal));
$('tn-form').addEventListener('submit', (e) => { e.preventDefault(); tnAdd(); });
tnType.addEventListener('change', tnSyncFields);

// ---------------------------------------------------------------------------
// 全局快捷键
// ---------------------------------------------------------------------------
// 返回 true 表示这是应用级快捷键(终端不应处理)
function isAppShortcut(e) {
  if (!e.ctrlKey || e.altKey) return false;
  if (e.code === 'Tab' || e.code === 'PageUp' || e.code === 'PageDown') return true;
  if (e.shiftKey && ['KeyW', 'KeyN', 'KeyB'].includes(e.code)) return true;
  if (!e.shiftKey && ['Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract'].includes(e.code)) return true;
  return false;
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!ctxMenu.classList.contains('hidden')) { closeCtxMenu(); return; }
    if (cancelTopOverlay()) e.preventDefault();
    return;
  }
  if (overlayStack.length) return; // 弹窗打开时不响应其它全局快捷键
  if (!isAppShortcut(e)) return;
  e.preventDefault();
  if (e.code === 'Tab') cycleTab(e.shiftKey ? -1 : 1);
  else if (e.code === 'PageDown') cycleTab(1);
  else if (e.code === 'PageUp') cycleTab(-1);
  else if (e.code === 'KeyW') { if (activeTab) closeTab(activeTab); }
  else if (e.code === 'KeyN') openHostModal(null);
  else if (e.code === 'KeyB') toggleSidebar();
  else if (e.code === 'Equal' || e.code === 'NumpadAdd') setFontSize(fontSize + 1);
  else if (e.code === 'Minus' || e.code === 'NumpadSubtract') setFontSize(fontSize - 1);
  else if (e.code === 'Digit0') setFontSize(14);
}, true);

// 采集间隔下拉:读取已保存值,变更时持久化并实时生效
const intervalSel = $('st-interval');
intervalSel.addEventListener('change', () => {
  api.setSettings({ statsInterval: Number(intervalSel.value) });
  focusActiveTerm();
});

// 自绘标题栏窗口控制
$('tb-min').addEventListener('click', () => api.winMinimize());
$('tb-max').addEventListener('click', () => api.winMaximize());
$('tb-close').addEventListener('click', async () => {
  const live = [...tabs.values()].filter((t) => t.state === 'connected' || t.state === 'connecting').length;
  if (live) {
    const ok = await confirmDialog({
      title: '退出 SSH Studio',
      message: `还有 ${live} 个会话处于连接状态,退出将全部断开。`,
      okText: '断开并退出',
      danger: true,
    });
    if (!ok) return;
  }
  api.winClose();
});
api.onWinState(({ maximized }) => {
  const b = $('tb-max');
  b.innerHTML = maximized ? '&#x2750;' : '&#x2610;';
  b.title = maximized ? '还原' : '最大化';
});

// ---------------------------------------------------------------------------
// AI 接入(MCP)说明面板
// ---------------------------------------------------------------------------
const mcpModal = $('mcp-modal');

function renderMcpHosts() {
  const ul = $('mcp-hosts');
  ul.innerHTML = '';
  const open = hosts.filter((h) => mcpLevelOf(h) !== 'off');
  if (!open.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '目前没有对 AI 开放的主机,AI 连上后也看不到任何主机。';
    ul.appendChild(li);
    return;
  }
  for (const h of open) {
    const lvl = mcpLevelOf(h);
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = hostLabel(h);
    const tag = document.createElement('span');
    tag.className = `h-ai lvl-${lvl}`;
    tag.textContent = MCP_LEVELS[lvl].short;
    tag.title = MCP_LEVELS[lvl].warn;
    li.append(name, tag);
    if (!h.password && !h.privateKeyPath) {
      const miss = document.createElement('span');
      miss.className = 'mcp-hint';
      miss.textContent = '未保存凭据';
      li.appendChild(miss);
    }
    ul.appendChild(li);
  }
}

function setMcpTab(which) {
  document.querySelectorAll('.mcp-tab').forEach((b) => b.classList.toggle('active', b.dataset.mcpTab === which));
  document.querySelectorAll('.mcp-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.mcpPane !== which));
}

async function openMcpGuide() {
  const info = await api.mcpInfo();
  $('mcp-code-cmd').textContent = info.claudeCode;
  $('mcp-desktop-json').textContent = info.desktopJson;
  $('mcp-desktop-path').textContent = info.desktopConfigPath;
  $('mcp-audit').textContent = info.auditLog;
  renderMcpHosts();
  openOverlay(mcpModal);
}

$('tb-mcp').addEventListener('click', openMcpGuide);
$('mcp-close').addEventListener('click', () => closeOverlay(mcpModal));
document.querySelectorAll('.mcp-tab').forEach((b) => b.addEventListener('click', () => setMcpTab(b.dataset.mcpTab)));
document.querySelectorAll('.mcp-copy').forEach((b) => b.addEventListener('click', () => {
  api.clipboardWrite($(b.dataset.copy).textContent);
  b.textContent = '已复制';
  b.classList.add('done');
  setTimeout(() => { b.textContent = '复制'; b.classList.remove('done'); }, 1500);
}));
const mcpOpen = async (which) => {
  const err = await api.mcpOpen(which);
  if (err) toast(err, true);
};
$('mcp-open-desktop').addEventListener('click', () => mcpOpen('desktop-config'));
$('mcp-open-data').addEventListener('click', () => mcpOpen('data'));

// 初始化
(async () => {
  const settings = await api.getSettings();
  intervalSel.value = String(settings.statsInterval ?? 5000);
  if (Number(settings.fontSize)) fontSize = Number(settings.fontSize);
  updateEmptyState();
  await refreshHosts();
  // 命令行入口(ssh-studio <主机>):主进程在渲染进程就绪后投递要打开的会话
  api.onCliOpen(({ host, error }) => {
    if (error) { toast(error, true); return; }
    if (host.id) selectHost(host.id);
    connectHost(host);
  });
  api.cliReady();
})();
