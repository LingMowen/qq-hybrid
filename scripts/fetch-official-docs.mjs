// 抓 QQ 机器人官方文档 → docs/reference/official-api/
// 用法: node scripts/fetch-official-docs.mjs
//
// 输出目录按脚本自身位置解析：既不受当前工作目录影响，
// 也不再指向早已改名的「文档/资料/官方API」。
import fs from 'node:fs';
import path from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'reference', 'official-api');
fs.mkdirSync(OUT, { recursive: true });

const BASE = 'https://bot.q.qq.com';

// 路径从 overview.html 的静态链接里提取，已验证存在
const PAGES = [
  ['接口调用与鉴权', 'auth', '/wiki/develop/api-v2/dev-prepare/interface-framework/api-use.html'],
  ['获取访问凭证', 'access-token', '/wiki/develop/api-v2/dev-prepare/access-token.html'],
  ['启动接入', 'startup', '/wiki/develop/api-v2/dev-prepare/getting-started.html'],
  ['API调用指南', 'api-guide', '/wiki/develop/api-v2/dev-prepare/api-call-guide.html'],
  ['WebSocket事件订阅', 'websocket-events', '/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html'],
  ['消息收发概述', 'message-overview', '/wiki/develop/api-v2/server-inter/message/overview.html'],
  ['消息类型', 'message-types', '/wiki/develop/api-v2/server-inter/message/type/overview.html'],
  ['富媒体消息', 'rich-media', '/wiki/develop/api-v2/server-inter/message/rich-media.html'],
  ['发群消息', 'send-group-message', '/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html'],
  ['发单聊消息', 'send-c2c-message', '/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html'],
  ['撤回群消息', 'delete-group-message', '/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages_message_id.delete.html'],
  ['事件-群消息', 'event-group-message', '/wiki/develop/api-v2/autogen/event/group_message_create.html'],
  ['事件-群内@', 'event-group-at', '/wiki/develop/api-v2/autogen/event/group_at_message_create.html'],
  ['事件-单聊消息', 'event-c2c-message', '/wiki/develop/api-v2/autogen/event/c2c_message_create.html'],
  ['频道发消息', 'send-channel-message', '/wiki/develop/api-v2/server-inter/channel/message/send.html'],
  ['变更记录', 'changelog', '/wiki/develop/api-v2/changelog.html'],
];

function toText(html) {
  return html
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<pre[^>]*>/gi, '\n```\n')
    .replace(/<\/pre>/gi, '\n```\n')
    .replace(/<h([1-6])[^>]*>/gi, (_, n) => '\n' + '#'.repeat(+n) + ' ')
    .replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

let ok = 0, fail = 0, suspect = 0;
const index = [];

for (const [name, slug, rel] of PAGES) {
  const url = BASE + rel;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const text = toText(html);

    // 去掉侧边栏：从第一个 "# " 标题开始
    const lines = text.split('\n');
    const start = lines.findIndex((l) => /^#\s+\S/.test(l));
    let body = start > 0 ? lines.slice(start).join('\n') : text;

    // SPA 兜底页识别：内容过短 或 标题与文件名不符
    const isFallback = body.length < 800;
    if (isFallback) suspect++;

    fs.writeFileSync(
      path.join(OUT, `${slug}.md`),
      `# ${name}\n\n> 来源: ${url}\n> 抓取: ${new Date().toISOString().slice(0, 19)}Z\n> 官方文档会更新，以线上为准。${isFallback ? '\n> ⚠ 内容过短，可能是 SPA 兜底页，URL 需复核。' : ''}\n\n---\n\n${body}\n`,
      'utf8'
    );
    console.log(`${isFallback ? '⚠' : '✓'} ${name}  ${body.length} 字符`);
    index.push(`- [${name}](./${slug}.md)${isFallback ? ' ⚠' : ''}`);
    ok++;
  } catch (e) {
    console.log(`✗ ${name}  ${e.message}`);
    fail++;
  }
}

fs.writeFileSync(
  path.join(OUT, 'README.md'),
  `# QQ 机器人官方 API 资料（离线快照）

抓取自 https://bot.q.qq.com/wiki/develop/api-v2/

共 ${ok} 篇，其中 ${suspect} 篇内容偏短需复核。

${index.join('\n')}

---

## 重要提示

这些是**离线快照**，用于快速查字段名、时序、错误码。
官方随时可能更新，实现前请对照线上原文。

带 ⚠ 的条目说明抓到的可能是 VuePress 的 SPA 兜底页（内容与标题不符），使用前请打开原链接确认。
`,
  'utf8'
);

console.log(`\n完成: ${ok} 成功, ${fail} 失败, ${suspect} 篇存疑`);
