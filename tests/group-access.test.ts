import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupAccess, guardGroupActions } from '../src/route/group-access.ts';
import { MessageDispatcher } from '../src/send/dispatch.ts';
import { OfficialSender } from '../src/send/official.ts';
import { createModeration } from '../src/plugin/moderation.ts';
import { HybridCore } from '../src/core/index.ts';
import { EchoSuppressor } from '../src/core/echo.ts';
import { DualPathDedup } from '../src/core/dedup.ts';
import type { MappingStore } from '../src/route/mapping.ts';
import type { ActionTransport } from '../src/send/account/types.ts';
import type { UnifiedMessage } from '../src/types/index.ts';

const A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const links = [
  { group_id: '101', group_openid: A, capability: 'L1' },
  { group_id: '202', group_openid: B, capability: 'L1' },
];
function mapping() {
  return {
    byGroupId: (id: string) => links.find((g) => g.group_id === id),
    byOpenid: (id: string) => links.find((g) => g.group_openid === id),
    userByOpenid: () => undefined,
    feed: () => undefined,
    pendingStat: () => ({ count: 0 }),
  } as unknown as MappingStore;
}

test('旧映射启动需查询；只有QQ账号的群停用，其他群正常', async () => {
  const calls: string[] = [];
  const access = new GroupAccess(mapping(), async (oid) => { calls.push(oid); return oid === B; });
  assert.equal(await access.allows('101'), false);
  assert.equal(await access.allows('202'), true);
  assert.equal(await access.allows('303'), false);
  assert.deepEqual(calls, [A, B]);
  assert.equal(await access.allows('202'), true);
  assert.equal(calls.length, 2, '同群短时间重用查询');
});

test('收到官方群消息即确认为在群，退群立即暂停，重新加入恢复', async () => {
  let probes = 0;
  const access = new GroupAccess(mapping(), async () => { probes++; return false; });
  access.observe(A, true);
  assert.equal(await access.allows('101'), true);
  access.observe(A, false);
  assert.equal(await access.allows('101'), false);
  access.observe(A, true);
  assert.equal(await access.allows(A), true);
  assert.equal(probes, 0);
});

test('并发首次查询只发一次，查询中退群以事件为准', async () => {
  let finish!: (value: boolean) => void;
  let probes = 0;
  const access = new GroupAccess(mapping(), () => { probes++; return new Promise((r) => { finish = r; }); });
  const first = access.allows('101');
  const second = access.allows(A);
  access.observe(A, false);
  finish(true);
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(probes, 1);
});

test('查询失败不启用未知群，过期后允许重试', async () => {
  const access = new GroupAccess(mapping(), async () => { throw new Error('离线'); });
  assert.equal(await access.allows('101'), false);
  const states = (access as any).states;
  states.get(A).expires = 0;
  access.observe(B, true);
  assert.equal(await access.allows('202'), true);
  assert.equal(await access.allows('101'), false);
});

test('查询故障保留已确认在群关系，明确退群保持停用', async () => {
  let failByThrow = false;
  const access = new GroupAccess(mapping(), async () => {
    if (failByThrow) throw new Error('网络故障');
    return undefined;
  });
  const expire = () => { (access as any).states.get(A).expires = 0; };
  access.observe(A, true);
  expire();
  assert.equal(await access.allows('101'), true);
  failByThrow = true;
  expire();
  assert.equal(await access.allows('101'), true);
  access.observe(A, false);
  expire();
  assert.equal(await access.allows('101'), false);
  assert.equal(await access.allows('202'), false, '未知群不能因网络故障被启用');
});

test('消息缺少群标识或类型时，不能放行撤回与精华操作', async () => {
  const access = new GroupAccess(mapping(), async () => true);
  const calls: string[] = [];
  const guarded = guardGroupActions({ async callAction(action: string, params: Record<string, unknown>) {
    calls.push(action);
    return action === 'get_msg'
      ? { ok: true, data: params.message_id === 'unknown' ? {} : { message_type: 'group' } }
      : { ok: true };
  } } as ActionTransport, access);
  for (const id of ['unknown', 'missing-group']) {
    for (const action of ['get_msg', 'delete_msg', 'set_essence_msg', 'delete_essence_msg']) {
      assert.equal((await guarded.callAction(action, { message_id: id })).ok, false);
    }
  }
  assert.deepEqual(calls, Array(8).fill('get_msg'));
});

test('账号群管发送均拦截，私聊/好友操作正常；群列表与待审仅暴露启用群', async () => {
  const access = new GroupAccess(mapping(), async (oid) => oid === B);
  const calls: string[] = [];
  const transport = { async callAction(action: string) {
    calls.push(action);
    if (action === 'get_group_list') return { ok: true, data: [{ group_id: 101 }, { group_id: 202 }] };
    if (action === 'get_group_system_msg') return { ok: true, data: [
      { group_id: 101, flag: 'inactive-flag' }, { group_id: 202, flag: 'active-flag' },
    ] };
    return { ok: true, data: {} };
  } } as ActionTransport;
  const guarded = guardGroupActions(transport, access);
  for (const action of ['send_group_msg', 'set_group_ban', 'set_group_kick', 'get_group_member_info']) {
    assert.equal((await guarded.callAction(action, { group_id: 101 })).ok, false);
  }
  assert.deepEqual(calls, []);
  assert.equal((await guarded.callAction('send_private_msg', { user_id: 1 })).ok, true);
  assert.equal((await guarded.callAction('set_friend_add_request', { flag: 'friend' })).ok, true);
  assert.deepEqual((await guarded.callAction('get_group_list')).data, [{ group_id: 202 }]);
  assert.deepEqual((await guarded.callAction('get_group_system_msg')).data, [{ group_id: 202, flag: 'active-flag' }]);
  assert.equal((await guarded.callAction('set_group_add_request', { flag: 'inactive-flag' })).ok, false);
  assert.equal((await guarded.callAction('set_group_add_request', { flag: 'unknown-flag' })).ok, false);
  assert.equal((await guarded.callAction('set_group_add_request', { flag: 'active-flag' })).ok, true);
});

test('仅有message_id的撤回和精华操作不能绕过；私聊撤回保留', async () => {
  const access = new GroupAccess(mapping(), async () => false);
  const calls: string[] = [];
  const transport = { async callAction(action: string, params: Record<string, unknown>) {
    calls.push(action);
    return action === 'get_msg'
      ? { ok: true, data: params.message_id === 'private' ? { message_type: 'private' } : { message_type: 'group', group_id: 101 } }
      : { ok: true };
  } } as ActionTransport;
  const guarded = guardGroupActions(transport, access);
  for (const action of ['delete_msg', 'set_essence_msg', 'delete_essence_msg', 'get_msg']) {
    assert.equal((await guarded.callAction(action, { message_id: 'group' })).ok, false);
  }
  assert.deepEqual(calls, ['get_msg', 'get_msg', 'get_msg', 'get_msg']);
  assert.equal((await guarded.callAction('delete_msg', { message_id: 'private' })).ok, true);
  const moderation = createModeration({
    groupAllowed: (key: string) => access.allows(key),
    account: { deleteMsg: async () => ({ ok: true }) },
    onebotOnline: () => true, openidOf: () => undefined,
  } as any);
  assert.equal((await moderation.recall({ origin: 'onebot', messageId: 'private' })).ok, true);
});

function dispatcher(access: GroupAccess, onOfficial: () => Promise<any>, calls: string[]) {
  return new MessageDispatcher({
    groupAllowed: (key: string) => access.allows(key), mapping: mapping(),
    sender: {
      sendGroup: onOfficial,
      sendGroupMarkdown: async () => { calls.push('markdown'); return { ok: true }; },
      remainingQuota: () => ({ effective: 0 }),
    } as any,
    onebot: { sendGroup: async () => { calls.push('onebot'); return { messageId: '1' }; } } as any,
    fallbackEnabled: true,
  });
}

test('暂停群所有文本/按钮路径均不发送，管理员豁免也不能绕过', async () => {
  const access = new GroupAccess(mapping(), async () => false);
  const calls: string[] = [];
  const d = dispatcher(access, async () => { calls.push('official'); return { ok: true }; }, calls);
  const reply = { fromAdmin: true, allowRepeat: true };
  assert.equal((await d.sendGroup('101', 'text', reply)).ok, false);
  assert.equal((await d.sendGroupWithKeyboard('101', 'text', { content: { rows: [] } }, reply)).ok, false);
  assert.equal((await d.sendGroupMarkdown('101', 'md', undefined, reply)).ok, false);
  assert.equal((await d.sendGroupByEvent('101', 'event', 'text')).ok, false);
  assert.deepEqual(calls, []);
});

test('官方群发送期间退群，不允许回退QQ号；其他群继续发送', async () => {
  const access = new GroupAccess(mapping(), async () => true);
  const calls: string[] = [];
  const d = dispatcher(access, async () => { access.observe(A, false); return { ok: false, error: '配额不足' }; }, calls);
  assert.equal((await d.sendGroup('101', 'text')).ok, false);
  assert.deepEqual(calls, []);
  assert.equal((await d.sendGroup('202', 'text')).ok, true);
  assert.deepEqual(calls, ['onebot']);
});

test('官方直连、图片上传、撤回与踢人出口都不能绕过门禁', async () => {
  let authCalls = 0;
  const sender = new OfficialSender({
    groupAllowed: async () => false,
    tokens: { authHeader: async () => { authCalls++; throw new Error('不应发请求'); } } as any,
    mapping: mapping(),
  });
  assert.equal((await sender.sendGroup('101', 'text')).ok, false);
  assert.equal((await sender.sendGroupMarkdown('101', 'md')).ok, false);
  assert.equal((await sender.sendGroupMedia('101', 'https://example.org/a.png')).ok, false);
  assert.equal((await sender.sendGroupMediaLocal('101', new Uint8Array([1]), 'a.png')).ok, false);
  assert.equal((await sender.removeMembers(A, [B])).ok, false);
  assert.equal((await sender.recallGroupMsg(A, 'm')).ok, false);
  assert.equal(authCalls, 0);
});

function message(group: string, origin: 'onebot' | 'official' = 'onebot'): UnifiedMessage {
  return { id: 'm', origin, kind: 'group', groupId: group, groupOpenid: group === '101' ? A : B,
    userId: '1', senderKey: '1', senderIsQq: true, text: '测试', raw: {}, receivedAt: Date.now() } as UnifiedMessage;
}

test('核心入口按群屏蔽消息/申请/通知/旧按钮，私聊和其他群正常', async () => {
  const access = new GroupAccess(mapping(), async (oid) => oid === B);
  const seen: string[] = [];
  const core = Object.create(HybridCore.prototype) as any;
  Object.assign(core, {
    mapping: mapping(), groupAccess: access,
    echo: new EchoSuppressor({ windowMs: 10000, limit: 20 }),
    dedup: new DualPathDedup({ windowMs: 1200, limit: 20 }),
    plugins: [{ id: 'p', enabled: true, ctx: {}, hooks: {
      plugin_onmessage: (_c: unknown, msg: any) => { seen.push(`msg:${msg.groupId ?? 'private'}`); },
      plugin_onrequest: () => { seen.push('request'); },
      plugin_onnotice: () => { seen.push('notice'); },
      plugin_oninteraction: () => { seen.push('interaction'); },
    } }], handlers: [],
  });
  await core.processMessage(message('101'));
  await core.processRequest({ kind: 'group-apply', groupId: '101' });
  await core.processNotice({ groupId: '101', kind: 'group_increase' });
  await core.processInteraction({ groupOpenid: A, resolved: {} });
  assert.deepEqual(seen, []);
  await core.processMessage(message('202'));
  await core.processMessage({ ...message('101'), kind: 'private', groupId: undefined, groupOpenid: undefined });
  await core.processRequest({ kind: 'friend' });
  assert.deepEqual(seen, ['msg:202', 'msg:private', 'request']);
  core.onOfficialNotice('GROUP_ADD_ROBOT', { group_openid: A });
  await core.processMessage(message('101'));
  assert.equal(seen.at(-1), 'msg:101');
  core.onOfficialNotice('GROUP_DEL_ROBOT', { group_openid: A });
  await core.processNotice({ groupId: '101', kind: 'group_increase' });
  assert.equal(seen.at(-1), 'msg:101');
});
