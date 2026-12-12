/**
 * 把所有版本的发布日志拉下来，落两份：
 *   ① data/release-notes-raw/<tag>.md   原文（不加工，保底）
 *   ② data/release-notes-summary.txt   摘要版：一行一条，每条 ≤20 字
 *
 * 抓取直接复用插件里已经验证过的链路（API → 镜像 → jsDelivr），
 * 不另写一套，避免又踩一遍镜像失效的坑。
 *
 * 用法：node scripts/dump-release-summary.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchReleases,
  fetchReleaseByTag,
} from '../plugins/version-monitor/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_CHARS = 20; // 每行上限：标题说的「每一个不超过20个字」

const cfg = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'plugins/version-monitor/plugin.json'), 'utf8'),
).defaults;

const OWNER = cfg.owner;
const REPO = cfg.repo;

const rawDir = path.join(ROOT, 'data/release-notes-raw');
const outFile = path.join(ROOT, 'data/release-notes-summary.txt');
fs.mkdirSync(rawDir, { recursive: true });

/** 去掉 markdown 装饰，只留人话。 */
function stripMd(s) {
  return String(s)
    .replace(/\r/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // 图片
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接留文字
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-z]*|```/g, ''))
    .replace(/`{1,3}/g, '')
    .replace(/\*\*|__/g, '')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s*/gm, '')
    .replace(/^\s*\|/gm, '');
}

/** 一句话拆成 ≤MAX 字的短行，尽量在标点处断开。 */
function condense(text) {
  const out = [];
  for (const block of stripMd(text).split('\n')) {
    const t = block.trim();
    if (!t) continue;
    // 先按句末标点/逗号切，保留标点便于阅读
    for (const piece of t.split(/(?<=[。！？；!?;])|(?<=[，,、])/)) {
      let s = piece.trim().replace(/^[，,、。；;：:]+/, '');
      while (s.length > MAX_CHARS) {
        let cut = -1;
        for (let i = MAX_CHARS - 1; i > 4; i--) {
          if ('，,、：: '.includes(s[i])) {
            cut = i + 1;
            break;
          }
        }
        if (cut < 0) cut = MAX_CHARS;
        out.push(s.slice(0, cut).trim());
        s = s.slice(cut).trim();
      }
      if (s) out.push(s);
    }
  }
  // 连续重复行去掉
  const res = [];
  for (const l of out) {
    if (l && l !== res[res.length - 1]) res.push(l);
  }
  return res;
}

function log(msg) {
  console.log(`${new Date().toTimeString().slice(0, 8)}  ${msg}`);
}

const started = Date.now();
log(`仓库 ${OWNER}/${REPO}，开始拉版本列表…`);

const list = await fetchReleases(OWNER, REPO);
if (!Array.isArray(list) || list.length === 0) {
  console.error('版本列表拉不到，退出');
  process.exit(1);
}
log(`版本列表 ${list.length} 条`);

const sections = [];
let ok = 0;
let failed = [];

for (const [i, entry] of list.entries()) {
  const tag = entry.tag;
  const n = `[${i + 1}/${list.length}]`;
  let detail = null;
  try {
    detail = await fetchReleaseByTag(OWNER, REPO, tag);
  } catch (e) {
    detail = null;
  }

  const notes = detail?.notes || '';
  const publishedAt = (detail?.publishedAt || entry.updated || '').slice(0, 10);

  if (!notes.trim()) {
    failed.push(tag);
    log(`${n} ${tag}  无日志`);
    sections.push({
      tag,
      publishedAt,
      lines: ['（这个版本没有日志）'],
    });
    continue;
  }

  fs.writeFileSync(path.join(rawDir, `${tag}.md`), notes, 'utf8');
  const lines = condense(notes);
  ok++;
  log(`${n} ${tag}  ${publishedAt}  ${notes.length} → ${lines.length} 行`);
  sections.push({ tag, publishedAt, lines });
}

// ── 输出摘要 ───────────────────────────────────────────────
const buf = [];
buf.push('# DSH Go 版本更新日志 · 摘要版');
buf.push(`# 每行不超过 ${MAX_CHARS} 字，一行一条`);
buf.push(`# 来源 ${OWNER}/${REPO}`);
buf.push(`# 生成 ${new Date().toLocaleString('zh-CN', { hour12: false })}`);
buf.push(`# 共 ${sections.length} 个版本，有日志 ${ok} 个`);
buf.push('');

for (const s of sections) {
  buf.push(`【${s.tag}】${s.publishedAt}`);
  for (const l of s.lines) buf.push(`  · ${l}`);
  buf.push('');
}

fs.writeFileSync(outFile, buf.join('\n'), 'utf8');

const secs = ((Date.now() - started) / 1000).toFixed(0);
console.log('');
console.log(`完成：${sections.length} 个版本，有日志 ${ok}，无日志 ${failed.length}`);
if (failed.length) console.log(`无日志：${failed.join(', ')}`);
console.log(`摘要 ${outFile}`);
console.log(`原文 ${rawDir}\\<tag>.md`);
console.log(`耗时 ${secs}s`);
