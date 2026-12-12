/**
 * 按钮消息发包验收：确认 keyboard 真的进了 HTTP body，且结构没被改写。
 *
 * 这一层不测「腾讯收不收」，只测「我们发出去的是什么」——
 * 后者才是框架的责任，前者只能靠真机。
 */
import assert from 'node:assert/strict';
import { OfficialSender } from '../src/send/official.ts';
import type { Keyboard } from '../src/types/index.ts';

let pass = 0, fail = 0;
function check(name: string, fn: () => void | Promise<void>) {
  try { const r = fn(); if (r instanceof Promise) throw new Error('async not supported here'); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

/** 抓下每次 fetch 的 url + body。 */
const caught: Array<{ url: string; body: any }> = [];
const origFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => {
  caught.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
  return new Response(JSON.stringify({ id: 'msg_1', timestamp: '2026-12-11T10:00:00Z' }), { status: 200 });
}) as any;

const tokens = { get: async () => 'fake-token', authHeader: async () => 'QQBot fake-token' } as any;
const mapping = {
  byGroupId: (g: string) => (g === '1106748379' ? { group_id: g, group_openid: 'C647DE8F888E91E0F59AF15719946A7B', capability: 'L1' } : g === '999' ? { group_id: g, group_openid: 'OPENID999', capability: 'L3' } : undefined),
} as any;

const sender = new OfficialSender({ tokens, mapping });

const kb: Keyboard = {
  content: {
    rows: [
      { buttons: [
        { id: 'b1', render_data: { label: '火锅', visited_label: '已选火锅', style: 1 }, action: { type: 1, data: 'vote:1', unsupport_tips: '请升级到最新版', permission: { type: 2 } } },
        { id: 'b2', render_data: { label: '烤肉', visited_label: '已选烤肉', style: 1 }, action: { type: 1, data: 'vote:2', unsupport_tips: '请升级到最新版', permission: { type: 2 } } },
      ] },
    ],
  },
};

(async () => {
  console.log('\n[1] 群消息带按钮');
  const r1 = await sender.sendGroup('1106748379', '今晚吃什么？', undefined, kb);
  check('发送成功', () => assert.equal(r1.ok, true));
  check('URL 用 openid 而不是群号', () => {
    assert.ok(caught[0].url.includes('/v2/groups/C647DE8F888E91E0F59AF15719946A7B/messages'), caught[0].url);
    assert.ok(!caught[0].url.includes('1106748379'), '不该出现群号');
  });
  check('msg_type=0 纯文本', () => assert.equal(caught[0].body.msg_type, 0));
  check('content 原样', () => assert.equal(caught[0].body.content, '今晚吃什么？'));
  check('keyboard 完整进 body', () => assert.deepEqual(caught[0].body.keyboard, kb));
  check('按钮数量 2', () => assert.equal(caught[0].body.keyboard.content.rows[0].buttons.length, 2));
  check('button_data 没被改写', () => assert.equal(caught[0].body.keyboard.content.rows[0].buttons[0].action.data, 'vote:1'));
  check('permission.type=2（所有人可点）保留', () => assert.equal(caught[0].body.keyboard.content.rows[0].buttons[0].action.permission.type, 2));

  console.log('\n[2] 不带按钮时 body 里不该有 keyboard 键');
  caught.length = 0;
  await sender.sendGroup('1106748379', '普通消息');
  check('keyboard 键不存在（不是 null）', () => assert.equal('keyboard' in caught[0].body, false));

  console.log('\n[3] 无映射的群');
  caught.length = 0;
  const r3 = await sender.sendGroup('123456', '测试', undefined, kb);
  check('拒绝发送而不是乱猜 openid', () => {
    assert.equal(r3.ok, false);
    assert.equal(r3.rejectedByMapping, true);
  });
  check('一个请求都没发出去', () => assert.equal(caught.length, 0));

  console.log('\n[4] 私聊带按钮');
  caught.length = 0;
  const r4 = await sender.sendPrivate('U_OPENID_1', '点一下', undefined, kb);
  check('私聊成功', () => assert.equal(r4.ok, true));
  check('私聊 URL 正确', () => assert.ok(caught[0].url.includes('/v2/users/U_OPENID_1/messages'), caught[0].url));
  check('私聊也带 keyboard', () => assert.deepEqual(caught[0].body.keyboard, kb));

  console.log('\n[5] 回调 action 按钮（type=2）');
  caught.length = 0;
  const kb2: Keyboard = { content: { rows: [{ buttons: [{ render_data: { label: '打开', visited_label: '打开' }, action: { type: 2, data: 'cmd:open', enter: true, unsupport_tips: '升级', permission: { type: 0, specify_user_ids: ['10086'] } } }] }] } };
  await sender.sendGroup('1106748379', '链接按钮', undefined, kb2);
  check('action.type=2 保留', () => assert.equal(caught[0].body.keyboard.content.rows[0].buttons[0].action.type, 2));
  check('enter=true 保留', () => assert.equal(caught[0].body.keyboard.content.rows[0].buttons[0].action.enter, true));
  check('permission 只允许指定用户', () => {
    const p = caught[0].body.keyboard.content.rows[0].buttons[0].action.permission;
    assert.equal(p.type, 0);
    assert.deepEqual(p.specify_user_ids, ['10086']);
  });

  globalThis.fetch = origFetch;
  console.log(`\n${'='.repeat(56)}`);
  console.log(`通过 ${pass}，失败 ${fail}`);
  console.log('='.repeat(56));
  process.exit(fail > 0 ? 1 : 0);
})();
