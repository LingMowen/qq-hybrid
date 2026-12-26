/**
 * 插件离线演练的独立入口：逐个子进程运行，任一失败则整体失败。
 *
 * 运行：node scripts/run-offline-tests.mjs
 * 每个脚本最多运行 30 秒，直接继承终端输出，不启动框架或真实消息通道。
 * 不包含 scripts/test-fetch-chain.mjs、scripts/test-card-render.mjs（需要真实抓取），
 * 也不包含 scripts/e2e-card.ts（需要 Chrome）；它们不属于离线演练。
 * 既有 npm test 仍由 scripts/run-tests.mjs 负责。
 */
import { statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const timeoutMs = 30_000;
const scripts = [
  'plugins/admin-review/dry-run.mjs',
  'plugins/command-panel/dry-run.mjs',
  'plugins/group-admin/dry-run.mjs',
  'plugins/settings-center/dry-run.mjs',
  'plugins/version-monitor/dry-run.mjs',
  'plugins/word-filter/dry-run.mjs',
  'plugins/audit-regression.mjs',
];

console.log(`\n=== 插件离线演练（${scripts.length} 个脚本，每个限时 ${timeoutMs / 1000} 秒）===`);
console.log('未包含：test-fetch-chain.mjs、test-card-render.mjs（真实抓取）；e2e-card.ts（Chrome）。');

let passed = 0;
const failed = [];
for (const script of scripts) {
  console.log(`\n── ${script}`);
  let reason;
  try {
    if (!statSync(join(root, script)).isFile()) {
      reason = '路径不是文件';
    } else {
      const result = spawnSync(process.execPath, [script], {
        cwd: root,
        stdio: 'inherit',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
      });
      if (result.error) {
        reason = result.error.code === 'ETIMEDOUT'
          ? `超过 ${timeoutMs / 1000} 秒，已终止`
          : `启动失败：${result.error.message}`;
      } else if (result.signal) {
        reason = `被信号 ${result.signal} 终止`;
      } else if (result.status !== 0) {
        reason = `退出码 ${result.status ?? '未知'}`;
      }
    }
  } catch (error) {
    reason = error.code === 'ENOENT' ? '脚本缺失' : error.message;
  }

  if (reason !== undefined) {
    failed.push({ script, reason });
    console.error(`✗ ${script}：${reason}`);
  } else {
    passed += 1;
    console.log(`✓ ${script}`);
  }
}

if (failed.length > 0) {
  console.error(`\n离线演练失败：${passed}/${scripts.length} 个通过，${failed.length} 个失败：`);
  for (const { script, reason } of failed) console.error(`  - ${script}：${reason}`);
  process.exit(1);
}

console.log(`\n离线演练全部通过：${passed}/${scripts.length} 个脚本。`);
