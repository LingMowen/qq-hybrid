/**
 * 定时任务调度器测试。
 *
 * 这一层的价值全在「不该跑的时候别跑」：
 *   ① 同一分钟不能重复触发（setInterval 15 秒一跳，一分钟会跳 4 次）；
 *   ② 上一轮还没跑完不能叠一次（网络慢的任务叠起来会把进程拖死）；
 *   ③ 一个任务抛错不能连累别的任务，也不能把进程带崩；
 *   ④ cron 写错只提醒一次，不要每分钟刷屏。
 * 所以下面绝大多数断言都是「**计数**」，不是「有没有调用」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PluginScheduler } from '../src/plugin/scheduler.ts';
import type { PluginSchedule, ScheduleHost } from '../src/plugin/scheduler.ts';
import type { PluginContext } from '../src/plugin/context.ts';

function at(y: number, mo: number, d: number, h: number, mi: number, sec = 0): Date {
  return new Date(y, mo - 1, d, h, mi, sec, 0);
}

/** 收集日志，断言用。 */
function makeLog() {
  const info: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  return {
    log: {
      info: (m: string) => info.push(m),
      warn: (m: string) => warn.push(m),
      error: (m: string) => error.push(m),
    },
    info,
    warn,
    error,
  };
}

/** 造一个只带调度所需最小形状的插件。 */
function makeHost(id: string, schedules: PluginSchedule[], enabled = true): ScheduleHost {
  return {
    id,
    enabled,
    ctx: { name: id } as unknown as PluginContext,
    hooks: { plugin_schedules: () => schedules },
  };
}

/** 让 tick 里那些 `void this.runOne(...)` 落地。 */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

test('到点触发一次', async () => {
  let n = 0;
  const host = makeHost('demo', [{ name: '九点', cron: '0 9 * * *', run: () => { n += 1; } }]);
  const { log } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  await sched.tick(at(2026, 12, 12, 9, 0, 5));
  await flush();
  assert.equal(n, 1, '9:00 应该跑一次');

  await sched.tick(at(2026, 12, 12, 9, 0, 50));
  await flush();
  assert.equal(n, 1, '同一分钟内再跳一次不能重复跑');

  await sched.tick(at(2026, 12, 13, 9, 0, 3));
  await flush();
  assert.equal(n, 2, '第二天同一时刻要再跑');
});

test('没到点一次都不跑', async () => {
  let n = 0;
  const host = makeHost('demo', [{ name: '九点', cron: '0 9 * * *', run: () => { n += 1; } }]);
  const { log } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  for (const mi of [1, 30, 59]) await sched.tick(at(2026, 12, 12, 9, mi));
  await sched.tick(at(2026, 12, 12, 10, 0));
  await flush();
  assert.equal(n, 0);
});

test('停用的插件不跑', async () => {
  let n = 0;
  const host = makeHost('demo', [{ name: '每分钟', cron: '* * * * *', run: () => { n += 1; } }], false);
  const { log } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  await sched.tick(at(2026, 12, 12, 9, 0));
  await flush();
  assert.equal(n, 0, 'enabled=false 的插件不该被叫醒');
});

test('没声明 plugin_schedules 的插件被安静跳过', async () => {
  const bare: ScheduleHost = {
    id: 'bare',
    enabled: true,
    ctx: {} as unknown as PluginContext,
    hooks: {},
  };
  const { log, warn } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [bare], log });

  await sched.tick(at(2026, 12, 12, 9, 0));
  await flush();
  assert.equal(warn.length, 0, '这是常态，不该告警');
});

test('一个任务抛错不连累其他任务', async () => {
  let good = 0;
  const host = makeHost('demo', [
    { name: '坏的', cron: '* * * * *', run: () => { throw new Error('故意的'); } },
    { name: '好的', cron: '* * * * *', run: () => { good += 1; } },
  ]);
  const { log, error } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  await sched.tick(at(2026, 12, 12, 9, 0));
  await flush();
  assert.equal(good, 1, '好的任务照常执行');
  assert.equal(error.length, 1, '坏任务记一条错误日志');
  assert.match(error[0] ?? '', /故意的/);
});

test('上一次还没跑完，这一次跳过', async () => {
  let started = 0;
  const host = makeHost('demo', [
    {
      name: '慢任务',
      cron: '* * * * *',
      run: () => {
        started += 1;
        return new Promise<void>(() => {
          /* 永远不 resolve，模拟卡住的网络请求 */
        });
      },
    },
  ]);
  const { log, warn } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  await sched.tick(at(2026, 12, 12, 9, 0));
  await flush();
  await sched.tick(at(2026, 12, 12, 9, 1));
  await flush();

  assert.equal(started, 1, '卡住的任务不该被叠第二次');
  assert.ok(warn.some((w) => w.includes('上一轮还没跑完')), '并且要说一句为什么没跑');
});

test('cron 写错只提醒一次', async () => {
  const host = makeHost('demo', [{ name: '写错了', cron: '0 25 * * *', run: () => {} }]);
  const { log, warn } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  for (let mi = 0; mi < 5; mi += 1) {
    await sched.tick(at(2026, 12, 12, 9, mi));
  }
  await flush();
  assert.equal(warn.length, 1, '同一个错误不该每分钟刷一次');
  assert.match(warn[0] ?? '', /cron 不合法/);
});

test('声明不完整（缺 run）也只是提醒一次', async () => {
  const host = makeHost('demo', [
    { name: '缺 run', cron: '* * * * *' } as unknown as PluginSchedule,
  ]);
  const { log, warn } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log });

  await sched.tick(at(2026, 12, 12, 9, 0));
  await sched.tick(at(2026, 12, 12, 9, 1));
  await flush();
  assert.equal(warn.length, 1);
  assert.match(warn[0] ?? '', /声明不完整/);
});

test('plugin_schedules 自己抛错，不拖垮整轮', async () => {
  let ok = 0;
  const bad: ScheduleHost = {
    id: 'bad',
    enabled: true,
    ctx: {} as unknown as PluginContext,
    hooks: {
      plugin_schedules: () => {
        throw new Error('声明就炸了');
      },
    },
  };
  const good = makeHost('good', [{ name: '每分钟', cron: '* * * * *', run: () => { ok += 1; } }]);
  const { log } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [bad, good], log });

  await sched.tick(at(2026, 12, 12, 9, 0));
  await flush();
  assert.equal(ok, 1, '别的插件的任务照常跑');
});

test('describe 列出所有声明的任务', () => {
  const a = makeHost('a', [{ name: '整点', cron: '0 * * * *', run: () => {} }]);
  const b = makeHost('b', [{ name: '续火', cron: '0 9 * * *', run: () => {} }]);
  const { log } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [a, b], log });

  const list = sched.describe();
  assert.equal(list.length, 2);
  assert.deepEqual(
    list.map((x) => `${x.plugin}/${x.name}`),
    ['a/整点', 'b/续火']
  );
});

test('start 之后 stop 不会再 tick（防止关框架时还被拖住）', async () => {
  let n = 0;
  const host = makeHost('demo', [{ name: '每分钟', cron: '* * * * *', run: () => { n += 1; } }]);
  const { log } = makeLog();
  const sched = new PluginScheduler({ getHosts: () => [host], log, tickMs: 10 });

  sched.start();
  sched.stop();
  await new Promise<void>((r) => setTimeout(r, 30));
  assert.equal(n, 0, 'stop 之后不该再有 tick');
});
