/**
 * OneBotAccount 调用层测试。
 *
 * 为什么单独写这一层：`account.ts` 是全项目最大的文件（51 个方法、1459 行），
 * 但在写这个文件之前**一行测试都没有**。代价是真实发生过的：
 *
 *   一次批量替换把 `call()` 方法内部那行 `this.transport.callAction(...)`
 *   也换成了 `this.call(...)`，于是它开始调用自己，形成无限递归。
 *   `tsc` 不报——类型完全合法；原有 70 项测试也全过——没有一条走到这里。
 *   这个 bug 只会在真机第一次调账号接口时以栈溢出暴露。
 *
 * 所以这里的核心断言不是「数据映射对不对」，而是：
 *   ① transport 每次方法调用只被触发一次（递归保护）
 *   ② 失败时 lastError 有记录，调用方仍能拿到 undefined / []
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OneBotAccount } from '../src/send/account.ts';
import type { ActionTransport } from '../src/send/account.ts';

interface RecordedCall {
  action: string;
  params: Record<string, unknown>;
  timeoutMs: number | undefined;
}

type Handler = (c: RecordedCall) => { ok: boolean; data?: unknown; error?: string };

/** 造一个假 transport，记录每一次调用，返回 handler 指定的结果。 */
function fakeTransport(handler: Handler): {
  transport: ActionTransport;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const transport: ActionTransport = {
    async callAction<T>(
      action: string,
      params: Record<string, unknown> = {},
      timeoutMs?: number
    ): Promise<{ ok: boolean; data?: T; error?: string }> {
      const c: RecordedCall = { action, params, timeoutMs };
      calls.push(c);
      return handler(c) as { ok: boolean; data?: T; error?: string };
    },
  };
  return { transport, calls };
}

test('账号层明确区分全群开关与逐人禁言', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true }));
  const account = new OneBotAccount(transport, { allowSend: true });
  await account.banMember('101', undefined, 600);
  await account.banMember('101', undefined, 0);
  await account.banMember('101', '222', 30);
  assert.deepEqual(calls.map(({ action, params }) => [action, params]), [
    ['set_group_whole_ban', { group_id: 101, enable: true }],
    ['set_group_whole_ban', { group_id: 101, enable: false }],
    ['set_group_ban', { group_id: 101, user_id: 222, duration: 30 }],
  ]);
});

test('账号层拒绝空白和 null 成员号，不发动作', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true }));
  const account = new OneBotAccount(transport, { allowSend: true });
  for (const id of ['', '  ', null as never]) {
    assert.equal((await account.banMember('101', id, 60)).ok, false);
  }
  assert.deepEqual(calls, []);
});

test('getLoginInfo：成功时映射成 camelCase，且 transport 只调一次', async () => {
  const { transport, calls } = fakeTransport(() => ({
    ok: true,
    data: { user_id: 3444282004, nickname: '墨小晓' },
  }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const info = await account.getLoginInfo();

  assert.deepEqual(info, { userId: '3444282004', nickname: '墨小晓' });
  // 这条是递归保护：递归时 calls 会一直增长到栈溢出
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'get_login_info');
  assert.equal(calls[0].timeoutMs, 5000);
});

test('getLoginInfo：失败时返回 undefined，并把原因记进 lastError', async () => {
  const { transport } = fakeTransport(() => ({ ok: false, error: 'OneBot 未连接' }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const info = await account.getLoginInfo();

  assert.equal(info, undefined);
  const err = account.getLastError();
  assert.ok(err, 'lastError 必须有记录');
  assert.equal(err!.action, 'get_login_info');
  assert.equal(err!.error, 'OneBot 未连接');
  assert.ok(err!.at > 0);
});

test('clearLastError：清空后回到 null', async () => {
  const { transport } = fakeTransport(() => ({ ok: false, error: 'boom' }));
  const account = new OneBotAccount(transport, { allowSend: true });

  await account.getLoginInfo();
  assert.ok(account.getLastError());

  account.clearLastError();
  assert.equal(account.getLastError(), null);
});

test('listGroups：成功时逐项走 mapGroupInfo，可选字段不丢', async () => {
  const { transport, calls } = fakeTransport(() => ({
    ok: true,
    data: [
      {
        group_id: 1106748379,
        group_name: '2',
        member_count: 3,
        max_member_count: 200,
        group_create_time: 1700000000,
      },
    ],
  }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const groups = await account.listGroups();

  assert.equal(calls.length, 1);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].groupId, '1106748379');
  assert.equal(groups[0].groupName, '2');
  assert.equal(groups[0].memberCount, 3);
  assert.equal(groups[0].maxMemberCount, 200);
  assert.equal(groups[0].groupCreateTime, 1700000000);
});

test('listGroups：失败返回空数组，但 lastError 能区分「出错」和「真的没群」', async () => {
  const { transport } = fakeTransport(() => ({ ok: false, error: '超时' }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const groups = await account.listGroups();

  // 返回值看起来和「一个群都没有」一模一样 —— 这正是需要 lastError 的原因
  assert.deepEqual(groups, []);
  const err = account.getLastError();
  assert.ok(err);
  assert.equal(err!.action, 'get_group_list');
  assert.match(err!.error, /超时/);
});

test('getStatus：online 与 good 是两个独立维度，不能互相推断', async () => {
  const { transport } = fakeTransport(() => ({
    ok: true,
    data: { online: true, good: false, time: 1234 },
  }));
  const account = new OneBotAccount(transport, { allowSend: true });

  const st = await account.getStatus();

  assert.deepEqual(st, { online: true, good: false, uptimeSec: 1234 });
});

test('连续调多个方法时，transport 调用次数等于方法调用次数（无递归放大）', async () => {
  const { transport, calls } = fakeTransport((c) => {
    if (c.action === 'get_login_info') return { ok: true, data: { user_id: 1, nickname: 'x' } };
    if (c.action === 'get_group_list') return { ok: true, data: [] };
    return { ok: true, data: {} };
  });
  const account = new OneBotAccount(transport, { allowSend: true });

  await account.getLoginInfo();
  await account.listGroups();
  await account.getStatus();

  assert.equal(calls.length, 3, `期望 3 次，实际 ${calls.length} 次`);
  assert.deepEqual(
    calls.map((c) => c.action),
    ['get_login_info', 'get_group_list', 'get_status']
  );
});

test('参数原样透传给 transport，不做改写', async () => {
  const { transport, calls } = fakeTransport(() => ({ ok: true, data: { group_id: 1, group_name: 'g' } }));
  const account = new OneBotAccount(transport, { allowSend: true });

  await account.getGroupInfo('1106748379');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'get_group_info');
  // group_id 必须转成数字，协议端不认字符串
  assert.deepEqual(calls[0].params, { group_id: 1106748379 });
});
