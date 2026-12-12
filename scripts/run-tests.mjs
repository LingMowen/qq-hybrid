/**
 * 跑全量测试，分两段。
 *
 * 为什么不用 `--test tests/*.test.ts`：npm 在 Windows 上通过 cmd.exe 执行脚本，
 * cmd 不展开通配符，星号会原样传给 node 变成「找不到文件 tests/*.test.ts」。
 * 所以用这个脚本枚举文件名再交给 node。
 *
 * 为什么分两段：
 *   `tests/` 用的是 node:test（`test()` + assert），能并行、输出统一。
 *   `scripts/test-*.ts` 是更早期写的自查脚本，自带 `check()` 和计数器，
 *   靠 exit code 表达成败 —— 它们本来就能跑，没必要为了统一风格重写一遍
 *   （重写一遍既有改错的风险，又会丢掉它们特意写下的中文断言名）。
 *   但之前它们**从来没进过 `npm test`**，只能靠人记得手动跑，等于没有保护。
 *   所以这里把它们一起跑起来，任一失败整体失败。
 */
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── 第一段：node:test ──────────────────────────────────────────
const unitFiles = readdirSync(join(root, 'tests'))
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => join('tests', f));

if (unitFiles.length === 0) {
  console.error('tests/ 下没有 *.test.ts');
  process.exit(1);
}

console.log(`\n=== 第一段：node:test（${unitFiles.length} 个文件）===\n`);
const unit = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--no-warnings', '--test', ...unitFiles],
  { cwd: root, stdio: 'inherit' }
);
if (unit.status !== 0) {
  console.error('\n第一段失败，不再跑第二段。');
  process.exit(unit.status ?? 1);
}

// ── 第二段：scripts/test-*.ts 自查脚本 ─────────────────────────
const legacyFiles = readdirSync(join(root, 'scripts'))
  .filter((f) => /^test-.*\.ts$/.test(f))
  .sort();

console.log(`\n=== 第二段：自查脚本（${legacyFiles.length} 个）===\n`);

const failed = [];
for (const f of legacyFiles) {
  const r = spawnSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', join('scripts', f)],
    { cwd: root, stdio: 'inherit' }
  );
  if (r.status !== 0) {
    failed.push(f);
    console.error(`✗ ${f} 失败（exit=${r.status}）`);
  } else {
    console.log(`✓ ${f}`);
  }
}

console.log('');
if (failed.length > 0) {
  console.error(`第二段 ${failed.length}/${legacyFiles.length} 个脚本失败：`);
  for (const f of failed) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`全部通过：第一段 ${unitFiles.length} 个文件 + 第二段 ${legacyFiles.length} 个脚本`);
