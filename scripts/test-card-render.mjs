/**
 * 用真实的 update.json 渲染详情卡片，检查官方 Markdown 消息是否合规。
 *
 * 为什么要单独测：抓取和渲染分别都验过了，但「7574 字符的日志经 html→md
 * 转换后拼进卡片」这个组合没验过。官方 markdown 消息有长度上限，超了整条
 * 消息发不出去，而单元测试里的假数据都很短，永远碰不到这个边界。
 */
import {
  fetchLatestStable,
  versionCardMarkdown,
  htmlToMarkdown,
  fetchReleases,
} from '../plugins/version-monitor/index.mjs';

const OWNER = 'ccch1mneyyy';
const REPO = 'dsh-go';

let pass = 0;
let fail = 0;
const check = (name, cond, detail) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}`, detail === undefined ? '' : String(detail).slice(0, 200));
  }
};

console.log('============ 详情卡片渲染实测 ============\n');

console.log('[1] 拉最新版');
const stable = await fetchLatestStable(OWNER, REPO);
check('拉到', stable.ok === true, stable.error);
if (!stable.ok) {
  console.log('\n抓取失败，跳过渲染检查');
  process.exit(1);
}
const d = stable.data;
console.log(`   ${d.tag} · ${d.title} · 日志 ${d.notes.length} 字符\n`);

console.log('[2] 限制长度后的卡片（线上真实路径）');
for (const limit of [3000, 2000, 1200]) {
  const md = versionCardMarkdown(
    OWNER,
    REPO,
    { tag: d.tag, title: d.title, updated: d.publishedAt, isPrerelease: false },
    d.notes,
    limit
  );
  check(`maxChars=${limit} 时不超限（实际 ${md.length}）`, md.length <= limit + 400, md.length);
  check(`maxChars=${limit} 时含版本号`, md.includes(d.tag));
  check(`maxChars=${limit} 时不是空卡片`, md.trim().length > 100, md.length);
}
console.log();

console.log('[3] 完整日志的卡片（不限制）');
const full = versionCardMarkdown(
  OWNER,
  REPO,
  { tag: d.tag, title: d.title, updated: d.publishedAt, isPrerelease: false },
  d.notes,
  100000
);
console.log(`   完整卡片 ${full.length} 字符`);
check('完整卡片包含中文段落', full.includes('中文'), full.slice(0, 100));
check('没有残留的 HTML 标签', !/<[a-z][^>]*>/i.test(full), (full.match(/<[a-z][^>]*>/i) || [])[0]);
check('没有 HTML 实体残留', !/&(nbsp|amp|lt|gt|quot|#\d+);/.test(full), (full.match(/&(nbsp|amp|lt|gt|quot|#\d+);/) || [])[0]);
check('Markdown 链接格式正确（无空链接）', !/\]\(\s*\)/.test(full));
check('没有连续 4 个以上空行', !/\n{4,}/.test(full), '存在多余空行');
console.log();

console.log('[4] 列表项渲染（第三级菜单前）');
const list = await fetchReleases(OWNER, REPO);
const newest = list?.[0];
check('列表有内容', Boolean(newest), 'null');
if (newest) {
  const card = versionCardMarkdown(
    OWNER,
    REPO,
    { tag: newest.tag, title: newest.title, updated: newest.updated, isPrerelease: /^DSH Run\s/.test(newest.title) },
    '（列表项不显示日志）',
    300
  );
  check('列表项卡片正常', card.includes(newest.tag) && card.length > 50, card.length);
}

console.log('\n--------------------------------------');
console.log(`通过: ${pass}   失败: ${fail}   总计: ${pass + fail}`);
if (fail > 0) process.exit(1);
