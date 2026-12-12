/**
 * 日志轮转验证。
 *
 * 轮转分支在正流程里几乎不可能触发（要真写满 5 MB），所以靠注入
 * QQH_LOG_MAX_BYTES 把限额压到几百字节，让几十次轮转在毫秒内发生。
 *
 * 覆盖四件容易写错的事：
 *   1. 真的切了（.1 出现且有内容）
 *   2. 份数封顶（MAX_BACKUPS=3，不该出现 .4）
 *   3. 重启接着算（老文件已超限时，第一行就切，而不是再攒满一个限额）
 *   4. 关掉后不再写（否则进程退出前还会往旧句柄里灌）
 */

process.env['QQH_LOG_MAX_BYTES'] = '400';

const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const { initLog, closeLog, log } = await import('../src/core/log.ts');

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-log-'));
const file = path.join(dir, 't.log');

console.log('=== 1. 真的会切 ===');
initLog({ level: 'info', file });
// 每行约 90 字节，400 字节限额约 4 行切一次
for (let i = 0; i < 120; i++) log.core.info(`第 ${i} 行 ` + 'x'.repeat(50));
check('主文件存在', fs.existsSync(file));
check('.1 已生成', fs.existsSync(`${file}.1`));
check('.1 非空', fs.existsSync(`${file}.1`) && fs.statSync(`${file}.1`).size > 0);

console.log('=== 2. 份数封顶 ===');
check('.2 已生成（滚动了两级）', fs.existsSync(`${file}.2`));
check('.3 已生成（滚动到最深一级）', fs.existsSync(`${file}.3`));
check('.4 不该存在（超过 MAX_BACKUPS=3）', !fs.existsSync(`${file}.4`));
const backups = fs.readdirSync(dir).filter((n) => n.startsWith('t.log.'));
check('备份份数正好 3 份', backups.length === 3, `实际 ${backups.length}: ${backups.join(',')}`);

console.log('=== 3. 重启接着算体量 ===');
// 造一个已经超过限额的老文件，initLog 之后第一行就该切
const file2 = path.join(dir, 'big.log');
fs.writeFileSync(file2, 'y'.repeat(1000));
initLog({ level: 'info', file: file2 });
log.core.info('这一行应该触发轮转');
log.core.info('第二行');
closeLog();
check('超限老文件第一行就切了（.1 出现）', fs.existsSync(`${file2}.1`));
check('老内容进了 .1', fs.existsSync(`${file2}.1`) && fs.statSync(`${file2}.1`).size === 1000);
const bigSize = fs.existsSync(file2) ? fs.statSync(file2).size : -1;
check('新主文件被重置为空（只有新写的行）', bigSize >= 0 && bigSize < 200, `实际 ${bigSize} 字节`);

console.log('=== 4. closeLog 后不再写 ===');
const file3 = path.join(dir, 'closed.log');
initLog({ level: 'info', file: file3 });
log.core.info('关之前写的');
const before = fs.statSync(file3).size;
closeLog();
log.core.error('关之后写的，不该进文件');
const after = fs.statSync(file3).size;
check('关闭后文件大小不变', before === after, `${before} → ${after}`);

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fail} 失败（共 ${pass + fail} 项）`);
process.exit(fail === 0 ? 0 : 1);
