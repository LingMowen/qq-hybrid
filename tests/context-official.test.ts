/**
 * ctx 里三个官方侧方法的行为测试。
 *
 * 这三个都遵循同一条铁律：**查不到映射就返回失败，绝不猜 openid**。
 * 猜错 openid 会把消息发到别人的群里——这是不可接受的，
 * 所以宁可失败也不猜。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MappingStore } from '../src/route/mapping.ts';
import { createContext } from '../src/plugin/context.ts';
import { MessageDispatcher } from '../src/send/dispatch.ts';
import type { OfficialSender } from '../src/send/official.ts';
import type { OneBotAccount } from '../src/send/account.ts';

function tmpFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'qqh-ctx-'));
  return { file: join(dir, 'group-links.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 记录每次调用的假 sender，用来断言「有没有真的发出去」。 */
function fakeSender(mapping?: MappingStore) {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const sender = {
    sendGroup: async (...a: unknown[]) => { calls.push({ fn: 'sendGroup', args: a }); return { ok: true, messageId: 'm1' }; },
    sendGroupWithKeyboard: async () => ({ ok: true }),
    sendPrivate: async () => ({ ok: true }),
    deletePrivateMessage: async (...a: unknown[]) => { calls.push({ fn: 'deletePrivateMessage', args: a }); return { ok: true }; },
    getGroupInfoByOpenid: async (...a: unknown[]) => { calls.push({ fn: 'getGroupInfoByOpenid', args: a }); return { groupOpenid: a[0] as string, groupName: '测试群' }; },
    getUserInfo: async (...a: unknown[]) => { calls.push({ fn: 'getUserInfo', args: a }); return { userOpenid: a[0] as string, username: '某人' }; },
    sendGroupMedia: async (groupId: string, ...rest: unknown[]) => {
      // 真实 sender 会先查映射，查不到直接拒、一个字节都不发。
      // 桩必须照做，否则「无映射不发」这条约定就成了测不出来的空话。
      if (mapping && !mapping.byGroupId(groupId)) {
        return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
      }
      calls.push({ fn: 'sendGroupMedia', args: [groupId, ...rest] });
      return { ok: true, messageId: 'media-1' };
    },
    sendPrivateMedia: async (...a: unknown[]) => { calls.push({ fn: 'sendPrivateMedia', args: a }); return { ok: true, messageId: 'media-2' }; },
    getBotState: async (groupId: string) => {
      if (mapping && !mapping.byGroupId(groupId)) return undefined;
      calls.push({ fn: 'getBotState', args: [groupId] });
      return { memberRole: 'admin', recvMsgSetting: 'all', allowProactiveMsg: true };
    },
  } as unknown as OfficialSender;
  return { sender, calls };
}

function fakeAccount(): OneBotAccount {
  return {
    sendPrivate: async () => ({ ok: true }),
    getLoginInfo: async () => ({ userId: '1', nickname: 'bot' }),
  } as unknown as OneBotAccount;
}

function makeCtx(mapping: MappingStore) {
  const { sender, calls } = fakeSender(mapping);
  // 用真的 dispatcher 而不是假对象，否则测的就不是实际回退路径
  const dispatcher = new MessageDispatcher({
    sender,
    onebot: {
      sendGroup: async () => ({ messageId: 'ob-1' }),
      sendPrivate: async () => ({ messageId: 'ob-2' }),
    } as never,
    mapping,
  });

  const ctx = createContext({
    name: 'test',
    mapping,
    sender,
    dispatcher,
    account: fakeAccount(),
    config: {},
  });
  return { ctx, calls };
}

function withMapping(): { mapping: MappingStore; cleanup: () => void } {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  mapping.upsert({
    group_id: '1106748379',
    group_openid: 'C647DE8F888E91E0F59AF15719946A7B',
    capability: 'L1',
    source: 'manual',
    confidence: 'high',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  mapping.upsertUser({
    user_id: '963774509',
    user_openid: 'B57B86BCB83230DD07A7B63D481B6961',
    source: 'manual',
  });
  return { mapping, cleanup: t.cleanup };
}

// ---------- 无映射：必须失败，不能猜 ----------

test('deletePrivateMessage：无映射 → 失败且不调用官方接口', async () => {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.deletePrivateMessage('123456', 'msg-1');
  assert.equal(r.ok, false);
  assert.match(r.error!, /无 openid 映射/);
  assert.equal(calls.length, 0, '不该有任何官方调用');
  t.cleanup();
});

test('getOfficialGroupInfo：无映射 → undefined 且不调用官方接口', async () => {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.getOfficialGroupInfo('999999');
  assert.equal(r, undefined);
  assert.equal(calls.length, 0);
  t.cleanup();
});

test('getOfficialUserInfo：无映射 → undefined 且不调用官方接口', async () => {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.getOfficialUserInfo('123456');
  assert.equal(r, undefined);
  assert.equal(calls.length, 0);
  t.cleanup();
});

// ---------- 有映射：正确转成 openid ----------

test('deletePrivateMessage：有映射 → 用 openid 调官方接口', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.deletePrivateMessage('963774509', 'msg-1');
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fn, 'deletePrivateMessage');
  assert.deepEqual(calls[0].args, ['B57B86BCB83230DD07A7B63D481B6961', 'msg-1']);
  cleanup();
});

test('getOfficialGroupInfo：有映射 → 用 group_openid 查', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.getOfficialGroupInfo('1106748379');
  assert.ok(r);
  assert.equal(r.groupName, '测试群');
  assert.equal(calls[0].fn, 'getGroupInfoByOpenid');
  assert.deepEqual(calls[0].args, ['C647DE8F888E91E0F59AF15719946A7B']);
  cleanup();
});

test('getOfficialUserInfo：有映射 → 用 user_openid 查', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.getOfficialUserInfo('963774509');
  assert.ok(r);
  assert.equal(r.username, '某人');
  assert.deepEqual(calls[0].args, ['B57B86BCB83230DD07A7B63D481B6961']);
  cleanup();
});

// ---------- 数字与字符串两种 id 都要认 ----------

test('数字 QQ 号与字符串 QQ 号结果一致', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  await ctx.getOfficialUserInfo(963774509 as unknown as string);
  assert.equal(calls.length, 1, '数字 id 也要能查到映射');
  cleanup();
});

// ---------- 富媒体 ----------

test('sendGroupMedia：无映射 → 失败且不调用发送', async () => {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.sendGroupMedia('999999', 'https://example.com/a.png');
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0, '不该有任何发送调用');
  t.cleanup();
});

test('sendGroupMedia：有映射 → 带上 fileType 发出去', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.sendGroupMedia('1106748379', 'https://example.com/a.png', 1);
  assert.equal(r.ok, true);
  assert.equal(r.messageId, 'media-1');
  assert.deepEqual(calls[0].args, ['1106748379', 'https://example.com/a.png', 1]);
  cleanup();
});

test('sendGroupMedia：fileType 省略时按图片(1)', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  await ctx.sendGroupMedia('1106748379', 'https://example.com/a.png');
  assert.equal(calls[0].args[2], 1);
  cleanup();
});

test('sendPrivateMedia：无映射 → 失败且不调用发送', async () => {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.sendPrivateMedia('123456', 'https://example.com/a.png');
  assert.equal(r.ok, false);
  assert.match(r.error!, /无 openid 映射/);
  assert.equal(calls.length, 0);
  t.cleanup();
});

test('sendPrivateMedia：有映射 → 用 openid 发', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.sendPrivateMedia('963774509', 'https://example.com/a.png', 2);
  assert.equal(r.ok, true);
  assert.equal(calls[0].fn, 'sendPrivateMedia');
  assert.deepEqual(calls[0].args, ['B57B86BCB83230DD07A7B63D481B6961', 'https://example.com/a.png', 2]);
  cleanup();
});

// ---------- 群内状态 ----------

test('getBotState：无映射 → undefined 且不调用接口', async () => {
  const t = tmpFile();
  const mapping = new MappingStore({ file: t.file, windowMs: 5000, queueSize: 200 });
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.getBotState('999999');
  assert.equal(r, undefined);
  assert.equal(calls.length, 0, '不该发任何请求');
  t.cleanup();
});

test('getBotState：有映射 → 拿到档位与角色', async () => {
  const { mapping, cleanup } = withMapping();
  const { ctx, calls } = makeCtx(mapping);
  const r = await ctx.getBotState('1106748379');
  assert.ok(r);
  assert.equal(r.recvMsgSetting, 'all', 'all 表示 L1 全量档');
  assert.equal(r.memberRole, 'admin', '管理员才能收到入群申请');
  assert.equal(r.allowProactiveMsg, true);
  assert.equal(calls[0].fn, 'getBotState');
  cleanup();
});
