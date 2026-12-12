/**
 * 实测 version-monitor 的抓取链路（全部走镜像）。
 *
 * 这台机器访问不到 GitHub 直连，所以一切都要经过 gh-proxy.com / ghproxy.net。
 * 三种数据各走一条路：
 *   update.json（最新版+日志）   → 镜像 releases/latest/download
 *   版本列表                     → jsDelivr（36 条）
 *   历史版本日志                 → 镜像 releases/download/<tag>/update.json
 */
import {
  fetchLatestStable,
  fetchReleases,
  fetchReleasesViaJsdelivr,
  fetchReleaseByTag,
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
    console.log(`  ✗ ${name}`, detail === undefined ? '' : JSON.stringify(detail).slice(0, 160));
  }
};

console.log('============ 抓取链路实测（镜像） ============\n');

// ── ① 最新正式版 ──
console.log('[1] fetchLatestStable：最新正式版 + 更新日志');
const t1 = Date.now();
const stable = await fetchLatestStable(OWNER, REPO);
check('成功', stable.ok === true, stable);
if (stable.ok) {
  check('有 tag', typeof stable.data.tag === 'string' && stable.data.tag.startsWith('v'), stable.data.tag);
  check('有标题', typeof stable.data.title === 'string' && stable.data.title.length > 0, stable.data.title);
  check('有发布时间', typeof stable.data.publishedAt === 'string' && stable.data.publishedAt.length > 0);
  check('有更新日志', typeof stable.data.notes === 'string' && stable.data.notes.length > 100, (stable.data.notes || '').length);
  console.log(`   tag=${stable.data.tag}  title=${stable.data.title}`);
  console.log(`   走的是 ${stable.via}`);
  console.log(`   日志 ${(stable.data.notes || '').length} 字符`);
  console.log(`   开头：${(stable.data.notes || '').slice(0, 60).replace(/\n/g, ' / ')}`);
} else {
  console.log(`   error=${stable.error}`);
}
console.log(`   耗时 ${Date.now() - t1}ms\n`);

// ── ② 版本列表 ──
console.log('[2] fetchReleases：完整版本列表');
const t2 = Date.now();
const list = await fetchReleases(OWNER, REPO);
const ms2 = Date.now() - t2;
check('拿到列表', Array.isArray(list) && list.length > 0, list === null ? 'null' : list?.length);
if (Array.isArray(list) && list.length > 0) {
  const stables = list.filter((e) => !/^DSH Run\s/.test(String(e.title ?? '')));
  const pres = list.filter((e) => /^DSH Run\s/.test(String(e.title ?? '')));
  check('条目有 tag', list.every((e) => typeof e.tag === 'string' && e.tag.startsWith('v')));
  check('分得出正式版', stables.length > 0, stables.length);
  check('分得出测试版', pres.length > 0, pres.length);
  check('数量够多（>10）', list.length > 10, list.length);
  const withBody = list.filter((e) => e.contentHtml).length;
  console.log(`   共 ${list.length} 条（正式 ${stables.length} / 测试 ${pres.length}）`);
  console.log(`   前 6 个：${list.slice(0, 6).map((e) => e.tag).join(', ')}`);
  console.log(`   其中带正文的 ${withBody} 条`);
}
console.log(`   耗时 ${ms2}ms\n`);

// ── ③ 按 tag 拉历史版本日志 ──
console.log('[3] fetchReleaseByTag：历史版本日志');
for (const tag of ['v1.7.0', 'v1.6.1']) {
  const t = Date.now();
  const r = await fetchReleaseByTag(OWNER, REPO, tag);
  const ms = Date.now() - t;
  check(`${tag} 拿到数据`, r !== null, r);
  if (r) {
    check(`${tag} 有日志`, r.notes.length > 100, r.notes.length);
    console.log(`   ${tag}: 日志 ${r.notes.length} 字符 / ${r.publishedAt} / ${ms}ms`);
  } else {
    console.log(`   ${tag}: 失败（${ms}ms）`);
  }
}
console.log();

// ── ④ jsDelivr 单独可用性 ──
console.log('[4] fetchReleasesViaJsdelivr：兜底源单独验证');
const t4 = Date.now();
const jd = await fetchReleasesViaJsdelivr(OWNER, REPO);
check('可用', Array.isArray(jd) && jd.length > 0, jd === null ? 'null' : jd?.length);
if (Array.isArray(jd) && jd.length > 0) {
  check('标记了 via=jsdelivr', jd.every((e) => e.via === 'jsdelivr'));
  console.log(`   ${jd.length} 条 / ${Date.now() - t4}ms`);
}

console.log('\n--------------------------------------');
console.log(`通过: ${pass}   失败: ${fail}   总计: ${pass + fail}`);
if (fail > 0) process.exit(1);
