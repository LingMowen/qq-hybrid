/**
 * INTERACTION_CREATE 解析与回执判定的验收。
 *
 * 这一层最容易出的错是「见 id 就当按钮回执」——消息反馈、授权这些事件
 * 也被 PUT 一次，平台会当成无效请求。所以断言里最重的一组就是 needsAck。
 */
import assert from 'node:assert/strict';
import { parseInteraction } from '../src/recv/official.ts';
import { INTERACTION_NEEDS_ACK } from '../src/types/index.ts';

let pass = 0;
let fail = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n    ${(e as Error).message}`);
  }
}

// ---------- 1. 回执判定：只有 11/12 ----------
console.log('\n[1] 哪些类型需要回执');
check('type=11 按钮需要回执', () => {
  const r = parseInteraction({ id: 'i1', type: 11, data: { resolved: { button_data: 'vote:1' } } });
  assert.ok(r);
  assert.equal(r.needsAck, true);
});
check('type=12 快捷菜单需要回执', () => {
  const r = parseInteraction({ id: 'i2', type: 12, data: { resolved: { feature_id: 'f1' } } });
  assert.equal(r?.needsAck, true);
});
for (const t of [13, 14, 15, 16, 18, 19]) {
  check(`type=${t} 不需要回执`, () => {
    const r = parseInteraction({ id: `i${t}`, type: t, data: { resolved: {} } });
    assert.equal(r?.needsAck, false);
  });
}
check('未知类型（99）一律不回执', () => {
  const r = parseInteraction({ id: 'i99', type: 99, data: {} });
  assert.equal(r?.needsAck, false);
});
check('INTERACTION_NEEDS_ACK 恰好是 {11,12}', () => {
  assert.deepEqual([...INTERACTION_NEEDS_ACK].sort((a, b) => a - b), [11, 12]);
});

// ---------- 2. 三种场景的字段 ----------
console.log('\n[2] 场景字段');
check('群聊：只有 group_openid + group_member_openid，没有 QQ 号', () => {
  const r = parseInteraction({
    id: 'g1',
    type: 11,
    chat_type: 1,
    scene: 'group',
    group_openid: 'C647DE8F888E91E0F59AF15719946A7B',
    group_member_openid: 'B57B86BCB83230DD07A7B63D481B6961',
    data: { resolved: { button_data: 'a', user_id: undefined } },
  });
  assert.ok(r);
  assert.equal(r.groupOpenid, 'C647DE8F888E91E0F59AF15719946A7B');
  assert.equal(r.groupMemberOpenid, 'B57B86BCB83230DD07A7B63D481B6961');
  assert.equal(r.resolved.userId, undefined, '群聊拿不到 user_id');
  assert.equal(r.userOpenid, undefined);
});
check('单聊：只有 user_openid', () => {
  const r = parseInteraction({
    id: 'c1', type: 11, chat_type: 2, scene: 'c2c',
    user_openid: 'U123', data: { resolved: { button_data: 'x' } },
  });
  assert.equal(r?.userOpenid, 'U123');
  assert.equal(r?.groupOpenid, undefined);
  assert.equal(r?.groupMemberOpenid, undefined);
});
check('频道：才有 resolved.user_id', () => {
  const r = parseInteraction({
    id: 'ch1', type: 11, scene: 'guild',
    guild_id: 'G1', channel_id: 'CH1',
    data: { resolved: { user_id: '10086', button_data: 'b' } },
  });
  assert.equal(r?.resolved.userId, '10086');
  assert.equal(r?.guildId, 'G1');
  assert.equal(r?.channelId, 'CH1');
});

// ---------- 3. resolved 各类型字段 ----------
console.log('\n[3] resolved 字段抽取');
check('按钮：button_data + button_id', () => {
  const r = parseInteraction({ id: 'a', type: 11, data: { resolved: { button_data: 'vote:2', button_id: 'b7' } } });
  assert.equal(r?.resolved.buttonData, 'vote:2');
  assert.equal(r?.resolved.buttonId, 'b7');
});
check('消息反馈：feedback_opt 收窄成 LIKE/UNLIKE', () => {
  const like = parseInteraction({ id: 'f1', type: 13, data: { resolved: { feedback_opt: 'LIKE', message_id: 'm1' } } });
  assert.equal(like?.resolved.feedbackOpt, 'LIKE');
  assert.equal(like?.resolved.messageId, 'm1');
  const un = parseInteraction({ id: 'f2', type: 13, data: { resolved: { feedback_opt: 'UNLIKE' } } });
  assert.equal(un?.resolved.feedbackOpt, 'UNLIKE');
});
check('消息反馈：非法 feedback_opt 被丢弃而不是原样透传', () => {
  const r = parseInteraction({ id: 'f3', type: 13, data: { resolved: { feedback_opt: 'MAYBE' } } });
  assert.equal(r?.resolved.feedbackOpt, undefined);
});
check('反馈 checked 转布尔', () => {
  const r = parseInteraction({ id: 'f4', type: 13, data: { resolved: { checked: 1 } } });
  assert.equal(r?.resolved.checked, true);
});
check('故事集 action 原样保留', () => {
  const r = parseInteraction({ id: 's1', type: 15, data: { resolved: { action: 'ENTER_STORY' } } });
  assert.equal(r?.resolved.action, 'ENTER_STORY');
});
check('授权：authorize_data 下划线转驼峰', () => {
  const r = parseInteraction({
    id: 'au1', type: 18,
    data: { resolved: { authorize_data: { opt_scene: 'S1', scope: 'guild' } } },
  });
  assert.deepEqual(r?.resolved.authorizeData, { optScene: 'S1', scope: 'guild' });
});
check('普通消息（type=11 但 resolved 为空）不炸', () => {
  const r = parseInteraction({ id: 'x', type: 11 });
  assert.ok(r);
  assert.deepEqual(r.resolved, {});
});

// ---------- 4. 结构异常 ----------
console.log('\n[4] 异常输入');
check('null / undefined / 字符串 都返回 undefined', () => {
  assert.equal(parseInteraction(null), undefined);
  assert.equal(parseInteraction(undefined), undefined);
  assert.equal(parseInteraction('not-an-object'), undefined);
});
check('缺少 id 返回 undefined（没法回执）', () => {
  assert.equal(parseInteraction({ type: 11, data: {} }), undefined);
  assert.equal(parseInteraction({ id: '', type: 11 }), undefined);
});
check('type 是字符串 "11" 也能识别', () => {
  const r = parseInteraction({ id: 'str', type: '11', data: {} });
  assert.equal(r?.type, 11);
  assert.equal(r?.needsAck, true);
});
check('timestamp / application_id 原样保留', () => {
  const r = parseInteraction({
    id: 'ts', type: 11, timestamp: '2026-12-11T10:00:00+08:00', application_id: '1904990250',
  });
  assert.equal(r?.timestamp, '2026-12-11T10:00:00+08:00');
  assert.equal(r?.applicationId, '1904990250');
});

// ---------- 5. 不改动原始事件 ----------
console.log('\n[5] 原始事件完整性');
check('raw 保留原始对象引用', () => {
  const src = { id: 'r1', type: 11, data: { resolved: { button_data: 'z' } } };
  const r = parseInteraction(src);
  assert.equal(r?.raw, src);
});
check('解析不修改入参', () => {
  const src = { id: 'r2', type: 13, data: { resolved: { feedback_opt: 'LIKE' } } };
  const before = JSON.stringify(src);
  parseInteraction(src);
  assert.equal(JSON.stringify(src), before);
});

console.log(`\n${'='.repeat(56)}`);
console.log(`通过 ${pass}，失败 ${fail}`);
console.log(`${'='.repeat(56)}`);
process.exit(fail > 0 ? 1 : 0);
