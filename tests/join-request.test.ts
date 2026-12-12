/**
 * 入群申请：解析 + 审批。
 *
 * 这块和 OneBot 那条腿有三处结构性差异，测试专门盯这三点：
 * 1. 没有 `flag`，凭据是 `join_request_id`
 * 2. 没有 QQ 号，只有 `member_openid`
 * 3. 审批前**必须**确认机器人是管理员——但我们没法在代码里查身份，
 *    所以这里只测「参数不对就不发请求」，平台侧的权限错误由它自己报
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJoinRequest } from '../src/recv/official.ts';

/** 一条完整的入群申请事件（字段照抄官方文档示例）。 */
const FULL = {
  group_openid: '30584554AA2BF4E72BD3B8F27A70339D',
  join_request_id: 'AVKiFWpdy0-q0rfCkpQFbWB9GvX7QPIe9hlsbVeO6TiurrZw1DHP0sXGnbUR4Xm79tKNpfl4zZynxeibVwwUD6h96RqiFB-4V6p5FKGXfqInOuQQSf5WwXr8lyIsn6yeaMwEI1KSuTTMBMNe6WN8bDtKg2REXTcF',
  member_openid: 'FE003FAF76C4817251FDC128A16753BB',
  username: '痞孓小光光╮hw灰',
  apply_at: '2026-08-05T16:21:40+08:00',
  apply_source: 'self_apply',
  risk_tips: '',
  bot: false,
  verify_info: {
    method: 'verify_message',
    verify_message: '就快乐了',
    review_qa_list: [],
  },
};

test('parseJoinRequest：完整事件解析正确', () => {
  const r = parseJoinRequest(FULL);
  assert.ok(r);
  assert.equal(r.origin, 'official', '来源必须是 official');
  assert.equal(r.kind, 'group-apply');
  assert.equal(r.joinRequestId, FULL.join_request_id);
  assert.equal(r.memberOpenid, FULL.member_openid);
  assert.equal(r.groupOpenid, FULL.group_openid);
  assert.equal(r.applySource, 'self_apply');
  assert.equal(r.isBot, false);
  assert.equal(r.verifyInfo?.method, 'verify_message');
  assert.equal(r.verifyInfo?.verifyMessage, '就快乐了');
  assert.equal(r.flag, undefined, '官方来源不该有 flag');
  assert.equal(r.userId, undefined, '官方事件本身不带 QQ 号');
});

test('parseJoinRequest：被邀请入群带 invited_by', () => {
  const r = parseJoinRequest({
    ...FULL,
    apply_source: 'invited',
    invited_by: 'B57B86BCB83230DD07A7B63D481B6961',
  });
  assert.ok(r);
  assert.equal(r.applySource, 'invited');
});

test('parseJoinRequest：风险提示原样带上', () => {
  const r = parseJoinRequest({ ...FULL, risk_tips: 'warning_tips' });
  assert.ok(r);
  assert.equal(r.riskTips, 'warning_tips');
});

test('parseJoinRequest：机器人账号标记', () => {
  const r = parseJoinRequest({ ...FULL, bot: true });
  assert.ok(r);
  assert.equal(r.isBot, true);
});

test('parseJoinRequest：问答式验证', () => {
  const r = parseJoinRequest({
    ...FULL,
    verify_info: {
      method: 'admin_review_qa',
      review_qa_list: [{ question: '群规第 3 条是什么', answer: '不许刷屏' }],
    },
  });
  assert.ok(r);
  assert.equal(r.verifyInfo?.method, 'admin_review_qa');
  assert.equal(r.verifyInfo?.reviewQa?.length, 1);
  assert.equal(r.verifyInfo?.reviewQa?.[0].answer, '不许刷屏');
  assert.equal(r.verifyInfo?.verifyMessage, undefined);
});

test('parseJoinRequest：缺 join_request_id → undefined（批不了就别造）', () => {
  const noId = { ...FULL } as Record<string, unknown>;
  delete noId.join_request_id;
  assert.equal(parseJoinRequest(noId), undefined);
});

test('parseJoinRequest：缺 member_openid → undefined', () => {
  const noMember = { ...FULL } as Record<string, unknown>;
  delete noMember.member_openid;
  assert.equal(parseJoinRequest(noMember), undefined);
});

test('parseJoinRequest：空对象 / null / 字符串都返回 undefined', () => {
  assert.equal(parseJoinRequest({}), undefined);
  assert.equal(parseJoinRequest(null), undefined);
  assert.equal(parseJoinRequest('GROUP_JOIN_REQUEST'), undefined);
  assert.equal(parseJoinRequest(undefined), undefined);
});

test('parseJoinRequest：auto_approved 事件也照常解析', () => {
  // 自动审批通过时平台也会推同一条事件，只多一个 auto_approved。
  // 框架不该因为它「已经批过了」就丢掉——插件可能还要做记录或欢迎。
  const r = parseJoinRequest({
    ...FULL,
    auto_approved: { strategy_id: 'st_7c0b77d442' },
  });
  assert.ok(r);
  assert.equal(r.joinRequestId, FULL.join_request_id);
});
