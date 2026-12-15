'use strict';

// ---------------------------------------------------------------------------
// MCP(AI 调用)权限等级与高危命令识别。不依赖 Electron / MCP SDK。
// 渲染进程 renderer.js 里有一份同样的等级表(MCP_LEVELS),修改时请同步。
// ---------------------------------------------------------------------------

// 每台已保存主机单独设置 mcpLevel,未设置时为 off(AI 看不到这台主机)。
const LEVELS = [
  { id: 'off', label: '关闭', risk: 0, desc: 'AI 看不到这台主机' },
  { id: 'read', label: '只读', risk: 1, desc: '浏览目录、读取文件' },
  { id: 'write', label: '读写', risk: 2, desc: '只读 + 写入 / 覆盖文件' },
  { id: 'exec', label: '执行命令', risk: 3, desc: '读写 + 执行命令,拦截高危命令' },
  { id: 'full', label: '完全控制', risk: 4, desc: '执行任意命令,不拦截' },
];
const RANK = Object.fromEntries(LEVELS.map((l, i) => [l.id, i]));

// 每个动作需要的最低等级
const ACTION_LEVEL = { list: 'read', read: 'read', write: 'write', exec: 'exec' };

const levelOf = (h) => (h && RANK[h.mcpLevel] !== undefined ? h.mcpLevel : 'off');
const labelOf = (id) => (LEVELS[RANK[id]] || LEVELS[0]).label;
const atLeast = (level, min) => RANK[level] >= RANK[min];

// 取两个等级中较低的一个(用于 --max-level 全局上限)
const capLevel = (level, cap) => (cap && RANK[cap] < RANK[level] ? cap : level);

const isLevel = (id) => RANK[id] !== undefined;

// 高危命令规则:「执行命令」等级下直接拒绝,「完全控制」等级下放行但在结果前加警告。
// 这是防误操作的护栏,不是沙箱:命令可以被改写绕过,真正的边界是权限等级本身。
const DANGEROUS = [
  [/\brm\s+(?:-[^\s]*\s+)*-[^\s]*[rRf]/, '递归 / 强制删除(rm -r / -f)'],
  [/\b(?:mkfs(?:\.\w+)?|mke2fs|wipefs|fdisk|parted|sfdisk)\b/, '格式化或修改磁盘分区'],
  [/\bdd\b[^|;&]*\bof=/, 'dd 写入设备或文件'],
  [/>\s*\/dev\/(?:sd|hd|nvme|vd|xvd|mmcblk)/, '直接写入块设备'],
  [/\b(?:shutdown|reboot|halt|poweroff)\b|\binit\s+[06]\b/, '关机 / 重启'],
  [/\bsystemctl\s+(?:stop|disable|mask|kill|poweroff|reboot|halt)\b/, '停止或禁用系统服务'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, 'fork 炸弹'],
  [/\bchmod\s+(?:-[^\s]*\s+)*-[^\s]*R[^\s]*\s+[0-7]*7{2}[0-7]?\s+\/(?:\s|$)/, '递归修改根目录权限'],
  [/\bchown\s+(?:-[^\s]*\s+)*-[^\s]*R[^\s]*\s+\S+\s+\/(?:\s|$)/, '递归修改根目录属主'],
  [/(?:^|[;&|(`]\s*|\bsudo\s+)(?:userdel|deluser|passwd|chpasswd|usermod)\b/, '修改系统用户或密码'],
  [/\biptables\s+(?:-[^\s]*\s+)*-(?:F|X|P)\b|\bnft\s+flush\b|\bufw\s+(?:disable|reset)\b/, '清空或修改防火墙规则'],
  [/\bcrontab\s+(?:-[^\s]*\s+)*-r\b/, '删除全部定时任务'],
  [/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/, '下载并直接执行脚本'],
  [/\bkill(?:all)?\s+(?:-[^\s]*\s+)*(?:-9\s+)?(?:-1|1)\b/, '结束所有进程或 init'],
  [/>\s*\/etc\/(?:passwd|shadow|sudoers|fstab)\b/, '覆盖关键系统文件'],
  [/\b(?:truncate|shred)\b/, '截断或粉碎文件'],
  [/\bfind\b.*\s-delete\b/, 'find -delete 批量删除'],
];

function dangerousReasons(command) {
  return DANGEROUS.filter(([re]) => re.test(command)).map(([, why]) => why);
}

module.exports = { LEVELS, ACTION_LEVEL, levelOf, labelOf, atLeast, capLevel, isLevel, dangerousReasons };
