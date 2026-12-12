/**
 * 验证配对歧义检测。
 *
 * 背景：原来只取「时间差最小」那条候选。两条候选时间差几乎一样近时，
 * 「最小」只是数组顺序的巧合，等于在猜。猜错的后果是把两个不相干的群
 * 绑在一起，之后发往 A 群的消息全进了 B 群。
 *
 * 现在的规则：
 * - 只有「另一个候选属于**不同**的 key，且时间差与最佳相差 < 200ms」才算歧义；
 * - 有歧义就不配对，这条消息入队等下次机会；
 * - 同一个 key 的重复候选（同侧重发）选谁都一样，不算歧义。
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
    text: '',
    receivedAt: 0,
    raw: {},
    ...over,
  } as UnifiedMessage;
}

const T0 = 1_700_000_000_000;
const TEXT = '同一句话';

console.log('=== 一、只有一条候选：正常配对 ===');
{
  const s = fresh();
  // 官方侧先到
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_A', userOpenid: 'U_A', text: TEXT, receivedAt: T0 }));
  // OneBot 侧 300ms 后到
  const link = s.feed(mk({ origin: 'onebot', groupId: '111', userId: 'u1', text: TEXT, receivedAt: T0 + 300 }));

  check('配对成功', link !== undefined, link);
  check('群号正确', link?.group_id === '111', link?.group_id);
  check('openid 正确', link?.group_openid === 'OPENID_A', link?.group_openid);
}

console.log('=== 二、两条候选不同群、时间几乎一样：拒绝配对 ===');
{
  const s = fresh();
  // 两个不同的官方群，同一条文本，相差仅 50ms
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_A', userOpenid: 'U_A', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_B', userOpenid: 'U_B', text: TEXT, receivedAt: T0 + 50 }));

  // OneBot 侧 200ms 后到，不知道该配哪个
  const link = s.feed(mk({ origin: 'onebot', groupId: '222', userId: 'u2', text: TEXT, receivedAt: T0 + 200 }));

  check('不建立映射（有歧义）', link === undefined, link);
  check('映射表仍为空', s.all().length === 0, s.all().length);
  check('这条消息入队等下次', s.pendingStat().count === 3, s.pendingStat().count);
}

console.log('=== 三、同一群重发，时间也接近：不算歧义 ===');
{
  const s = fresh();
  // 同一个官方群推来两条（内容相同，可能是协议端重发）
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_SAME', userOpenid: 'U_S', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_SAME', userOpenid: 'U_S', text: TEXT, receivedAt: T0 + 30 }));

  const link = s.feed(mk({ origin: 'onebot', groupId: '333', userId: 'u3', text: TEXT, receivedAt: T0 + 100 }));

  check('正常配对（同群重复不算歧义）', link !== undefined, link);
  check('群号正确', link?.group_id === '333', link?.group_id);
  check('openid 正确', link?.group_openid === 'OPENID_SAME', link?.group_openid);
}

console.log('=== 四、两条候选不同群、时间差已拉开：选最近 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_FAR', userOpenid: 'U_F', text: TEXT, receivedAt: T0 }));
  // 第二条离 OneBot 的消息（T0+1500）只差 200ms，第一条差 1500ms
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_NEAR', userOpenid: 'U_N', text: TEXT, receivedAt: T0 + 1300 }));

  const link = s.feed(mk({ origin: 'onebot', groupId: '444', userId: 'u4', text: TEXT, receivedAt: T0 + 1500 }));

  check('配对成功', link !== undefined, link);
  check('选到时间更近的那个 openid', link?.group_openid === 'OPENID_NEAR', link?.group_openid);
  check('群号正确', link?.group_id === '444', link?.group_id);
}

console.log('=== 五、候选超过 2 个，只有同群重复：仍然只配一次 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_X', userOpenid: 'U_X', text: TEXT, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_X', userOpenid: 'U_X', text: TEXT, receivedAt: T0 + 20 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_X', userOpenid: 'U_X', text: TEXT, receivedAt: T0 + 40 }));

  const link = s.feed(mk({ origin: 'onebot', groupId: '555', userId: 'u5', text: TEXT, receivedAt: T0 + 100 }));
  check('配对成功', link !== undefined, link);
  check('映射表只有 1 个群', s.all().length === 1, s.all().length);
}

console.log('=== 六、不同文本不会被配成一对（回归） ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPENID_T', userOpenid: 'U_T', text: '甲', receivedAt: T0 }));
  const link = s.feed(mk({ origin: 'onebot', groupId: '666', userId: 'u6', text: '乙', receivedAt: T0 + 100 }));
  check('不同内容不配对', link === undefined, link);
  check('映射表仍为空', s.all().length === 0, s.all().length);
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
