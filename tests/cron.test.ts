/**
 * cron 解析测试。
 *
 * 这块代码的风险不是「不工作」，而是「**悄悄**按错的时间跑」：
 * 写 `0 25 * * *` 的人以为自己定了每天 25 点，如果解析器返回 null 而调用方
 * 又不看返回值，任务就永远不跑且没人知道。所以这里重点断言两件事：
 *   ① 合法写法都要按预期命中（分钟级、区间、步长、列表、周日的 0/7）；
 *   ② 非法写法必须返回 null，不许猜。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseCron, explainCron } from '../src/plugin/cron.ts';

/** 造一个本地时间点（cron 判定用本地时钟，和群里看到的「整点」一致）。 */
function at(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

function hit(expr: string, date: Date): boolean {
  const m = parseCron(expr);
  assert.ok(m, `表达式应该合法：${expr}`);
  return m(date);
}

test('每分钟都命中', () => {
  assert.equal(hit('* * * * *', at(2026, 12, 12, 0, 0)), true);
  assert.equal(hit('* * * * *', at(2026, 12, 12, 13, 47)), true);
});

test('固定分钟与小时', () => {
  assert.equal(hit('0 9 * * *', at(2026, 12, 12, 9, 0)), true);
  assert.equal(hit('0 9 * * *', at(2026, 12, 12, 9, 1)), false);
  assert.equal(hit('0 9 * * *', at(2026, 12, 12, 10, 0)), false);
});

test('步长：每 15 分钟', () => {
  for (const mi of [0, 15, 30, 45]) {
    assert.equal(hit('*/15 * * * *', at(2026, 12, 12, 7, mi)), true, `${mi} 分该命中`);
  }
  for (const mi of [1, 14, 29, 46]) {
    assert.equal(hit('*/15 * * * *', at(2026, 12, 12, 7, mi)), false, `${mi} 分不该命中`);
  }
});

test('区间：1 到 5 分', () => {
  assert.equal(hit('1-5 * * * *', at(2026, 12, 12, 7, 3)), true);
  assert.equal(hit('1-5 * * * *', at(2026, 12, 12, 7, 0)), false);
  assert.equal(hit('1-5 * * * *', at(2026, 12, 12, 7, 6)), false);
});

test('区间带步长：1-5/2 = 1,3,5', () => {
  for (const mi of [1, 3, 5]) {
    assert.equal(hit('1-5/2 * * * *', at(2026, 12, 12, 7, mi)), true, `${mi} 该命中`);
  }
  for (const mi of [0, 2, 4, 6]) {
    assert.equal(hit('1-5/2 * * * *', at(2026, 12, 12, 7, mi)), false, `${mi} 不该命中`);
  }
});

test('列表：1,3,5', () => {
  assert.equal(hit('1,3,5 * * * *', at(2026, 12, 12, 7, 3)), true);
  assert.equal(hit('1,3,5 * * * *', at(2026, 12, 12, 7, 4)), false);
});

test('「从 5 开始每 10」= 5,15,25,35,45,55', () => {
  assert.equal(hit('5/10 * * * *', at(2026, 12, 12, 7, 5)), true);
  assert.equal(hit('5/10 * * * *', at(2026, 12, 12, 7, 15)), true);
  assert.equal(hit('5/10 * * * *', at(2026, 12, 12, 7, 55)), true);
  assert.equal(hit('5/10 * * * *', at(2026, 12, 12, 7, 10)), false);
});

test('月份与日期', () => {
  assert.equal(hit('0 0 1 1 *', at(2026, 1, 1, 0, 0)), true);
  assert.equal(hit('0 0 1 1 *', at(2026, 2, 1, 0, 0)), false);
  assert.equal(hit('0 0 1 1 *', at(2026, 1, 2, 0, 0)), false);
});

test('周日：0 和 7 都认', () => {
  // 2026-12-13 是周日
  assert.equal(hit('0 9 * * 0', at(2026, 12, 13, 9, 0)), true);
  assert.equal(hit('0 9 * * 7', at(2026, 12, 13, 9, 0)), true);
  // 2026-12-14 是周一
  assert.equal(hit('0 9 * * 0', at(2026, 12, 14, 9, 0)), false);
});

test('日和周一紧一松：两者都写时任一命中就算', () => {
  // 「每月 1 号 或 每周一」的 0 点
  assert.equal(hit('0 0 1 * 1', at(2026, 12, 1, 0, 0)), true, '1 号（周二）该命中');
  assert.equal(hit('0 0 1 * 1', at(2026, 12, 7, 0, 0)), true, '周一该命中');
  assert.equal(hit('0 0 1 * 1', at(2026, 12, 8, 0, 0)), false, '既不是 1 号也不是周一');
});

test('日或周写成 * 时按「同时满足」处理', () => {
  assert.equal(hit('0 0 * * 1', at(2026, 12, 7, 0, 0)), true, '周一命中');
  assert.equal(hit('0 0 * * 1', at(2026, 12, 8, 0, 0)), false, '周二不命中');
});

test('非法表达式一律返回 null（不猜）', () => {
  const bad = [
    '',
    '* * * *',           // 只有 4 段
    '* * * * * *',       // 6 段
    '0 25 * * *',        // 小时越界
    '60 * * * *',        // 分钟越界
    '0 0 0 * *',         // 日不能是 0
    '0 0 * 13 *',        // 月不能是 13
    '0 0 * * 8',         // 周不能是 8
    '*/0 * * * *',       // 步长不能是 0
    'abc * * * *',
    '0 9 * * 一',        // 中文周几不支持
    '@daily',            // 别名不支持
    '5-1 * * * *',       // 区间反了
  ];
  for (const expr of bad) {
    assert.equal(parseCron(expr), null, `应该判为非法：${JSON.stringify(expr)}`);
  }
});

test('同一表达式返回同一个函数（编译结果被缓存）', () => {
  const a = parseCron('0 9 * * *');
  const b = parseCron('0  9  *  *  *'); // 多余空白会被归一
  assert.equal(a, b, '空白差异应命中同一条缓存');
  assert.ok(a);
  assert.equal(a(at(2026, 12, 12, 9, 0)), true);
});

test('explainCron 给的是人话', () => {
  assert.match(explainCron('0 9 * * *'), /合法/);
  assert.match(explainCron('0 9 * *'), /不是合法的 5 段/);
});
