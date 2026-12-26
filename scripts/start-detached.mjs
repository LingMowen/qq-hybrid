/**
 * 独立启动：脱离当前 shell 与工具进程树。
 *
 * 关键三点（在 kakake 上踩过同样的坑）：
 * 1. detached: true + unref()，父进程退出后子进程继续跑
 * 2. 路径用正斜杠或 path.resolve，反斜杠在 JS 字符串里会被转义
 * 3. stdio 全部指向文件或 ignore，绝不能继承 stdout，
 *    否则父 shell 会一直等着这个管道不返回
 */
import { spawn } from 'node:child_process';
import { openSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const logFile = resolve(root, 'logs/hybrid.log');

// 一个进程只能有一个实例在收消息。之前每跑一次这个脚本就新起一个，
// 三个实例同时连着 3001，同一条群消息被处理三次 —— 所以启动前先看 pid 文件。
const pidFile = resolve(root, 'data/hybrid.pid');
function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
let prev = null;
try {
  prev = Number(readFileSync(pidFile, 'utf8').trim());
} catch {
  prev = null;
}
if (alive(prev) && !process.argv.includes('--force')) {
  console.error(`已有实例在跑（PID ${prev}），本次不启动。确实要再加：--force`);
  process.exit(1);
}

const out = openSync(logFile, 'a');

const child = spawn(
  process.execPath,
  ['--experimental-strip-types', '--no-warnings', resolve(root, 'src/main.ts')],
  { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: root }
);

mkdirSync(dirname(pidFile), { recursive: true });
writeFileSync(pidFile, String(child.pid));
child.unref();
console.log(`已启动，PID ${child.pid}`);
console.log(`日志 ${logFile}`);
