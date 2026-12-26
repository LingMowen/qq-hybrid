/**
 * 验证群档位（capability）按事件类型判定，而不是写死 L1。
 *
 * 背景：原来建映射时 `capability` 硬编码 `'L1'`，注释理由是「能被动配对说明
 * 这个群会给全量消息」。这不成立——官方腿对每个群的权限逐群不同：
 * - 收到 `GROUP_MESSAGE_CREATE`  → 这个群推全量，L1
 * - 收到 `GROUP_AT_MESSAGE_CREATE` → 只有被 @ 才推，L2
 *
 * 判错档位的后果：把 L2 群标成 L1，上层以为能收到所有消息，实际只有 @ 才来，
 * 于是"没有新消息"被误当成"没人说话"，问题永远查不出来。
 *
 * H01 之后建立映射只有一条路径：挑战串产出**候选**，人工调 `confirmMapping()` 落定。
 * 所以本脚本每条用例都走「issueChallenge → 两路观测 → 候选 → confirmMapping」，
 * 不再依赖「同文撞上自动配对」。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MappingStore } from '../src/route/mapping.ts';
import type { GroupLink } from '../src/route/mapping.ts';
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
  const f = path.join(os.tmpdir(), `test-cap-${process.pid}-${seq}.json`);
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

/** 走完挑战：OneBot 侧看到探针 → 官方侧认领 → 取候选（不落定）。 */
function claim(s: MappingStore, groupId: string, openid: string, atOnly: boolean, at = T0) {
  const { nonce } = s.issueChallenge(groupId);
  s.feed(mk({ origin: 'onebot', groupId, text: nonce, receivedAt: at }));
  s.feed(mk({ origin: 'official', groupOpenid: openid, text: nonce, atOnly, receivedAt: at + 100 }));
  return s.pendingChallenges().find((c) => c.group_id === groupId && c.group_openid === openid);
}

/** 挑战 → 候选 → 人工确认，返回落定后的映射。 */
function bindViaChallenge(
  s: MappingStore,
  groupId: string,
  openid: string,
  atOnly: boolean,
  at = T0
): GroupLink | undefined {
  const c = claim(s, groupId, openid, atOnly, at);
  if (!c) return undefined;
  const r = s.confirmMapping({ group_id: groupId, group_openid: openid, capability: c.capability });
  return r.ok ? s.byGroupId(groupId) : undefined;
}

console.log('=== 一、官方侧是全量消息 → L1 ===');
{
  const s = fresh();
  const c = claim(s, '10001', 'OPEN_L1', false);
  check('产出候选', c !== undefined, c);
  check('候选档位是 L1', c?.capability === 'L1', c?.capability);
  check('候选不算映射', s.all().length === 0, s.all());

  const link = bindViaChallenge(s, '10001', 'OPEN_L1', false, T0 + 1000);
  check('确认后档位 L1', link?.capability === 'L1', link?.capability);
}

console.log('=== 二、官方侧是 @ 触发 → L2 ===');
{
  const s = fresh();
  const c = claim(s, '10002', 'OPEN_L2', true);
  check('候选档位是 L2（不再写死 L1）', c?.capability === 'L2', c?.capability);

  const link = bindViaChallenge(s, '10002', 'OPEN_L2', true, T0 + 1000);
  check('确认后档位 L2', link?.capability === 'L2', link?.capability);
}

console.log('=== 三、官方侧那条晚到，档位仍取官方侧 ===');
{
  const s = fresh();
  const { nonce } = s.issueChallenge('10003');
  s.feed(mk({ origin: 'onebot', groupId: '10003', text: nonce, receivedAt: T0 }));
  // 官方侧 300ms 后才认领
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_L2B', text: nonce, atOnly: true, receivedAt: T0 + 300 }));

  const [c] = s.pendingChallenges();
  check('产生候选', c !== undefined, c);
  check('档位取官方侧那条的 atOnly → L2', c?.capability === 'L2', c?.capability);
  check('OneBot 侧先看到过 → seen_onebot 为真', c?.seen_onebot === true);
}

console.log('=== 四、已有 L2 映射，后来收到全量消息 → 人工确认后升为 L1 ===');
{
  const s = fresh();
  const first = bindViaChallenge(s, '10004', 'OPEN_UP', true, T0);
  check('先建出 L2 映射', first?.capability === 'L2', first?.capability);

  // 同一群又来一条全量消息（没人 @ 也来了）：候选档位应为 L1，但不会自己改映射
  const c = claim(s, '10004', 'OPEN_UP', false, T0 + 10_000);
  check('候选档位 L1', c?.capability === 'L1', c?.capability);
  check('候选阶段不自动改档位', s.byGroupId('10004')?.capability === 'L2', s.byGroupId('10004')?.capability);

  const r = s.confirmMapping({ group_id: '10004', group_openid: 'OPEN_UP', capability: 'L1' });
  check('人工确认成功', r.ok, r.reason);
  const after = s.byGroupId('10004');
  check('档位升级为 L1', after?.capability === 'L1', after?.capability);
  check('群 openid 没变', after?.group_openid === 'OPEN_UP', after?.group_openid);
  check('不产生重复记录', s.all().length === 1, s.all());
}

console.log('=== 五、已有 L1 映射，官方侧再来 @ 消息 → 映射不自己被降级 ===');
{
  const s = fresh();
  const first = bindViaChallenge(s, '10005', 'OPEN_KEEP', false, T0);
  check('初始 L1', first?.capability === 'L1', first?.capability);

  // 后来一条 @ 消息：候选会是 L2，但没人确认就不许改表
  const c = claim(s, '10005', 'OPEN_KEEP', true, T0 + 20_000);
  check('候选档位 L2', c?.capability === 'L2', c?.capability);
  check('映射仍保持 L1（需人工确认才变）', s.byGroupId('10005')?.capability === 'L1', s.byGroupId('10005')?.capability);
}

console.log('=== 六、OneBot 侧的消息不参与档位判定 ===');
{
  const s = fresh();
  const { nonce } = s.issueChallenge('10006');
  // OneBot 侧不会带 atOnly；就算调用方误塞了也不能影响档位
  s.feed(mk({ origin: 'onebot', groupId: '10006', atOnly: true, text: nonce, receivedAt: T0 }));
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_SIDE', text: nonce, atOnly: false, receivedAt: T0 + 200 }));

  const [c] = s.pendingChallenges();
  check('档位 L1（只看官方侧那条）', c?.capability === 'L1', c?.capability);
}

console.log('=== 七、没有可信探针时，官方侧 @ 消息既不自建档位也不自建映射 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_ORPHAN', text: '随手一句话', atOnly: true, receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '10007', text: '随手一句话', receivedAt: T0 + 200 }));

  check('不得建映射（同文不再自动配对）', s.all().length === 0, s.all());
  check('没有候选', s.pendingChallenges().length === 0);
  check('反查也拿不到 openid', s.byGroupId('10007') === undefined);
}

console.log('=== 八、探针发错群：候选带着反证直接作废 ===');
{
  const s = fresh();
  const { nonce } = s.issueChallenge('10008');
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_W', text: nonce, atOnly: false, receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '88888', text: nonce, receivedAt: T0 + 100 }));

  check('候选被抹掉（不给运维递有反证的提案）', s.pendingChallenges().length === 0);
  check('映射表仍为空', s.all().length === 0);
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
