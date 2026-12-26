/**
 * 群消息内容去重。
 *
 * 这一层要守住三件事：
 * - 同一句话在窗口内只发一次（否则插件重载、连点按钮就是刷屏）
 * - 去重是**静默成功**：调用方不能因为「没发出去」再补一句「发送失败」
 * - 只管群消息：私聊是一对一的对话，重复与否不该由我们替用户判断
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MessageDispatcher } from '../src/send/dispatch.ts';
import type { SendResult } from '../src/types/index.ts';

function makeDeps() {
  const sent: string[] = [];
  const sender = {
    remainingQuota: () => ({ global: 100, perRelation: 100, daily: 100, effective: 100 }),
    async sendGroup(_g: string, text: string): Promise<SendResult> {
      sent.push(text);
      return { ok: true, messageId: `m${sent.length}` };
    },
    async sendGroupMarkdown(_g: string, md: string): Promise<SendResult> {
      sent.push(`md:${md}`);
      return { ok: true, messageId: `md${sent.length}` };
    },
    async sendPrivate(): Promise<SendResult> {
      return { ok: true, messageId: 'p1' };
    },
  };
  const onebot = {
    async sendGroup() {
      return { messageId: 'ob1' };
    },
    async sendPrivate() {
      return { messageId: 'ob2' };
    },
  };
  return { sent, sender, onebot, mapping: {} as never };
}

function build(opts: { dedupeSeconds?: number; groupPerMinute?: number } = {}) {
  const deps = makeDeps();
  const dispatcher = new MessageDispatcher({
    sender: deps.sender as never,
    onebot: deps.onebot as never,
    mapping: deps.mapping,
    fallbackEnabled: false,
    fallbackThreshold: 1,
    groupPerMinute: opts.groupPerMinute ?? 100,
    dedupeSeconds: opts.dedupeSeconds ?? 60,
  });
  return { dispatcher, sent: deps.sent };
}

test('同一句话第二次不再发，且算成功', async () => {
  const { dispatcher, sent } = build();
  const a = await dispatcher.sendGroup('g1', '今晚八点开播');
  const b = await dispatcher.sendGroup('g1', '今晚八点开播');

  assert.equal(a.ok, true);
  assert.equal(sent.length, 1, '只真的发了一次');
  assert.equal(b.ok, true, '去重是静默成功，不能让调用方以为失败');
  assert.equal(b.deduped, true, '要标出来是重复被丢');
  assert.equal(b.error, undefined, '不能带 error，否则插件会去补发');
});

test('内容不同就照发', async () => {
  const { dispatcher, sent } = build();
  await dispatcher.sendGroup('g1', 'A');
  await dispatcher.sendGroup('g1', 'B');
  assert.deepEqual(sent, ['A', 'B']);
});

test('不同群各算各的', async () => {
  const { dispatcher, sent } = build();
  await dispatcher.sendGroup('g1', '同一条');
  await dispatcher.sendGroup('g2', '同一条');
  assert.equal(sent.length, 2, '两个群都该收到');
});

test('管理员触发的也去重', async () => {
  const { dispatcher, sent } = build();
  const rc = { fromAdmin: true };
  await dispatcher.sendGroup('g1', '面板内容', rc);
  const again = await dispatcher.sendGroup('g1', '面板内容', rc);
  assert.equal(sent.length, 1, '连点两下同一个面板，第二份没意义');
  assert.equal(again.deduped, true);
});

test('窗口过了就能再发', async () => {
  const { dispatcher, sent } = build({ dedupeSeconds: 60 });
  await dispatcher.sendGroup('g1', '循环通知');
  // 直接改内部时间戳，不真的等 60 秒
  const stamps = (dispatcher as unknown as { recentTexts: Map<string, Array<{ hash: number; at: number }>> })
    .recentTexts;
  for (const list of stamps.values()) for (const it of list) it.at -= 61_000;
  await dispatcher.sendGroup('g1', '循环通知');
  assert.equal(sent.length, 2, '过了窗口允许重复发（例如每分钟报时）');
});

test('dedupeSeconds=0 关掉去重', async () => {
  const { dispatcher, sent } = build({ dedupeSeconds: 0 });
  await dispatcher.sendGroup('g1', 'X');
  await dispatcher.sendGroup('g1', 'X');
  assert.equal(sent.length, 2);
});

test('markdown 与按钮消息同样去重', async () => {
  const { dispatcher, sent } = build();
  await dispatcher.sendGroupMarkdown('g1', '**版本设置**');
  const second = await dispatcher.sendGroupMarkdown('g1', '**版本设置**');
  assert.equal(sent.length, 1, 'markdown 也要拦');
  assert.equal(second.deduped, true);
});

test('私聊不去重', async () => {
  const { dispatcher } = build();
  const a = await dispatcher.sendPrivate('openid-1', '你好');
  const b = await dispatcher.sendPrivate('openid-1', '你好');
  assert.equal(a.deduped, undefined);
  assert.equal(b.deduped, undefined, '一对一对话里重复一遍是有意义的');
});

test('去重不占每分钟名额', async () => {
  const { dispatcher, sent } = build({ groupPerMinute: 2 });
  await dispatcher.sendGroup('g1', 'A');
  await dispatcher.sendGroup('g1', 'A'); // 被去重，不该计数
  await dispatcher.sendGroup('g1', 'B');
  const third = await dispatcher.sendGroup('g1', 'C');
  assert.equal(sent.length, 2, 'A、B 发出去');
  assert.equal(third.rateLimited, true, '第三条才该撞限流，说明去重那一条没占名额');
});

test('带 allowRepeat 的消息绕过去重', async () => {
  const { dispatcher, sent } = build();
  await dispatcher.sendGroup('g1', '北京时间 15 点整', { allowRepeat: true });
  const second = await dispatcher.sendGroup('g1', '北京时间 15 点整', { allowRepeat: true });
  assert.equal(sent.length, 2, '整点报时这种固定文案要能重复发');
  assert.equal(second.ok, true);
  assert.equal(second.deduped, undefined, '不是被去重放行的');
});

test('allowRepeat 只对当条有效，不污染普通消息', async () => {
  const { dispatcher, sent } = build();
  await dispatcher.sendGroup('g1', '同一句话', { allowRepeat: true });
  const plain = await dispatcher.sendGroup('g1', '同一句话');
  assert.equal(sent.length, 1, '普通发送仍被前面那条的指纹拦住');
  assert.equal(plain.deduped, true);
});

test('allowRepeat 下仍然算限流名额', async () => {
  const { dispatcher } = build({ groupPerMinute: 2 });
  await dispatcher.sendGroup('g1', '报时', { allowRepeat: true });
  await dispatcher.sendGroup('g1', '报时', { allowRepeat: true });
  const third = await dispatcher.sendGroup('g1', '报时', { allowRepeat: true });
  assert.equal(third.rateLimited, true, '允许重复不等于允许刷屏，闸门照旧');
});

test('按钮回执（byEvent）不做内容去重', async () => {
  const { dispatcher, sent } = build();
  await dispatcher.sendGroupByEvent('g1', 'EVT-1', '已停用该插件');
  await dispatcher.sendGroupByEvent('g1', 'EVT-2', '已停用该插件');
  assert.equal(sent.length, 2, '每次点击都要有回执，吞掉就是「点了没反应」');
});
