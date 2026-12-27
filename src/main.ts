/**
 * 入口。
 *
 * 用法：
 *   node --experimental-strip-types src/main.ts         常驻
 *   node --experimental-strip-types src/main.ts status  只看状态
 *
 * 显式签发的 nonce 探针只生成待确认群候选；群映射需运维显式调用 confirmMapping，
 * 用户映射通过 upsertUser 显式维护。
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, validateConfig } from './core/config.ts';
import { closeLog, initLog, log } from './core/log.ts';


const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
process.chdir(root);

async function main(): Promise<void> {
  const mode = process.argv[2] ?? 'run';

  const cfg = loadConfig();

  if (mode === 'status') {
    let groups = 0;
    let mappingReadable = false;
    try {
      const stored = JSON.parse(readFileSync(resolve(root, cfg.mapping.file), 'utf8'));
      groups = stored.groups && typeof stored.groups === 'object' ? Object.keys(stored.groups).length : 0;
      mappingReadable = true;
    } catch { /* 静态状态不创建或修复数据文件。 */ }
    console.log(JSON.stringify({
      mode: 'static', realtime: false,
      note: '静态本地状态，非实时；未连接通道、未初始化插件，不代表服务在线。',
      configValid: validateConfig(cfg).length === 0,
      mapping: { readable: mappingReadable, groups },
    }, null, 2));
    return;
  }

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

  const { HybridCore } = await import('./core/index.ts');
  const core = new HybridCore(cfg);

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
    let exitCode = 0;
    try {
      await core.stop();
    } catch (e) {
      log.core.error('停机失败', { error: (e as Error).message });
      exitCode = 1;
    }
    closeLog();
    process.exit(exitCode);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  log.core.info('已启动。显式签发的 nonce 探针只生成待确认群候选；群映射需运维显式调用 confirmMapping，用户映射通过 upsertUser 显式维护。');
}

main().catch((e) => {
  log.core.error('启动失败', { error: (e as Error).stack ?? String(e) });
  closeLog();
  process.exit(1);
});
