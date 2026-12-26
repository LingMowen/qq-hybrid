/**
 * `onebot.allowSend` 的边界测试。
 *
 * 这个开关的语义只有一句话：**可以操作，但不能开口**。
 * 所以断言必须成对出现——发送被挡下，撤回/禁言/@全体查询照常。
 * 只测前者的话，以后有人顺手把 check 挪进领域类，操作能力会被一起砍掉，
 * 而测试仍然绿。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OneBotAccount, ONEBOT_SEND_DISABLED } from '../src/send/account.ts';
import type { ActionTransport } from '../src/send/account.ts';

interface RecordedCall {
  action: string;
  params: Record<string, unknown>;
}

type Handler = (c: RecordedCall) => { ok: boolean; data?: unknown; error?: string };

function fakeTransport(handler: Handler): { transport: ActionTransport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const transport: ActionTransport = {
    async callAction<T>(
      action: string,
      params: Record<string, unknown> = {}
    ): Promise<{ ok: boolean; data?: T; error?: string }> {
      const c: RecordedCall = { action, params };
      calls.push(c);
      return handler(c) as { ok: boolean; data?: T; error?: string };
    },
  };
  return { transport, calls };
}

test('默认不发消息：三个发送接口全部拒绝，且完全不碰协议端', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true }));
  const account = new OneBotAccount(transport);

  const results = [
    await account.sendGroupMsg('101', 'hi'),
    await account.sendMsg('999', 'hi'),
    await account.sendPrivate('999', 'hi'),
  ];

  for (const r of results) {
    assert.equal(r.ok, false);
    assert.equal(r.error, ONEBOT_SEND_DISABLED, '错误文案要指到 config.json 的 allowSend');
  }
  assert.deepEqual(calls, [], '挡下来就不该再走一次协议端往返');
});

test('关闭时含 @ 段的消息段照常发出：@全体、入群欢迎走这条', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true, data: { message_id: 3 } }));
  const account = new OneBotAccount(transport);

  const segments = [
    { type: 'at', data: { qq: 'all' } },
    { type: 'text', data: { text: ' 今晚维护' } },
  ];
  const r = await account.sendGroupMsg('101', segments);

  assert.equal(r.ok, true, '@全体 属于操作，不该被发送开关挡下');
  assert.equal(calls[0].action, 'send_group_msg');
});

test('关闭时纯 text 段仍算聊天，照样拦下', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true }));
  const account = new OneBotAccount(transport);

  const r = await account.sendGroupMsg('101', [{ type: 'text', data: { text: '随口一句' } }]);

  assert.equal(r.ok, false);
  assert.equal(r.error, ONEBOT_SEND_DISABLED);
  assert.deepEqual(calls, [], '没有 at 段就不是操作');
});

test('默认不发送不影响操作：撤回、禁言、全群禁言、@全体余量、群资料照常', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true }));
  const account = new OneBotAccount(transport);

  await account.deleteMsg('42');
  await account.banMember('101', '222', 60);
  await account.setGroupWholeBan('101', true);
  await account.getGroupAtAllRemain('101');
  await account.getGroupInfo('101');

  assert.deepEqual(
    calls.map((c) => c.action),
    ['delete_msg', 'set_group_ban', 'set_group_whole_ban', 'get_group_at_all_remain', 'get_group_info'],
    '这五个都必须真的打到协议端'
  );
});

test('显式打开后发送恢复，且报文参数不变', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true, data: { message_id: 7 } }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const r = await account.sendPrivate('999', 'hi');
  assert.equal(r.ok, true);
  assert.equal(r.messageId, '7');
  assert.deepEqual(calls, [{ action: 'send_private_msg', params: { user_id: 999, message: 'hi' } }]);
});

test('打开后群消息仍按群号发，消息段数组原样透传', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true, data: { message_id: 11 } }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const segments = [{ type: 'at', data: { qq: 'all' } }, { type: 'text', data: { text: ' 全体注意' } }];
  const r = await account.sendGroupMsg('101', segments);

  assert.equal(r.ok, true);
  assert.equal(calls[0].action, 'send_group_msg');
  assert.deepEqual((calls[0].params as { message: unknown }).message, segments);
});
