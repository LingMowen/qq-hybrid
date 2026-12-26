/**
 * 回退逻辑的测试。
 *
 * 这一层最怕两种错：
 * - 该回退却不回退：消息发不出去，用户看不到。
 * - 不该回退却回退：白白消耗另一条通道的额度，还把「内容违规」这种真问题
 *   伪装成成功，以后查不出来。
 *
 * 所以测试重点在「边界」而不是「能不能发」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MessageDispatcher, shouldFallback } from '../src/send/dispatch.ts';
import type { SendResult } from '../src/types/index.ts';

// ---------- 假的依赖 ----------

function makeSender(queue: SendResult[], remaining = 100) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const sender = {
    calls,
    remainingQuota: (_rel: string) => ({ global: remaining, perRelation: remaining, daily: remaining, effective: remaining }),
    async sendGroup(...args: unknown[]): Promise<SendResult> {
      calls.push({ method: 'sendGroup', args });
      return queue.shift() ?? { ok: true, messageId: 'fallback-ok' };
    },
    async sendPrivate(...args: unknown[]): Promise<SendResult> {
      calls.push({ method: 'sendPrivate', args });
      return queue.shift() ?? { ok: true, messageId: 'fallback-ok' };
    },
  };
  return sender;
}

function makeOnebot(behaviour: 'ok' | 'throw' = 'ok') {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const bot = {
    calls,
    async sendGroup(...args: unknown[]) {
      calls.push({ method: 'sendGroup', args });
      if (behaviour === 'throw') throw new Error('onebot 断开');
      return { messageId: 'ob-1' };
    },
    async sendPrivate(...args: unknown[]) {
      calls.push({ method: 'sendPrivate', args });
      if (behaviour === 'throw') throw new Error('onebot 断开');
      return { messageId: 'ob-2' };
    },
  };
  return bot;
}

function makeMapping(withUser?: { user_id: string }) {
  return {
    userByOpenid: (_openid: string) => withUser,
  } as never;
}

// ---------- shouldFallback：边界判定 ----------

test('成功不回退', () => {
  assert.equal(shouldFallback({ ok: true }), false);
});

test('映射缺失要回退（OneBot 只要群号就能发）', () => {
  assert.equal(shouldFallback({ ok: false, rejectedByMapping: true, error: '群 1 无映射' }), true);
});

test('配额类错误码都回退', () => {
  for (const code of [40034100, 40034105, 40034128, 40034103]) {
    assert.equal(shouldFallback({ ok: false, error: `HTTP 429: ${code} 超过限制` }), true, `${code}`);
  }
});

test('我们自己拦的「配额不足」也回退', () => {
  assert.equal(shouldFallback({ ok: false, error: '配额不足' }), true);
});

test('内容类错误不回退——换条路一样失败', () => {
  const contentErrors = [
    'HTTP 400: 40054010 不允许发送 URL',
    'HTTP 400: 40034004 富媒体转存失败',
    'HTTP 400: 11253 应用无接口访问权限',
    'HTTP 500: 50055001 平台异常',
  ];
  for (const e of contentErrors) {
    assert.equal(shouldFallback({ ok: false, error: e }), false, e);
  }
});

test('完全没有错误码时保守不回退', () => {
  assert.equal(shouldFallback({ ok: false, error: '未知异常' }), false);
  assert.equal(shouldFallback({ ok: false }), false);
});

// ---------- 群消息回退 ----------

test('官方成功就只用官方，不碰 OneBot', async () => {
  const sender = makeSender([{ ok: true, messageId: 'of-1' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({ sender: sender as never, onebot: bot as never, mapping: makeMapping() });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'official');
  assert.deepEqual(r.attempts, ['official']);
  assert.equal(bot.calls.length, 0, '不该动 OneBot');
});

test('官方报频控就回退到 OneBot，且标明 via', async () => {
  const sender = makeSender([{ ok: false, error: 'HTTP 429: 40034100 超过频控限制' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping(), fallbackEnabled: true,
  });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'onebot', '必须标明是 QQ 号发的');
  assert.equal(r.messageId, 'ob-1');
  assert.deepEqual(r.attempts, ['official', 'onebot']);
  assert.equal(bot.calls.length, 1);
  // 关键：回退时用的是群号，不是 openid
  assert.equal(bot.calls[0].args[0], '123');
});

test('官方报内容违规时不回退，直接返回失败', async () => {
  const sender = makeSender([{ ok: false, error: 'HTTP 400: 40054010 不允许发送 URL' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({ sender: sender as never, onebot: bot as never, mapping: makeMapping() });

  const r = await d.sendGroup('123', 'http://x.com');
  assert.equal(r.ok, false);
  assert.equal(r.via, 'official');
  assert.equal(bot.calls.length, 0, '不该浪费 OneBot 额度');
});

test('额度见底时即使失败原因不明也回退', async () => {
  // remaining=0，shouldFallback 会说 false（没错误码），但 lowQuota 该压过它
  const sender = makeSender([{ ok: false, error: '未知异常' }], 0);
  const bot = makeOnebot();
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping(), fallbackEnabled: true,
  });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'onebot', '额度没了就该走 QQ 号');
});

test('关掉回退就只用官方通道', async () => {
  const sender = makeSender([{ ok: false, error: '40034100' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping(), fallbackEnabled: false,
  });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, false);
  assert.equal(bot.calls.length, 0);
});

test('两条路都失败时错误里两条都写清楚', async () => {
  const sender = makeSender([{ ok: false, error: '40034100 频控' }]);
  const bot = makeOnebot('throw');
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping(), fallbackEnabled: true,
  });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, false);
  assert.ok(String(r.error).includes('官方'), '要写官方那条的错');
  assert.ok(String(r.error).includes('QQ号'), '也要写 QQ 号那条的错');
});

test('映射缺失会回退，因为 OneBot 只要有群号', async () => {
  const sender = makeSender([{ ok: false, rejectedByMapping: true, error: '群 123 无映射' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping(), fallbackEnabled: true,
  });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'onebot');
});

// ---------- 私聊回退 ----------

test('私聊有映射时能回退到 QQ 号', async () => {
  const sender = makeSender([{ ok: false, error: '40034105 无主动消息权限' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping({ user_id: '999' }), fallbackEnabled: true,
  });

  const r = await d.sendPrivate('OPENID_X', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.via, 'onebot');
  assert.equal(bot.calls[0].args[0], '999', '要用 QQ 号发，不是 openid');
});

test('私聊没有映射就不回退，并说明原因', async () => {
  const sender = makeSender([{ ok: false, error: '40034105 无主动消息权限' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({
    sender: sender as never, onebot: bot as never, mapping: makeMapping(undefined), fallbackEnabled: true,
  });

  const r = await d.sendPrivate('OPENID_X', 'hi');
  assert.equal(r.ok, false);
  assert.equal(bot.calls.length, 0, '不知道该发给谁，不能瞎发');
  assert.ok(String(r.error).includes('无法回退'), '要说明是因为没映射');
});

test('默认不开回退：官方失败就失败，不顶用户的 QQ 号发言', async () => {
  const sender = makeSender([{ ok: false, error: '40034100' }]);
  const bot = makeOnebot();
  const d = new MessageDispatcher({ sender: sender as never, onebot: bot as never, mapping: makeMapping() });

  const r = await d.sendGroup('123', 'hi');
  assert.equal(r.ok, false);
  assert.equal(r.via, 'official');
  assert.equal(bot.calls.length, 0, '默认不能拿用户自己的号发言');
});
