/**
 * 错误码翻译与限流的测试。
 *
 * 这两块都是「出问题时才起作用」的代码，最容易在改动中悄悄失效。
 * 尤其是限流：它拦错了会误伤正常业务，拦漏了会被平台罚。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { explainErrorCode, extractErrorCodes, describeError } from '../src/send/errors.ts';
import { SendLimiter } from '../src/send/limits.ts';

// ---------- 错误码 ----------

test('从 JSON 错误体里捞码', () => {
  const codes = extractErrorCodes('{"message":"应用无接口访问权限","code":11253,"err_code":40012010}');
  assert.ok(codes.includes(11253));
  assert.ok(codes.includes(40012010));
});

test('从等号格式里捞码', () => {
  const codes = extractErrorCodes('code=40034100 err_code=40034100');
  assert.deepEqual(codes, [40034100]);
});

test('err_code 排在 code 前面（它更具体）', () => {
  const codes = extractErrorCodes('{"code":100,"err_code":40034105}');
  assert.equal(codes[0], 40034105, '40034105 才是真正原因');
});

test('未知错误码返回 undefined 而不是瞎猜', () => {
  assert.equal(explainErrorCode(999999), undefined);
  assert.equal(explainErrorCode(undefined), undefined);
});

test('关键错误码都能翻成人话并带处置建议', () => {
  const cases: Array<[number, string]> = [
    [40034024, 'fix-message'], // 拿自己的 msg_id 当锚点
    [40034100, 'retry'],       // 频控
    [40034105, 'fix-config'],  // 群主关了主动消息
    [40034005, 'drop'],        // msg_id 过期
    [40054005, 'fix-message'], // 消息被去重
  ];
  for (const [code, action] of cases) {
    const h = explainErrorCode(code);
    assert.ok(h, `${code} 应该有译文`);
    assert.equal(h.action, action, `${code} 的处置建议`);
    assert.ok(h.desc.length > 0);
    assert.ok(h.advice.length > 0, `${code} 必须给出该怎么做`);
  }
});

test('describeError 优先输出能认出的那个码', () => {
  const text = '{"code":11253,"err_code":40034100}';
  const s = describeError(text);
  assert.ok(s.includes('40034100'), '要显示具体的那个');
  assert.ok(s.includes('频控'), '要带人话');
  assert.ok(s.includes('→'), '要带建议');
});

test('一个码都认不出时不要编造', () => {
  const s = describeError('{"code":123456789}');
  assert.ok(s.includes('未收录'));
  assert.ok(s.includes('123456789'));
});

// ---------- 限流 ----------

test('被动回复不占主动额度', () => {
  const l = new SendLimiter({ perRelationPerMinute: 3 });
  // 被动回复连发 10 条都该放行
  for (let i = 0; i < 10; i += 1) {
    assert.equal(l.check('g1', true).allowed, true, `第 ${i + 1} 条被动回复`);
    l.commit('g1', true);
  }
  assert.equal(l.snapshot().relations, 0, '被动回复不记关系窗口');
});

test('单关系主动消息到 20 条/分钟就拦', () => {
  const l = new SendLimiter({ perRelationPerMinute: 20 });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(l.check('g1', false).allowed, true, `第 ${i + 1} 条应放行`);
    l.commit('g1', false);
  }
  const v = l.check('g1', false);
  assert.equal(v.allowed, false, '第 21 条要拦');
  assert.ok(String(v.reason).includes('20'));
});

test('不同关系各自计数，互不牵连', () => {
  const l = new SendLimiter({ perRelationPerMinute: 2 });
  l.check('a', false); l.commit('a', false);
  l.check('a', false); l.commit('a', false);
  assert.equal(l.check('a', false).allowed, false, 'a 满了');
  assert.equal(l.check('b', false).allowed, true, 'b 不受影响');
});

test('每群每天 1000 条上限', () => {
  const l = new SendLimiter({ perGroupDaily: 3, perRelationPerMinute: 999, globalPerMinute: 999 });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(l.check('g1', false).allowed, true);
    l.commit('g1', false);
  }
  const v = l.check('g1', false);
  assert.equal(v.allowed, false);
  assert.ok(String(v.reason).includes('上限'));
});

test('Bot 维度全局上限跨关系生效', () => {
  const l = new SendLimiter({ globalPerMinute: 2, perRelationPerMinute: 99, perGroupDaily: 999 });
  l.check('a', false); l.commit('a', false);
  l.check('b', false); l.commit('b', false);
  const v = l.check('c', false);
  assert.equal(v.allowed, false, '换个关系也拦，因为是全局额度');
  assert.ok(String(v.reason).includes('Bot'));
});

test('发送失败不记账：失败不该白吃额度', () => {
  const l = new SendLimiter({ perRelationPerMinute: 2 });
  // 只 check 不 commit，模拟「检查通过但发送失败」
  l.check('g1', false);
  l.check('g1', false);
  l.check('g1', false);
  // 一次都没 commit，所以永远不会满
  assert.equal(l.snapshot().globalLastMinute, 0, '没 commit 就不该有记录');
});

test('同一条消息的被动回复次数上限', () => {
  const l = new SendLimiter({ replyPerMessage: 3 });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(l.hitReply('m1').allowed, true, `第 ${i + 1} 次`);
  }
  const v = l.hitReply('m1');
  assert.equal(v.allowed, false, '第 4 次超限');
  assert.equal(l.replyCount('m1'), 3, '超限时不应该继续加计数');
});

test('不同消息各自算回复次数', () => {
  const l = new SendLimiter({ replyPerMessage: 1 });
  assert.equal(l.hitReply('m1').allowed, true);
  assert.equal(l.hitReply('m2').allowed, true, '另一条消息不受影响');
  assert.equal(l.hitReply('m1').allowed, false);
});
