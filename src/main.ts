/**
 * 入口。
 *
 * 用法：
 *   node --experimental-strip-types src/main.ts         常驻
 *   node --experimental-strip-types src/main.ts status  只看状态
 *
 * 先做的事只有一件：让映射自己长出来。
 * 群里说一句话，两路都能看到，映射就建立了。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, validateConfig } from './core/config.ts';
import { closeLog, initLog, log } from './core/log.ts';
import { HybridCore } from './core/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
process.chdir(root);

/** 极简 .env 读取，避免再引一个依赖。 */
function loadDotEnv(): void {
  const f = resolve(root, '.env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

async function main(): Promise<void> {
  loadDotEnv();

  const mode = process.argv[2] ?? 'run';

  const cfg = loadConfig();

  // 日志先按配置立起来，后面所有 log.* 才会遵守 level、才会进文件。
  // 放在 validateConfig 之前：配置不全时报错本身也要落在日志里。
  initLog(cfg.log);

  // ── 进程级兜底 ──
  //
  // 这是个要长期挂在群里的进程，一次意外异常就整个退出，代价比带着
  // 不完全一致的状态继续跑更高：映射学不到、消息不回、还得有人手动重启。
  //
  // 所以这里不退出，只记录。但要防刷屏：同一个错误短时间内反复出现时
  // 只打第一条和每第 100 条，否则日志会被一个循环错误瞬间灌满。
  const seen = new Map<string, number>();
  const reportFatal = (kind: string, err: unknown): void => {
    const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    const key = `${kind}:${msg.slice(0, 120)}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n === 1 || n % 100 === 0) {
      log.core.error(`${kind}（进程继续运行，累计第 ${n} 次）`, { detail: msg });
    }
  };
  process.on('unhandledRejection', (reason) => reportFatal('未捕获的 Promise 拒绝', reason));
  process.on('uncaughtException', (err) => reportFatal('未捕获的异常', err));

  const missing = validateConfig(cfg);
  if (missing.length) {
    log.core.error('配置不完整', { 缺少: missing });
    log.core.error('请检查 .env 或 config.json');
    closeLog();
    process.exit(1);
  }

  const core = new HybridCore(cfg);

  if (mode === 'status') {
    await core.start();
    // 等两路握手完成
    await sleep(6000);
    console.log(JSON.stringify(core.status(), null, 2));
    await core.stop();
    closeLog();
    process.exit(0);
  }

  // 业务钩子：先只做观测，不做转发。
  core.onMessage_((msg) => {
    const side = msg.origin === 'onebot' ? 'ONE' : 'OFF';
    const g = msg.groupId ? `群${msg.groupId}` : `openid:${msg.groupOpenid?.slice(0, 8)}…`;
    const who = msg.nickname ?? msg.userId ?? msg.userOpenid?.slice(0, 8) ?? '?';
    log.core.debug(`[${side}] ${g} ${who}: ${msg.text.slice(0, 40)}`);
  });

  await core.start();

  // 每小时打一次状态，方便长跑时确认没掉线
  const timer = setInterval(() => {
    const s = core.status();
    log.core.info('状态', {
      onebot: s.onebot,
      official: s.official,
      群数: s.groups.length,
      待配对: s.pending,
    });
  }, 3600_000);
  timer.unref();

  const shutdown = async (sig: string): Promise<void> => {
    log.core.info(`收到 ${sig}，正在退出`);
    clearInterval(timer);
    await core.stop();
    closeLog();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  log.core.info('已启动。在群里说一句话，两路都看到就会自动建立映射。');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((e) => {
  log.core.error('启动失败', { error: (e as Error).stack ?? String(e) });
  closeLog();
  process.exit(1);
});
