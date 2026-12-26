import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext } from '../src/plugin/context.ts';
import { createModeration, type ModerationDeps } from '../src/plugin/moderation.ts';
import { GROUP_INACTIVE } from '../src/route/group-access.ts';
import type { UnifiedMessage } from '../src/types/index.ts';

function harness(allowed = true, mapped = true) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const record = (name: string) => async (...args: unknown[]) => {
    calls.push({ name, args });
    return { ok: true, messageId: 'sent', via: 'official' as const };
  };
  const ctx = createContext({
    name: 'permission-boundary', config: {},
    appConfig: { admin: { qqs: ['42'], openids: ['ADMIN_OPENID'] } },
    groupAllowed: async () => allowed,
    mapping: { byGroupId: () => mapped ? ({ group_openid: 'GROUP_OPENID', capability: 'L1' }) : undefined } as never,
    dispatcher: {
      sendGroupSegments: async (...args: unknown[]) => {
        calls.push({ name: 'dispatch.segments', args });
        return allowed ? { ok: true, messageId: 'raw' } : { ok: false, error: GROUP_INACTIVE };
      },
      sendGroup: record('dispatch.text'),
      sendGroupMarkdown: record('dispatch.markdown'),
      sendGroupImage: record('dispatch.image'),
      sendGroupMedia: record('dispatch.media'),
    } as never,
    sender: {
      sendGroupMarkdown: record('sender.markdown'),
      sendGroupMediaLocal: record('sender.image'),
      sendGroupMedia: record('sender.media'),
    } as never,
    account: { sendPrivate: record('account.private'), sendGroupMsg: record('account.raw'), setGroupWholeBan: record('account.wholeBan'), banMember: record('account.memberBan') } as never,
  });
  return { ctx, calls };
}

function message(fields: Partial<UnifiedMessage> = {}): UnifiedMessage {
  return { kind: 'group', groupId: '101', origin: 'official', id: 'MSG', text: '测试', ...fields } as UnifiedMessage;
}

for (const identity of [{ userId: '42', role: 'member' as const }, { userOpenid: 'ADMIN_OPENID' }]) {
  test(`reply 使用完整 botAdmin 身份豁免：${Object.keys(identity)[0]}`, async () => {
    const { ctx, calls } = harness();
    assert.equal((await ctx.reply(message(identity), '回复')).ok, true);
    assert.deepEqual(calls, [{ name: 'dispatch.text', args: ['101', '回复', { msgId: 'MSG', fromAdmin: true }] }]);
  });
}

test('缺群号的官方群回复不能转成私聊，真实私聊仍可回复', async () => {
  const { ctx, calls } = harness(true, false);
  const group = message({ groupId: undefined, groupOpenid: 'A'.repeat(32), userId: '7' });
  const result = await ctx.reply(group, '群内回复');
  assert.deepEqual(calls, []);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /群号/);
  assert.equal((await ctx.reply(message({ kind: 'private', groupId: undefined, userId: '7' }), '私聊回复')).ok, true);
  assert.deepEqual(calls, [{ name: 'account.private', args: ['7', '私聊回复'] }]);
});

test('普通成员 reply 不获得管理员豁免', async () => {
  const { ctx, calls } = harness();
  await ctx.reply(message({ userId: '7', role: 'member' }), '回复');
  assert.deepEqual(calls[0].args[2], { msgId: 'MSG', fromAdmin: false });
});

test('replyMarkdown 统一经过 dispatcher 并保留被动锚点、按钮和 botAdmin 豁免', async () => {
  const { ctx, calls } = harness();
  const keyboard = { content: { rows: [] } };
  await ctx.replyMarkdown(message({ userOpenid: 'ADMIN_OPENID' }), '**回复**', keyboard);
  assert.deepEqual(calls, [{ name: 'dispatch.markdown', args: ['101', '**回复**', keyboard, { msgId: 'MSG', fromAdmin: true }] }]);
});

test('replyMarkdown 普通成员不会获得豁免，OneBot 消息不伪造 msgId', async () => {
  const { ctx, calls } = harness();
  await ctx.replyMarkdown(message({ origin: 'onebot', userId: '7', role: 'member' }), '回复');
  assert.equal(calls[0].name, 'dispatch.markdown');
  assert.deepEqual(calls[0].args[3], undefined);
});

test('sendGroupImage 统一经过 dispatcher 且原样保留字节和按钮', async () => {
  const { ctx, calls } = harness();
  const bytes = new Uint8Array([1, 2, 3]);
  const keyboard = { content: { rows: [] } };
  await ctx.sendGroupImage('101', bytes, 'image.png', keyboard);
  assert.deepEqual(calls, [{ name: 'dispatch.image', args: ['101', bytes, 'image.png', keyboard] }]);
});

test('sendGroupMedia 统一经过 dispatcher 且保留 URL 和媒体类型', async () => {
  const { ctx, calls } = harness();
  await ctx.sendGroupMedia('101', 'https://example.invalid/media', 2);
  assert.deepEqual(calls, [{ name: 'dispatch.media', args: ['101', 'https://example.invalid/media', 2] }]);
});

test('raw sendGroupMsg 经过统一发送策略并透传门禁失败及原始消息段', async () => {
  const blocked = harness(false);
  const segments = [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '原文' } }];
  const failed = await blocked.ctx.sendGroupMsg('101', segments);
  assert.equal(failed.ok, false);
  assert.equal(failed.error, GROUP_INACTIVE);
  assert.deepEqual(blocked.calls, [{ name: 'dispatch.segments', args: ['101', segments] }]);
  const active = harness();
  assert.equal((await active.ctx.sendGroupMsg('101', segments)).ok, true);
  assert.equal(active.calls[0].name, 'dispatch.segments');
  assert.equal(active.calls[0].args[1], segments);
});

test('撤回来源缺失或未知时不调用任一通道', async () => {
  const calls: string[] = [];
  const moderation = createModeration({
    account: { deleteMsg: async () => { calls.push('onebot'); return { ok: true }; } },
    sender: { recallGroupMsg: async () => { calls.push('official'); return { ok: true }; } },
  } as unknown as ModerationDeps);
  for (const origin of [undefined, 'unknown' as never]) {
    const result = await moderation.recall({ groupOpenid: 'G', messageId: '123', origin });
    assert.equal(result.via, 'none');
    assert.equal(result.ok, false);
  }
  assert.deepEqual(calls, []);
});

test('群管拒绝空白成员标识和非有限时长，不能误触全群开关', async () => {
  const { ctx, calls } = harness();
  assert.equal((await ctx.banMember('101', undefined, NaN)).ok, false);
  const moderation = createModeration({
    onebotOnline: () => true,
    account: { setGroupWholeBan: () => ctx.setGroupWholeBan('101', true), banMember: ctx.banMember },
  } as unknown as ModerationDeps);
  for (const fields of [{userId: ''}, {userOpenid: '  '}, {userId: null as never}]) {
    assert.equal((await moderation.mute({ groupId: '101', ...fields }, 60)).ok, false);
  }
  assert.equal((await moderation.mute({ groupId: '101' }, Infinity)).ok, false);
  assert.deepEqual(calls, []);
});

test('无成员标识的禁言和解除走全群动作，不调用缺 user_id 的逐人动作', async () => {
  const { ctx, calls } = harness();
  await ctx.banMember('101', undefined, 600);
  await ctx.banMember('101', undefined, 0);
  assert.deepEqual(calls, [
    { name: 'account.wholeBan', args: ['101', true] },
    { name: 'account.wholeBan', args: ['101', false] },
  ]);
});

test('moderation 全群禁言正确选择 wholeBan，openid-only 成员仍是逐人官方禁言', async () => {
  const calls: unknown[][] = [];
  const deps = {
    account: {
      setGroupWholeBan: async (...args: unknown[]) => { calls.push(['whole', ...args]); return { ok: true }; },
      banMember: async (...args: unknown[]) => { calls.push(['member', ...args]); return { ok: true }; },
    },
    sender: { muteMember: async (...args: unknown[]) => { calls.push(['official', ...args]); return { ok: true }; } },
    openidOf: () => 'GROUP_OPENID', onebotOnline: () => true,
  } as unknown as ModerationDeps;
  const moderation = createModeration(deps);
  assert.equal((await moderation.mute({ groupId: '101' }, 600)).ok, true);
  assert.equal((await moderation.mute({ groupId: '101' }, 0)).ok, true);
  assert.equal((await moderation.mute({ groupId: '101', userOpenid: 'ONLY_OPENID' }, 60)).via, 'official');
  assert.deepEqual(calls, [['whole', '101', true], ['whole', '101', false], ['official', 'GROUP_OPENID', 'ONLY_OPENID', 60]]);
});


test('Markdown 没有映射或没有群号时保持明确失败且不触碰发送端', async () => {
  const { ctx, calls } = harness(true, false);
  const direct = await ctx.sendToGroupMarkdown('101', '**正文**');
  const reply = await ctx.replyMarkdown(message(), '**正文**');
  const privateReply = await ctx.replyMarkdown(message({ groupId: undefined, kind: 'private' }), '**正文**');
  assert.equal(direct.ok, false);
  assert.equal(reply.ok, false);
  assert.match(direct.error!, /无映射/);
  assert.match(reply.error!, /无映射/);
  assert.equal(privateReply.ok, false);
  assert.match(privateReply.error!, /不在群里/);
  assert.deepEqual(calls, []);
});

test('OneBot 来源 botAdmin 的两种回复保留豁免且不携带官方 msgId', async () => {
  const { ctx, calls } = harness();
  const msg = message({ origin: 'onebot', userId: '42', role: 'member' });
  await ctx.reply(msg, '文字');
  await ctx.replyMarkdown(msg, '**文字**');
  assert.deepEqual(calls[0], { name: 'dispatch.text', args: ['101', '文字', { fromAdmin: true }] });
  assert.deepEqual(calls[1], { name: 'dispatch.markdown', args: ['101', '**文字**', undefined, { fromAdmin: true }] });
});
