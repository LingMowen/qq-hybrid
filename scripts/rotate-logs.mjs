/**
 * 日志滚动：把老的 .log 压成 .log.gz，更老的直接删。
 *
 * 与 src/core/log.ts 的分工（两者并存，不重复）：
 *   · log.ts 按**大小**切。写满 5 MB 就把当前文件改名成 .1，滚动保留 .1/.2/.3。
 *     常驻进程不能指望有人定期跑脚本，单文件会一直涨到编辑器打不开。
 *   · 本脚本按**时间**清。超过 N 天的老 .log 压缩，更老的删除。
 *     它管的是「历史归档」，管不着单个文件涨多大。
 * 轮转产物（.1/.2/.3）不以 .log 结尾，不会被本脚本误删；它们的总量
 * 封顶 MAX_BACKUPS × 5 MB = 15 MB，不需要额外清理。
 * 只要日志文件还在 logs/ 下，这个脚本就能管它。
 *
 * 用法：
 *   node scripts/rotate-logs.mjs                         用默认值（保留 7 天，2 天前的压缩）
 *   node scripts/rotate-logs.mjs --keep-days 7 --compress-days 2
 *   node scripts/rotate-logs.mjs --dry-run               只报告，不动文件
 *
 * 规则（按文件修改时间算年龄）：
 *   年龄 ≥ --keep-days      → 删除（.log 和 .log.gz 都删）
 *   年龄 ≥ --compress-days  → 压成同名 .log.gz，原 .log 删掉
 *   其余                    → 不动
 *
 * 只用 Node 内置模块（zlib 流式压缩），不引依赖。
 */

import { createReadStream, createWriteStream, existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 脚本所在项目根（scripts/ 的上一级）。 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** 默认值。无参数直接跑就用这一套。 */
const DEFAULTS = {
  keepDays: 7,
  compressDays: 2,
  dir: 'logs',
  /**
   * 「最近还在写」的判定窗口（分钟）。
   *
   * Windows 上 libuv 打开文件时带了 FILE_SHARE_DELETE，所以一个正被 node
   * 追加写入的日志**照样能被删掉**——删掉后进程继续往一个已摘链的文件里写，
   * 那些日志就再也看不见了。这是真实的丢日志风险，不能靠 unlink 报错来兜。
   * 所以宁可用时间窗保守判断：刚被改过的文件一律当活跃文件跳过。
   */
  activeMin: 10,
};

const HELP = `
日志滚动脚本

用法：
  node scripts/rotate-logs.mjs [选项]

选项：
  --keep-days N       超过 N 天的日志直接删除（默认 ${DEFAULTS.keepDays}）
  --compress-days M   超过 M 天、但没到删除期限的 .log 压成 .log.gz（默认 ${DEFAULTS.compressDays}）
  --dir PATH          日志目录，相对路径按项目根解析（默认 ${DEFAULTS.dir}）
  --active-min N      最近 N 分钟内被改过的文件视为「正在写」，跳过不处理（默认 ${DEFAULTS.activeMin}）
  --dry-run           只打印将要做什么，不删除也不压缩
  -h, --help          显示这份帮助

规则：
  · 年龄按文件的修改时间计算
  · 年龄 ≥ keep-days 的 .log 与 .log.gz 都删除
  · 年龄 ≥ compress-days 的 .log 压成 .log.gz，压缩成功后删掉原文件
  · 空文件（0 字节）不压缩，直接删
  · 最近 active-min 分钟内被写过的文件跳过并告警（防丢日志，见下方说明）
  · 文件正被进程占用时跳过并告警，不算失败

为什么有 --active-min：
  Windows 上正在被 node 追加写入的日志依然能被删除。删掉之后进程继续写的是
  一个已经摘链的文件，那段时间的日志就永远看不到了。所以要主动避开刚写过的
  文件，不能只依赖删除失败来判断「这个文件还在用」。
  稳妥做法是停服后再跑，或者把 --active-min 调大到大于单个进程写入间隔。

示例：
  node scripts/rotate-logs.mjs
  node scripts/rotate-logs.mjs --keep-days 30 --compress-days 3
  node scripts/rotate-logs.mjs --dir logs --dry-run

退出码：
  0 正常（含"没有可处理的文件"）
  1 有文件处理失败
  2 参数错误
`.trimStart();

/**
 * 解析命令行。
 *
 * 手写而不是用 node:util 的 parseArgs：这里要给出中文报错，
 * 而且要拒绝 "keep-days 比 compress-days 还小" 这种自相矛盾的组合。
 */
function parseArgs(argv) {
  const opts = { ...DEFAULTS, dryRun: false, help: false };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const needValue = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) {
        throw new UsageError(`参数 ${a} 后面缺少数值`);
      }
      i++;
      return v;
    };

    switch (a) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--keep-days':
        opts.keepDays = toDays(needValue(), a);
        break;
      case '--compress-days':
        opts.compressDays = toDays(needValue(), a);
        break;
      case '--dir':
        opts.dir = needValue();
        break;
      case '--active-min':
        opts.activeMin = toDays(needValue(), a);
        break;
      default:
        throw new UsageError(`不认识的参数 ${a}（用 --help 看用法）`);
    }
  }

  if (!opts.help) {
    if (opts.keepDays <= opts.compressDays) {
      throw new UsageError(
        `--keep-days (${opts.keepDays}) 必须大于 --compress-days (${opts.compressDays})，` +
          `否则文件刚压缩就会被删掉，压缩没有意义`
      );
    }
  }
  return opts;
}

class UsageError extends Error {}

function toDays(raw, flag) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new UsageError(`${flag} 只接受非负整数，收到「${raw}」`);
  }
  return Number(s);
}

/** 转成人类可读的大小。 */
function human(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function days(ms) {
  return ms / MS_PER_DAY;
}

/**
 * 压缩单个文件：先写 .gz.tmp，原文件删成功后再改名成 .gz。
 *
 * 顺序是刻意的：Windows 上正在被写的日志文件删不掉，
 * 先改名就会留下「压缩已生效但原文件还在」的半截状态，下次再压一遍。
 *
 * @returns {'compressed' | 'skipped'} skipped 表示被占用，调用方只告警不算失败
 */
async function gzipFile(file, dryRun) {
  const tmp = `${file}.gz.tmp`;
  const out = `${file}.gz`;

  if (dryRun) return 'compressed';

  await pipeline(createReadStream(file), createGzip({ level: 9 }), createWriteStream(tmp));

  try {
    unlinkSync(file);
  } catch (e) {
    // EBUSY / EPERM：文件被 node 进程以追加方式打开着
    try {
      unlinkSync(tmp);
    } catch {
      /* 清不掉临时文件不影响判断，下面照样返回 skipped */
    }
    if (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES') {
      return 'skipped';
    }
    throw e;
  }

  renameSync(tmp, out);
  return 'compressed';
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`参数错误：${e.message}`);
      process.exitCode = 2;
      return;
    }
    throw e;
  }

  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  const dir = isAbsolute(opts.dir) ? opts.dir : resolve(ROOT, opts.dir);
  const now = Date.now();
  const tag = opts.dryRun ? '〔演练〕' : '';

  console.log(
    `${tag}日志目录 ${dir}；保留 ${opts.keepDays} 天，超过 ${opts.compressDays} 天的压缩`
  );

  if (!existsSync(dir)) {
    console.log('目录不存在，没有可处理的文件。');
    return;
  }

  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && (d.name.endsWith('.log') || d.name.endsWith('.log.gz')))
    .map((d) => d.name);

  if (entries.length === 0) {
    console.log('没有 .log / .log.gz 文件，无事可做。');
    return;
  }

  let deleted = 0;
  let compressed = 0;
  let skipped = 0;
  let failed = 0;
  let freed = 0;
  let grew = 0;

  for (const name of entries.sort()) {
    const file = resolve(dir, name);
    let size;
    let age;
    try {
      const st = statSync(file);
      size = st.size;
      age = days(now - st.mtimeMs);
    } catch (e) {
      failed++;
      console.error(`  ✗ ${name}：读不到文件信息（${e.code ?? e.message}）`);
      continue;
    }

    const ageText = `${age.toFixed(1)} 天`;

    // ⓪ 最近还在写：整条跳过。
    // 这一步必须在分支之前——压缩和删除都会让进程后续写入落到已摘链的文件里。
    const ageMin = age * 24 * 60;
    if (opts.activeMin > 0 && ageMin < opts.activeMin) {
      skipped++;
      console.warn(
        `  ! 跳过 ${name}：${ageMin < 1 ? '刚刚' : Math.round(ageMin) + ' 分钟前'}还在写，` +
          `可能正被进程占用（--active-min ${opts.activeMin}）`
      );
      continue;
    }

    // ① 超期：压缩包和原文件一律删
    if (age >= opts.keepDays) {
      if (opts.dryRun) {
        console.log(`  ${tag}删除 ${name}（${ageText}，${human(size)}）`);
        deleted++;
        freed += size;
        continue;
      }
      try {
        unlinkSync(file);
        console.log(`  删除 ${name}（${ageText}，${human(size)}）`);
        deleted++;
        freed += size;
      } catch (e) {
        failed++;
        console.error(`  ✗ ${name}：删除失败（${e.code ?? e.message}），可能仍被进程占用`);
      }
      continue;
    }

    // ② 已经是压缩包：没超期就留着
    if (name.endsWith('.log.gz')) continue;

    // ③ .log 未到压缩期限：原样保留
    if (age < opts.compressDays) continue;

    // ④ 空文件没有压缩价值，直接删
    if (size === 0) {
      if (opts.dryRun) {
        console.log(`  ${tag}删除空文件 ${name}（${ageText}）`);
        deleted++;
        continue;
      }
      try {
        unlinkSync(file);
        console.log(`  删除空文件 ${name}（${ageText}）`);
        deleted++;
      } catch (e) {
        failed++;
        console.error(`  ✗ ${name}：删除失败（${e.code ?? e.message}）`);
      }
      continue;
    }

    // ⑤ 压缩
    if (opts.dryRun) {
      console.log(`  ${tag}压缩 ${name} → ${name}.gz（${ageText}，${human(size)}）`);
      compressed++;
      continue;
    }

    try {
      const r = await gzipFile(file, false);
      if (r === 'skipped') {
        skipped++;
        console.warn(
          `  ! 跳过 ${name}（${ageText}）：文件正被占用，删不掉原文件。停服后再跑一次即可。`
        );
        continue;
      }
      const gzSize = statSync(`${file}.gz`).size;
      const saved = size - gzSize;
      compressed++;
      if (saved > 0) freed += saved;
      else grew += -saved;
      console.log(
        `  压缩 ${name} → ${name}.gz（${ageText}，${human(size)} → ${human(gzSize)}）`
      );
    } catch (e) {
      failed++;
      console.error(`  ✗ ${name}：压缩失败（${e.code ?? e.message}）`);
    }
  }

  const parts = [`删除 ${deleted} 个`, `压缩 ${compressed} 个`];
  if (skipped) parts.push(`占用跳过 ${skipped} 个`);
  if (failed) parts.push(`失败 ${failed} 个`);
  console.log(`\n${tag}完成：${parts.join('，')}。`);

  if (freed || grew) {
    const net = freed - grew;
    const sign = net >= 0 ? '省下' : '多占';
    console.log(`磁盘净${sign} ${human(Math.abs(net))}。`);
  }

  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`日志滚动异常：${e?.stack ?? e}`);
  process.exitCode = 1;
});
