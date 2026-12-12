/**
 * 把 docs 下的中文目录名和文件名统一改成英文，并修正文档内的相对链接。
 *
 * 为什么要脚本而不是手工改：
 * 这些文件之间有大量互相引用（官方 API 那 18 篇几乎篇篇互链），
 * 手工改一个漏一个，链接就成死链了。脚本一次改完，改完再全库扫一遍验证。
 */

import { readdirSync, renameSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname, basename, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// 按脚本所在位置解析项目根：写死 E:/... 的绝对路径换个盘或换台机器就失效。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs');

/** 目录名映射。 */
const DIR_MAP = {
  设计: 'design',
  官方API: 'official-api',
  手写笔记: 'notes',
};

/** 文件名映射。没有列出的保持原名（已经是英文的）。 */
const FILE_MAP = {
  '关键事实.md': 'key-facts.md',
  '决策与改动.md': 'decisions.md',
  'API调用指南.md': 'api-guide.md',
  'WebSocket事件订阅.md': 'websocket-events.md',
  '事件-单聊消息.md': 'event-c2c-message.md',
  '事件-群内@.md': 'event-group-at.md',
  '事件-群消息.md': 'event-group-message.md',
  '发单聊消息.md': 'send-c2c-message.md',
  '发群消息.md': 'send-group-message.md',
  '变更记录.md': 'changelog.md',
  '启动接入.md': 'startup.md',
  '富媒体消息.md': 'rich-media.md',
  '接口调用与鉴权.md': 'auth.md',
  '撤回群消息.md': 'delete-group-message.md',
  '消息收发概述.md': 'message-overview.md',
  '消息类型.md': 'message-types.md',
  '获取访问凭证.md': 'access-token.md',
  '频道发消息.md': 'send-channel-message.md',
};

const hasChinese = (s) => /[\u4e00-\u9fa5]/.test(s);

/** 递归收集所有条目，先深后浅，保证改文件不影响父目录遍历。 */
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
      out.push({ full, name, isDir: true });
    } else {
      out.push({ full, name, isDir: false });
    }
  }
  return out;
}

// ── 第一步：改名 ───────────────────────────────────────────
const entries = walk(ROOT);
let renamedDir = 0;
let renamedFile = 0;

for (const e of entries) {
  if (!hasChinese(e.name)) continue;

  const target = e.isDir ? DIR_MAP[e.name] : FILE_MAP[e.name];
  if (!target) {
    console.log(`跳过（没有映射）：${e.full}`);
    continue;
  }
  renameSync(e.full, join(dirname(e.full), target));
  if (e.isDir) renamedDir++;
  else renamedFile++;
}

console.log(`目录改名 ${renamedDir} 个，文件改名 ${renamedFile} 个`);

// ── 第二步：修链接 ─────────────────────────────────────────
// 改名后旧的中文路径全部失效，逐条替换文本里出现的旧片段。
const replacements = [
  ...Object.entries(DIR_MAP).map(([cn, en]) => [cn, en]),
  ...Object.entries(FILE_MAP).map(([cn, en]) => [cn, en]),
];

/** 收集所有 .md 文件（改名后的真实路径）。 */
function collectMd(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectMd(full));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

let touched = 0;
let totalReplace = 0;

for (const file of collectMd(ROOT)) {
  const before = readFileSync(file, 'utf8');
  let after = before;

  for (const [cn, en] of replacements) {
    if (after.includes(cn)) after = after.split(cn).join(en);
  }

  if (after !== before) {
    writeFileSync(file, after, 'utf8');
    touched++;
    // 统计改动量（粗略：非空白字符差）
    totalReplace += before.length - after.length !== 0 ? 1 : 0;
  }
}

console.log(`修正链接：${touched} 个文档被更新`);

// ── 第三步：验证 ───────────────────────────────────────────
const remainingCN = [];
for (const name of readdirSync(ROOT, { recursive: true })) {
  if (hasChinese(String(name))) remainingCN.push(String(name));
}

if (remainingCN.length) {
  console.log('仍有中文名：');
  for (const n of remainingCN) console.log('  ' + n);
} else {
  console.log('路径已全部英文');
}
