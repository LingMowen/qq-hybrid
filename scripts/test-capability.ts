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

console.log('=== 一、官方侧是全量消息 → L1 ===');
{
  const s = fresh();
  s.feed(
    mk({
      origin: 'official',
      groupOpenid: 'OPEN_L1',
      userOpenid: 'U1',
      text: '全量群里说的话',
      atOnly: false,
      receivedAt: T0,
    })
  );
  const link = s.feed(
    mk({ origin: 'onebot', groupId: '10001', userId: 'u1', text: '全量群里说的话', receivedAt: T0 + 200 })
  );

  check('配对成功', link !== undefined, link);
  check('档位是 L1', link?.capability === 'L1', link?.capability);
}

console.log('=== 二、官方侧是 @ 触发 → L2 ===');
{
  const s = fresh();
  s.feed(
    mk({
      origin: 'official',
      groupOpenid: 'OPEN_L2',
      userOpenid: 'U2',
      text: '@机器人 你好',
      atOnly: true,
      receivedAt: T0,
    })
  );
  const link = s.feed(
    mk({ origin: 'onebot', groupId: '10002', userId: 'u2', text: '@机器人 你好', receivedAt: T0 + 200 })
  );

  check('配对成功', link !== undefined, link);
  check('档位是 L2（不再写死 L1）', link?.capability === 'L2', link?.capability);
}

console.log('=== 三、官方侧那条是 pending（OneBot 后到），档位仍取官方侧 ===');
{
  const s = fresh();
  // 先来 @ 消息
  s.feed(
    mk({
      origin: 'official',
      groupOpenid: 'OPEN_L2B',
      userOpenid: 'U3',
      text: '只at我',
      atOnly: true,
      receivedAt: T0,
    })
  );
  // OneBot 侧后到，此时最佳候选是那条 pending
  const link = s.feed(
    mk({ origin: 'onebot', groupId: '10003', userId: 'u3', text: '只at我', receivedAt: T0 + 300 })
  );

  check('配对成功', link !== undefined, link);
  check('档位取自 pending 里的 atOnly → L2', link?.capability === 'L2', link?.capability);
}

console.log('=== 四、已有 L2 映射，后来收到全量消息 → 升级为 L1 ===');
{
  const s = fresh();
  // 先靠 @ 消息建出 L2 映射
  s.feed(
    mk({ origin: 'official', groupOpenid: 'OPEN_UP', userOpenid: 'U4', text: '第一次at', atOnly: true, receivedAt: T0 })
  );
  s.feed(mk({ origin: 'onebot', groupId: '10004', userId: 'u4', text: '第一次at', receivedAt: T0 + 100 }));

  const before = s.byGroupId('10004');
  check('先建出 L2 映射', before?.capability === 'L2', before?.capability);

  // 再收到同一群的全量消息（没人 @ 也来了）
  s.feed(
    mk({
      origin: 'official',
      groupOpenid: 'OPEN_UP',
      userOpenid: 'U5',
      text: '没人at也来了',
      atOnly: false,
      receivedAt: T0 + 10_000,
    })
  );
  s.feed(mk({ origin: 'onebot', groupId: '10004', userId: 'u5', text: '没人at也来了', receivedAt: T0 + 10_100 }));

  const after = s.byGroupId('10004');
  check('档位升级为 L1', after?.capability === 'L1', after?.capability);
  check('群 openid 没变', after?.group_openid === 'OPEN_UP', after?.group_openid);
}

console.log('=== 五、已有 L1 映射，只收到 @ 消息 → 不降级 ===');
{
  const s = fresh();
  // 先建 L1
  s.feed(
    mk({ origin: 'official', groupOpenid: 'OPEN_KEEP', userOpenid: 'U6', text: '全量1', atOnly: false, receivedAt: T0 })
  );
  s.feed(mk({ origin: 'onebot', groupId: '10005', userId: 'u6', text: '全量1', receivedAt: T0 + 100 }));
  check('初始 L1', s.byGroupId('10005')?.capability === 'L1', s.byGroupId('10005')?.capability);

  // 后来一条 @ 消息（说明至少此刻是按 @ 给的，但不代表群降级了）
  s.feed(
    mk({ origin: 'official', groupOpenid: 'OPEN_KEEP', userOpenid: 'U7', text: 'at我一下', atOnly: true, receivedAt: T0 + 20_000 })
  );
  s.feed(mk({ origin: 'onebot', groupId: '10005', userId: 'u7', text: 'at我一下', receivedAt: T0 + 20_100 }));

  check('保持 L1（只升不降）', s.byGroupId('10005')?.capability === 'L1', s.byGroupId('10005')?.capability);
}

console.log('=== 六、OneBot 侧的消息不该携带 atOnly，档位看官方侧 ===');
{
  const s = fresh();
  // OneBot 侧不会被 @ 影响，atOnly 应为 undefined
  s.feed(mk({ origin: 'onebot', groupId: '10006', userId: 'u8', text: 'side注意', receivedAt: T0 }));
  // 官方侧全量
  const link = s.feed(
    mk({ origin: 'official', groupOpenid: 'OPEN_SIDE', userOpenid: 'U8', text: 'side注意', atOnly: false, receivedAt: T0 + 200 })
  );

  check('配对成功', link !== undefined, link);
  check('档位 L1（取官方侧那条的 atOnly）', link?.capability === 'L1', link?.capability);
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
