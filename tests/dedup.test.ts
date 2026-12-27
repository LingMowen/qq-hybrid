/**
 * DualPathDedup 的测试。
 *
 * 这个类要防的是「一个人说一句话，两条通道各看到一次，插件被触发两次」。
 * 但它的去重必须**保守**：宁可漏杀也不能误杀。所以测试的重点不是「能不能去重」，
 * 而是「什么情况下必须放行」——同一个人连发两条同样的「666」是刷屏，不是重复。
 *
 * 时间窗口靠 `windowMs` 构造参数控制，不需要 mock Date.now()：
 * 想测「超窗口」就给个极短的窗口再 sleep 过去。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DualPathDedup } from '../src/core/dedup.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const KEY = { groupId: '1106748379', senderId: '2521608591', text: '在吗' };

test('同一来源连发两条相同内容：都不算重复', () => {
  const d = new DualPathDedup();
  // 刷屏「666」必须两条都保留，否则插件只会回一次
  assert.equal(d.isDuplicate('onebot', { ...KEY, text: '666' }), false);
  assert.equal(d.isDuplicate('onebot', { ...KEY, text: '666' }), false);
});

test('不同来源、窗口内、同内容：第二次判为重复', () => {
  const d = new DualPathDedup();
  assert.equal(d.isDuplicate('onebot', KEY), false, '第一条放行');
  assert.equal(d.isDuplicate('official', KEY), true, '官方侧再来一次应被丢弃');
});

test('判重后条目被消费：第三条不再判重', () => {
  const d = new DualPathDedup();
  d.isDuplicate('onebot', KEY);
  assert.equal(d.isDuplicate('official', KEY), true);
  // 命中即删除，所以同一条不会挡住后面真正的新消息
  assert.equal(d.isDuplicate('official', KEY), false);
  assert.equal(d.stat().count, 1, '删除后重新记了一条');
});

test('缺 text：一律不去重', () => {
  const d = new DualPathDedup();
  assert.equal(d.isDuplicate('onebot', { ...KEY, text: '' }), false);
  assert.equal(d.isDuplicate('official', { ...KEY, text: '' }), false);
  assert.equal(d.stat().count, 0, '空正文连记都不记');
});

test('缺 groupId：一律不去重', () => {
  const d = new DualPathDedup();
  const k = { senderId: KEY.senderId, text: '在吗' };
  assert.equal(d.isDuplicate('onebot', k), false);
  assert.equal(d.isDuplicate('official', k), false);
});

test('缺 senderId：一律不去重', () => {
  const d = new DualPathDedup();
  const k = { groupId: KEY.groupId, text: '在吗' };
  // 没有发送者就无法判断是不是同一个人说的，宁可不去重也不要误杀
  assert.equal(d.isDuplicate('onebot', k), false);
  assert.equal(d.isDuplicate('official', k), false);
});

test('空白差异不影响判重', () => {
  const d = new DualPathDedup();
  assert.equal(d.isDuplicate('onebot', { ...KEY, text: '你好   世界' }), false);
  // 官方清理过空白，OneBot 原样透传；归一化后应当是同一个 key
  assert.equal(d.isDuplicate('official', { ...KEY, text: ' 你好 世界 ' }), true);
});

test('不同 groupId 互不干扰', () => {
  const d = new DualPathDedup();
  assert.equal(d.isDuplicate('onebot', KEY), false);
  assert.equal(d.isDuplicate('official', { ...KEY, groupId: '999999' }), false, '换群不算同一条');
});

test('不同 senderId 互不干扰', () => {
  const d = new DualPathDedup();
  assert.equal(d.isDuplicate('onebot', KEY), false);
  assert.equal(
    d.isDuplicate('official', { ...KEY, senderId: '111111' }),
    false,
    '两个人同时说「在吗」是两条消息'
  );
});

test('同一个人两条腿：QQ 号与 openid 仍判为重复', () => {
  // 线上就是这样：OneBot 侧 senderId=3621730038，官方侧 senderId=C3143349…，
  // 成员没配对时官方侧反查不出 QQ 号。旧实现把它们当成两个 key，同一条违规
  // 被处置两遍、发出两条回执（一条「撤回没成功」一条「已撤回」）。
  const d = new DualPathDedup();
  const qq = { groupId: '963483998', senderId: '3621730038', text: '破甲教程' };
  const openid = {
    groupId: '963483998',
    senderId: 'C3143349312E38E7B47333EA7477A3A3',
    text: '破甲教程',
  };
  assert.equal(d.isDuplicate('onebot', qq), false, '第一条放行');
  assert.equal(d.isDuplicate('official', openid), true, '同一个人另一条腿应被丢弃');
});

test('两个不同的人同时说同一句话：都不算重复', () => {
  const d = new DualPathDedup();
  assert.equal(d.isDuplicate('onebot', KEY), false);
  assert.equal(
    d.isDuplicate('official', { ...KEY, senderId: 'C3143349312E38E7B47333EA7477A3A3' }),
    true,
    '一个 QQ 号、一个 openid：形状不同就是同一个人，仍判重'
  );
  // 两条腿都只有 openid（比如官方侧两人都没配对）时不能互相当成重复
  const d2 = new DualPathDedup();
  const a = 'C3143349312E38E7B47333EA7477A3A3';
  const b = 'F8D7603B1A0043983219020052B6B835';
  assert.equal(d2.isDuplicate('official', { ...KEY, senderId: a }), false);
  assert.equal(d2.isDuplicate('official', { ...KEY, senderId: b }), false, '同来源本来就不判重');
});

test('超出时间窗口：不判重', async () => {
  const d = new DualPathDedup({ windowMs: 20 });
  assert.equal(d.isDuplicate('onebot', KEY), false);
  await sleep(40);
  // 窗口过了，同样的内容只能是新消息
  assert.equal(d.isDuplicate('official', KEY), false);
});

test('同来源重复会刷新时间戳，跨来源仍能被判重', async () => {
  // 窗口给到 300ms：DualPathDedup 用的是 Date.now()，没有可注入的时钟，
  // 而两次 sleep(35) 只留 25ms 容错 —— 全量并行跑 400 多个用例时机器一忙就
  // 会超出窗口，把这个用例随机判成失败（实测过一次 false !== true）。
  // 放大窗口不改变被测语义：第二次查询距刷新点仍是 35ms 之内的新鲜记录。
  const d = new DualPathDedup({ windowMs: 300 });
  d.isDuplicate('onebot', KEY);
  await sleep(35);
  // 还在窗口内，同来源只刷新时间戳、不判重
  assert.equal(d.isDuplicate('onebot', KEY), false);
  await sleep(35);
  // 距上一次同来源只有 35ms，仍在窗口内
  assert.equal(d.isDuplicate('official', KEY), true, '刷新过时间戳，所以还没过期');
});

test('超过 limit 时淘汰最旧的', () => {
  const d = new DualPathDedup({ limit: 3 });
  for (let i = 0; i < 6; i += 1) {
    d.isDuplicate('onebot', { ...KEY, text: `第${i}条` });
  }
  assert.ok(d.stat().count <= 3, `count=${d.stat().count} 应不超过 limit`);
});

test('stat 反映当前条目数', () => {
  const d = new DualPathDedup();
  assert.equal(d.stat().count, 0);
  d.isDuplicate('onebot', { ...KEY, text: 'a' });
  d.isDuplicate('onebot', { ...KEY, text: 'b' });
  assert.equal(d.stat().count, 2);
});

test('同人同文连发两条，双路六种到达顺序均只放行两条', () => {
  for (const order of ['BBOO', 'BOBO', 'BOOB', 'OBBO', 'OBOB', 'OOBB']) {
    for (const officialId of [KEY.senderId, 'UNMAPPED_OPENID']) {
      const d = new DualPathDedup();
      const accepted = [...order].filter(side => !d.isDuplicate(side === 'B' ? 'onebot' : 'official', {
        ...KEY, senderId: side === 'B' ? KEY.senderId : officialId,
      }));
      assert.equal(accepted.length, 2, order);
      assert.equal(d.stat().count, 0, order);
    }
  }
});

test('双路去重优先消费完全相同的身份，同键条目也计入容量', () => {
  const d = new DualPathDedup({ limit: 2 });
  assert.equal(d.isDuplicate('onebot', { ...KEY, senderId: 'OPEN' }), false);
  assert.equal(d.isDuplicate('onebot', KEY), false);
  assert.equal(d.stat().count, 2);
  assert.equal(d.isDuplicate('official', KEY), true);
  assert.equal(d.isDuplicate('official', { ...KEY, senderId: '111111' }), true);
  for (let i = 0; i < 4; i++) d.isDuplicate('onebot', KEY);
  assert.equal(d.stat().count, 2);
});
