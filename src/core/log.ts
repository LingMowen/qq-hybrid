/**
 * 日志。
 *
 * 两个刻意的选择：
 * 1. 时间戳用**本地时间**。之前踩过用 toISOString() 打日志、排查时差 8 小时对不上时间窗的坑。
 * 2. 带来源标记 [ob] / [off] / [map] / [send]，一眼能看出是哪个通道发生的事。
 */

import fs from 'node:fs';
import type { Config } from '../types/index.ts';

type Level = Config['log']['level'];

const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let minLevel: Level = 'info';
let fileHandle: number | null = null;
let filePath: string | null = null;
let fileBytes = 0;

/**
 * 单个日志文件多大开始切。
 *
 * 默认 5 MB——够放几十万行，也够事后排查。用 QQH_LOG_MAX_BYTES 可覆盖：
 * 一是轮转分支没法靠自然写入触发（正流程要写满 5 MB），不注入限额就永远测不到；
 * 二是小机器或容器里想留更少的量时，不用改代码。
 */
const MAX_FILE_BYTES = (() => {
  const raw = Number(process.env['QQH_LOG_MAX_BYTES']);
  return Number.isFinite(raw) && raw > 0 ? raw : 5 * 1024 * 1024;
})();
/** 保留几份历史（.1 / .2 / .3）。 */
const MAX_BACKUPS = 3;

/**
 * 按大小切日志。
 *
 * 起因：框架是常驻进程，而 OneBot 掉线时每 30 秒就要重连一次，一天能刷出几千行。
 * 不切的话 hybrid.log 只增不减，最后要么撑爆磁盘，要么变得大到一个编辑器打不开。
 * 这里用「改名字」而不是「删除重开」：出问题时要能翻到历史，哪怕只留三份。
 */
function rotate(): void {
  if (fileHandle !== null) {
    try {
      fs.closeSync(fileHandle);
    } catch {
      /* ignore */
    }
    fileHandle = null;
  }
  if (!filePath) return;
  try {
    // .2 → .3、.1 → .2，最后把当前文件改成 .1；最老的一份被覆盖
    for (let i = MAX_BACKUPS - 1; i >= 1; i--) {
      const from = `${filePath}.${i}`;
      const to = `${filePath}.${i + 1}`;
      if (fs.existsSync(from)) fs.renameSync(from, to);
    }
    if (fs.existsSync(filePath)) fs.renameSync(filePath, `${filePath}.1`);
  } catch {
    // 改名失败（被占用等）不该让日志系统瘫掉，接着往后写就是
  }
  try {
    fileHandle = fs.openSync(filePath, 'a');
    fileBytes = 0;
  } catch {
    fileHandle = null;
  }
}

/** 本地时间 HH:MM:SS.mmm */
function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function write(line: string): void {
  if (fileHandle !== null && fileBytes > MAX_FILE_BYTES) rotate();
  if (fileHandle !== null) fileBytes += Buffer.byteLength(line) + 1;
  // 控制台
  process.stdout.write(line + '\n');
  // 文件（如果开了）
  if (fileHandle !== null) {
    try {
      fs.writeSync(fileHandle, line + '\n');
    } catch {
      // 日志写失败不能影响主流程
    }
  }
}

/** 初始化日志。传了 file 就同时写文件。 */
export function initLog(cfg: Config['log']): void {
  minLevel = cfg.level ?? 'info';
  if (cfg.file) {
    filePath = cfg.file;
    fileHandle = fs.openSync(cfg.file, 'a');
    try {
      // 接着老文件的体量继续算：否则重启时一个已经 4.9MB 的文件要再写满 5MB 才切
      fileBytes = fs.statSync(cfg.file).size;
    } catch {
      fileBytes = 0;
    }
  }
}

export function closeLog(): void {
  if (fileHandle !== null) {
    try {
      fs.closeSync(fileHandle);
    } catch {
      /* ignore */
    }
    fileHandle = null;
  }
  filePath = null;
  fileBytes = 0;
}

function emit(level: Level, scope: string, msg: string, extra?: unknown): void {
  if (RANK[level] < RANK[minLevel]) return;
  const tag = scope ? `[${scope}]` : '';
  const tail = extra === undefined ? '' : ' ' + safeJson(extra);
  write(`${stamp()} ${level.toUpperCase().padEnd(5)} ${tag} ${msg}${tail}`);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 按通道建 logger。 */
export interface Logger {
  debug(msg: string, extra?: unknown): void;
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
}

export function logger(scope: string): Logger {
  return {
    debug: (m, e) => emit('debug', scope, m, e),
    info: (m, e) => emit('info', scope, m, e),
    warn: (m, e) => emit('warn', scope, m, e),
    error: (m, e) => emit('error', scope, m, e),
  };
}

// 预置几个常用作用域，避免每次 new
export const log = {
  core: logger('core'),
  onebot: logger('ob'),
  official: logger('off'),
  mapping: logger('map'),
  send: logger('send'),
  route: logger('route'),
  /** 账号操作：审核申请、踢人、禁言等只有真实账号能做的动作。 */
  account: logger('acct'),
  /** 无头浏览器渲染：把 HTML 截图成 PNG。 */
  render: logger('render'),
};
