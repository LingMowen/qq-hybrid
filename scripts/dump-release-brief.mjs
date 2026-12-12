/**
 * 版本日志 → 摘要版（每行 ≤20 字，一行一个要点）
 *
 * 与 dump-release-summary.mjs 的区别：那个是机械切字，会把「并写进各自 / 记忆」
 * 切成两半。这里读原文的结构——`#### 小节` + `- **要点标题。** 正文`——
 * 只取「要点标题」，那本来就是人写的一句话摘要。
 *
 * 用法：node scripts/dump-release-brief.mjs
 * 产物：
 *   data/release-notes-raw/<tag>.md     原文
 *   data/release-notes-brief.txt        摘要版
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchReleaseByTag } from '../plugins/version-monitor/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX = 20;
const cfg = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'plugins/version-monitor/plugin.json'), 'utf8'),
).defaults;
const OWNER = cfg.owner;
const REPO = cfg.repo;

const rawDir = path.join(ROOT, 'data/release-notes-raw');
const outFile = path.join(ROOT, 'data/release-notes-brief.txt');
fs.mkdirSync(rawDir, { recursive: true });

const UA = { 'User-Agent': 'qq-hybrid-release-brief', Accept: 'application/vnd.github+json' };

async function api(pathname) {
  const res = await fetch(`https://api.github.com${pathname}`, {
    headers: UA,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** 压到 ≤MAX 字：优先在标点处断，宁可短也不要断在半句中间。 */
function clip(s) {
  // 括号里的补充说明先去掉，否则「tawcroot 加速启动（实验」会被括号切断
  let t = String(s).replace(/[（(][^）)]*[）)]/g, '').trim();
  t = t.replace(/[。！？；，、：:!?;,.]+$/g, '');
  if (t.length <= MAX) return t;
  for (let i = MAX; i > 6; i--) {
    if ('，,、：:；; '.includes(t[i - 1])) return t.slice(0, i - 1).trim();
  }
  return t.slice(0, MAX);
}

/** 「酒馆：新的角色扮演模式」这种，冒号前只是分类词，取后半更有信息量。 */
function stripPrefix(s) {
  const m = /^([^：:]{1,4})[：:]\s*(.+)$/.exec(s);
  return m ? m[2].trim() : s;
}

const hasCJK = (s) => /[\u4e00-\u9fff]/.test(s);

/** 从 markdown 抽 { section: [要点...] }。 */
function extract(md) {
  const out = [];
  let cur = null;
  // 原文是中英双语，英文段落对中文摘要没价值，而且会被截成半句，整段跳过
  const skipSection = /验证情况|验证|致谢|Star 支持|^[A-Za-z\s&]+$/i;

  for (const rawLine of String(md).split('\n')) {
    const line = rawLine.trim();

    const h = /^#{2,6}\s*(.+)$/.exec(line);
    if (h) {
      const name = h[1].replace(/[#*`]/g, '').trim();
      // 「中文 / English」只是双语分隔，不是有意义的小节名
      const neutral = /^(中文|英文|English|更新日志|Changelog)$/i.test(name);
      cur = skipSection.test(name) ? null : { name: neutral ? '' : name, points: [] };
      if (cur) out.push(cur);
      continue;
    }

    // 列表项：`- **标题。** 正文` 或 `- 标题：正文`
    const li = /^[-*+]\s+(.*)$/.exec(line);
    if (!li) continue;
    const body = li[1];
    const bold = /\*\*(.+?)\*\*/.exec(body);
    let title;
    if (bold) {
      title = bold[1];
    } else {
      title = body.split(/(?<=[。！？])/)[0];
    }
    title = title.replace(/[*`]/g, '').trim();
    if (!title || !hasCJK(title)) continue;
    // 发布说明里的验证/推广段落不是版本变更
    if (/验证情况|尚未在真机|真机验证|真机上验证|没有在真机|自动测试|点一颗 Star|下载地址/.test(title)) continue;
    const short = clip(stripPrefix(title));
    if (short && hasCJK(short)) {
      if (!cur) {
        cur = { name: '', points: [] };
        out.push(cur);
      }
      if (!cur.points.includes(short)) cur.points.push(short);
    }
  }
  return out.filter((s) => s.points.length > 0);
}

function log(m) {
  console.log(`${new Date().toTimeString().slice(0, 8)}  ${m}`);
}

// ── 1. 全量版本列表（per_page=100，避免只拿到 30 条） ──────────────
let list = [];
try {
  const data = await api(`/repos/${OWNER}/${REPO}/releases?per_page=100`);
  list = (Array.isArray(data) ? data : [])
    .map((r) => ({
      tag: r.tag_name,
      body: r.body || '',
      at: (r.published_at || r.created_at || '').slice(0, 10),
      draft: r.draft,
      pre: r.prerelease,
    }))
    .filter((r) => r.tag && !r.draft);
} catch (e) {
  log(`API 列表失败：${e.message}`);
}
log(`版本 ${list.length} 条`);
if (list.length === 0) process.exit(1);

// ── 2. 逐个补正文 ────────────────────────────────────────────
const sections = [];
let ok = 0;
for (const [i, v] of list.entries()) {
  let notes = v.body.trim();
  if (!notes) {
    const d = await fetchReleaseByTag(OWNER, REPO, v.tag);
    notes = d?.notes || '';
  }
  if (notes) {
    fs.writeFileSync(path.join(rawDir, `${v.tag}.md`), notes, 'utf8');
    ok++;
  }
  const parts = notes ? extract(notes) : [];
  const total = parts.reduce((n, s) => n + s.points.length, 0);
  log(`[${i + 1}/${list.length}] ${v.tag}  ${v.at}  要点 ${total}`);
  sections.push({ ...v, parts });
}

// ── 3. 写摘要 ───────────────────────────────────────────────
const buf = [
  '# DSH Go 版本更新 · 摘要版',
  `# 每行 ≤ ${MAX} 字，一行一个要点，取自官方发布说明的要点标题`,
  `# 来源 ${OWNER}/${REPO}`,
  `# 生成 ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
  `# 共 ${sections.length} 个版本（正式 ${sections.filter((s) => !s.pre).length} / 测试 ${sections.filter((s) => s.pre).length}）`,
  '',
];
for (const s of sections) {
  const kind = s.pre ? '测试版' : '正式版';
  buf.push(`【${s.tag}】${s.at}  ${kind}`);
  if (s.parts.length === 0) {
    buf.push('  · （没有可用要点）');
  } else {
    for (const part of s.parts) {
      if (part.name) buf.push(`  ${part.name}`);
      for (const p of part.points) buf.push(`  · ${p}`);
    }
  }
  buf.push('');
}
fs.writeFileSync(outFile, buf.join('\n'), 'utf8');

const lines = buf.filter((l) => l.startsWith('  · '));
console.log('');
console.log(`完成：${sections.length} 个版本，有正文 ${ok}`);
console.log(`摘要行 ${lines.length} 条，文件 ${outFile}`);
