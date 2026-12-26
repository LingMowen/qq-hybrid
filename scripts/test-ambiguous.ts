/**
 * 验证「同文撞车」不再能建立群映射。
 *
 * 背景（旧实现的致命假设）：跨群靠「内容相同 + 时间差最小」配对。只要同一句话
 * 在另一个群也有，配对就是猜——而且猜错的后果是 A 群的消息全发进 B 群。
 * 极端场景：同一人把同一句话发到两个群，两条候选时间差 50ms，「取最小」等于在
 * 取数组顺序。
 *
 * 现在的规则：
 * - 群映射只能由「挑战探针 → 候选 → 人工 confirmMapping」建立，普通同文一律不绑；
 * - 即使群已确认且同文候选唯一，也不能从文本推断 QQ 号与 user_openid 的关系。
 *
 * 本脚本盯的就是这两条：不绑群、不乱学。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MappingStore } from '../src/route/mapping.ts';
import type { UnifiedMessage } from '../src/types/index.ts';

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}`, detail ?? '');
  }
}

let seq = 0;
function fresh(): MappingStore {
  seq++;
  const f = path.join(os.tmpdir(), `test-ambiguous-${process.pid}-${seq}.json`);
  try {
    fs.unlinkSync(f);
  } catch {
    /* 不存在 */
  }
  return new MappingStore({ file: f, windowMs: 5000, queueSize: 200 });
}

function mk(over: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    id: 'x',
    origin: 'onebot',
    kind: 'group',
    text: '',
    receivedAt: 0,
    raw: {},
    ...over,
  } as UnifiedMessage;
}

const T0 = 1_700_000_000_000;
const TEXT = '同一句话';

console.log('=== 一、只有一条候选：也不自动配对 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_A', userOpenid: 'U_A', text: TEXT, receivedAt: T0 }));
  const link = s.feed(mk({ origin: 'onebot', groupId: '111', userId: 'u1', text: TEXT, receivedAt: T0 + 300 }));

  check('feed 不再返回映射', link === undefined, link);
  check('映射表仍为空', s.all().length === 0, s.all().length);
  check('两条都入队（供人工确认时参考）', s.pendingStat().count === 2, s.pendingStat().count);
}

console.log('=== 二、两条候选不同群、时间几乎一样：历史错绑场景，现在不绑 ===');
{
  const s = fresh();
  // 两个不同的官方群，同一条文本，相差仅 50ms
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_A', userOpenid: 'U_A', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_B', userOpenid: 'U_B', text: TEXT, receivedAt: T0 + 50 }));

  const link = s.feed(mk({ origin: 'onebot', groupId: '222', userId: 'u2', text: TEXT, receivedAt: T0 + 200 }));

  check('不建立映射（拒绝猜）', link === undefined, link);
  check('映射表仍为空', s.all().length === 0, s.all().length);
}

console.log('=== 三、同一群重发同一句：不绑，人数也不膨胀 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_SAME', userOpenid: 'U_S', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_SAME', userOpenid: 'U_S', text: TEXT, receivedAt: T0 + 30 }));

  const link = s.feed(mk({ origin: 'onebot', groupId: '333', userId: 'u3', text: TEXT, receivedAt: T0 + 100 }));

  check('不绑群（同文不是证据）', link === undefined, link);
  check('映射表仍为空', s.all().length === 0, s.all().length);
}

console.log('=== 四、确认映射必须给具体 openid，不能靠「最近的」 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_FAR', userOpenid: 'U_F', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_NEAR', userOpenid: 'U_N', text: TEXT, receivedAt: T0 + 1300 }));
  s.feed(mk({ origin: 'onebot', groupId: '444', userId: 'u4', text: TEXT, receivedAt: T0 + 1500 }));

  check('两条候选都在队列里，没有自作主张', s.all().length === 0);
  const r = s.confirmMapping({ group_id: '444', group_openid: 'OPENID_NEAR', confidence: 0.6 });
  check('人工指定 openid 才落定', r.ok, r.reason);
  check('落定的是被指定的那个', s.byGroupId('444')?.group_openid === 'OPENID_NEAR', s.byGroupId('444'));
}

console.log('=== 五、不同文本不会被配成一对（回归）===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_T', userOpenid: 'U_T', text: '甲', receivedAt: T0 }));
  const link = s.feed(mk({ origin: 'onebot', groupId: '666', userId: 'u6', text: '乙', receivedAt: T0 + 100 }));
  check('不同内容不配对', link === undefined, link);
  check('映射表仍为空', s.all().length === 0, s.all().length);
}

console.log('=== 六、普通同文撞车不会产出候选（候选只认探针）===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_P', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '777', text: TEXT, receivedAt: T0 + 100 }));
  check('没有候选', s.pendingChallenges().length === 0, s.pendingChallenges());
}

console.log('=== 七、已确认群里同文候选不唯一 → 同样不写用户映射 ===');
{
  const s = fresh();
  s.confirmMapping({ group_id: '40001', group_openid: 'OPENID_G' });

  // 两条官方候选先落地（同一句话、两个不同用户），OneBot 侧再出现：
  // 此时候选不唯一，必须放弃，不能按「时间最近」挑一个
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_G', userOpenid: 'U_ONE', text: '早', receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_G', userOpenid: 'U_TWO', text: '早', receivedAt: T0 + 120 }));
  s.feed(mk({ origin: 'onebot', groupId: '40001', userId: '10001', text: '早', receivedAt: T0 + 200 }));

  check('不写用户映射', s.userByQq('10001') === undefined, s.userByQq('10001'));
  check('群映射不受影响', s.byGroupId('40001')?.group_openid === 'OPENID_G');
}

console.log('=== 七之二、已确认群里同文唯一命中：仍然一个用户映射都不写 ===');
{
  const s = fresh();
  s.confirmMapping({ group_id: '40003', group_openid: 'OPENID_I' });

  // 一个 QQ 号 + 一个 openid、同一句话、时间窗内唯一命中 —— 最容易让人以为「能学」的形状
  s.feed(mk({ origin: 'onebot', groupId: '40003', userId: '10003', text: '在', receivedAt: T0 + 100 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_I', userOpenid: 'U_ONLY', text: '在', receivedAt: T0 }));

  check('不写用户映射（同文不证明身份）', s.userByQq('10003') === undefined, s.userByQq('10003'));
  check('反查也为空', s.userByOpenid('U_ONLY') === undefined, s.userByOpenid('U_ONLY'));
  check('群映射不受影响', s.byGroupId('40003')?.group_openid === 'OPENID_I');
}

console.log('=== 八、只有显式 upsertUser 才会写用户映射 ===');
{
  const s = fresh();
  s.confirmMapping({ group_id: '40002', group_openid: 'OPENID_H' });
  s.feed(mk({ origin: 'onebot', groupId: '40002', userId: '10002', text: '晚安', receivedAt: T0 + 100 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_H', userOpenid: 'U_ONLY', text: '晚安', receivedAt: T0 }));
  check('喂消息不产生用户映射', s.userByQq('10002') === undefined);

  check('显式写入成功', s.upsertUser({ user_id: '10002', user_openid: 'U_ONLY', source: 'manual' }) === true);
  check('写入后能按 QQ 号查', s.userByQq('10002')?.user_openid === 'U_ONLY', s.userByQq('10002'));
  check('写入后能按 openid 反查', s.userByOpenid('U_ONLY')?.user_id === '10002', s.userByOpenid('U_ONLY'));
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
