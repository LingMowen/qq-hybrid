/**
 * 被动回复字段的规范测试。
 *
 * 这里测的是平台会**直接拒绝**的两条硬规则，不是风格问题：
 *
 * 1. `msg_id + msg_seq` 联合防重。同一条消息回第二次时必须换序号，
 *    不带或重复会被当成重复请求。
 * 2. 不能拿机器人自己发出的消息 id 当锚点，平台校验归属，
 *    会返回 `40034024 请求参数msg_id无效或越权`。
 *
 * 两条都只在「连续回复」时冒出来，所以必须专门测。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MappingStore } from '../src/route/mapping.ts';
import { OfficialSender } from '../src/send/official.ts';
import type { TokenManager } from '../src/core/token.ts';

const GROUP_QQ = '1106748379';
const GROUP_OPENID = 'C647DE8F888E91E0F59AF15719946A7B';

/** 抓下每次 POST 的 body，并按预设返回。 */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'qqh-reply-'));
  const mapping = new MappingStore({ file: join(dir, 'links.json'), windowMs: 5000, queueSize: 200 });
  mapping.upsert({
    group_id: GROUP_QQ,
    group_openid: GROUP_OPENID,
    capability: 'L1',
    source: 'manual',
    confidence: 'high',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const bodies: Array<Record<string, unknown>> = [];
  let seq = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (url: unknown, init: unknown) => {
    const body = JSON.parse(String((init as { body?: string })?.body ?? '{}'));
    bodies.push(body);

    // 上传接口返回 file_info，发送接口才返回消息 id。
    // 桩必须照这个来——否则上传会被判失败，后面的发送压根不发生，
    // 测试就变成「断言一个从未执行的分支」。
    const isUpload = String(url).endsWith('/files');
    const payload = isUpload ? { file_info: 'fake-file-info' } : { id: `bot-msg-${++seq}` };

    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const tokens = { authHeader: async () => 'QQBot fake-token' } as unknown as TokenManager;
  const sender = new OfficialSender({ tokens, mapping });

  return {
    sender,
    bodies,
    cleanup() {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('同一条消息连回两次：msg_seq 自动递增', async () => {
  const h = harness();
  await h.sender.sendGroup(GROUP_QQ, '第一次', { msgId: 'user-msg-1' });
  await h.sender.sendGroup(GROUP_QQ, '第二次', { msgId: 'user-msg-1' });

  assert.equal(h.bodies[0].msg_id, 'user-msg-1');
  assert.equal(h.bodies[0].msg_seq, 1, '第一次序号从 1 开始');
  assert.equal(h.bodies[1].msg_id, 'user-msg-1');
  assert.equal(h.bodies[1].msg_seq, 2, '第二次必须递增，否则平台判为重复');
  h.cleanup();
});

test('不同消息各自从 1 开始计数', async () => {
  const h = harness();
  await h.sender.sendGroup(GROUP_QQ, 'a', { msgId: 'msg-a' });
  await h.sender.sendGroup(GROUP_QQ, 'b', { msgId: 'msg-b' });
  await h.sender.sendGroup(GROUP_QQ, 'a2', { msgId: 'msg-a' });

  assert.equal(h.bodies[0].msg_seq, 1);
  assert.equal(h.bodies[1].msg_seq, 1, '另一条消息不受影响');
  assert.equal(h.bodies[2].msg_seq, 2, '回到第一条时接着 2');
  h.cleanup();
});

test('显式传 msgSeq 时以传入值为准', async () => {
  const h = harness();
  await h.sender.sendGroup(GROUP_QQ, 'x', { msgId: 'user-msg-2', msgSeq: 7 });
  assert.equal(h.bodies[0].msg_seq, 7);
  h.cleanup();
});

test('用机器人自己的消息 id 当锚点：不带 msg_id（会被判越权）', async () => {
  const h = harness();
  // 第一次发送，平台回 bot-msg-1，sender 应把它记成自己的消息
  const first = await h.sender.sendGroup(GROUP_QQ, '机器人说的话');
  assert.equal(first.messageId, 'bot-msg-1');

  // 调用方误把这个 id 当成「用户的消息」来回复
  await h.sender.sendGroup(GROUP_QQ, '错误地回复自己', { msgId: 'bot-msg-1' });

  const bad = h.bodies[1];
  assert.equal(bad.msg_id, undefined, '绝不能带自己的消息 id');
  assert.equal(bad.msg_seq, undefined, '没有 msg_id 时 msg_seq 也没有意义');
  h.cleanup();
});

test('富媒体发送也会登记自己的消息 id', async () => {
  const h = harness();
  // sendGroupMedia 直接 return this.post(...)，走的是中央登记那条路。
  // 第一步上传不算发号，所以这次发送拿到的 id 是 bot-msg-1。
  await h.sender.sendGroupMedia(GROUP_QQ, 'https://example.com/a.png', 1);

  // 调用方误把富媒体发出去的消息 id 当锚点
  await h.sender.sendGroup(GROUP_QQ, '不该越权', { msgId: 'bot-msg-1' });

  const last = h.bodies[h.bodies.length - 1];
  assert.equal(last.msg_id, undefined, '富媒体发出去的 id 同样不能当锚点');
  h.cleanup();
});

test('无映射时一个字节都不发', async () => {
  const h = harness();
  const r = await h.sender.sendGroup('999999', '不该发出去');
  assert.equal(r.ok, false);
  assert.equal(r.rejectedByMapping, true);
  assert.equal(h.bodies.length, 0, '不该有任何请求');
  h.cleanup();
});

test('纯主动消息不带任何回复字段', async () => {
  const h = harness();
  await h.sender.sendGroup(GROUP_QQ, '主动推送');
  assert.equal(h.bodies[0].msg_id, undefined);
  assert.equal(h.bodies[0].msg_seq, undefined);
  assert.equal(h.bodies[0].msg_type, 0);
  h.cleanup();
});
