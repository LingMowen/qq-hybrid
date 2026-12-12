/**
 * 第二轮链接修复。
 *
 * 第一轮只替换了目录名（设计/官方API/手写笔记）和文件名原文，
 * 漏了两类：
 *   1. 上层目录名 `资料/`、`项目/`、`记忆/`（第一轮的 DIR_MAP 里没有）
 *   2. URL 编码后的中文文件名，例如 `%E6%8E%A5%E5%8F%A3...md`
 *
 * 第二类不能靠字符串替换，因为编码形式跟源文写法有关。
 * 办法是：逐个链接取出 href，URL 解码成中文，再按改名表映射成新名字。
 */

import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 按脚本所在位置解析项目根，不写死 E:/... 绝对路径。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs');

/** 上一轮用过的目录映射 + 这一轮补上的顶层目录。 */
const DIR_MAP = {
  设计: 'design',
  官方API: 'official-api',
  手写笔记: 'notes',
  资料: 'reference',
  项目: 'project',
  记忆: 'memory',
};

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

/** 把一段路径（可能 URL 编码、可能是中文原文）映射成新路径。 */
function mapPath(href) {
  let decoded;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    decoded = href; // 本来就是合法明文、或者编码不完整
  }

  // 逐段替换：目录段查 DIR_MAP，文件名查 FILE_MAP
  return decoded
    .split('/')
    .map((seg) => DIR_MAP[seg] ?? FILE_MAP[seg] ?? seg)
    .join('/');
}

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
let fixed = 0;

for (const file of collectMd(ROOT)) {
  const before = readFileSync(file, 'utf8');

  // 只处理 markdown 链接 `](...)`，跳过 http(s) 外链和锚点
  const after = before.replace(/\]\(([^)]+)\)/g, (whole, href) => {
    if (/^https?:\/\//i.test(href) || href.startsWith('#')) return whole;
    const mapped = mapPath(href);
    if (mapped !== href) {
      fixed++;
      return `](${mapped})`;
    }
    return whole;
  });

  if (after !== before) {
    writeFileSync(file, after, 'utf8');
    touched++;
  }
}

console.log(`更新 ${touched} 个文件，修正 ${fixed} 处链接`);

// ── 验证：逐条检查相对链接的目标是否存在 ──
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const dead = [];
for (const file of collectMd(ROOT)) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(/\]\(([^)]+)\)/g)) {
    const href = m[1];
    if (/^https?:\/\//i.test(href) || href.startsWith('#')) continue;
    const target = resolve(dirname(file), decodeURIComponent(href));
    if (!existsSync(target)) dead.push(`${file.replace(ROOT, '')} → ${href}`);
  }
}

if (dead.length === 0) {
  console.log('所有相对链接目标都存在');
} else {
  console.log(`死链 ${dead.length} 处：`);
  for (const d of dead) console.log('  ' + d);
}
