/**
 * 验证写盘次数：热路径不许每条消息写盘，且一次动作只写一次。
 *
 * 背景：`flush()` 是 writeFileSync + renameSync。曾经配对成功时会依次写群映射和
 * 用户映射，各调一次 `flush()`，就是两次写盘，两次之间还留半成品状态。
 *
 * H01 之后 feed 不再写群映射，所以这里盯三件事：
 * 1. 双路同文到达（热路径）→ 一次盘都不写；
 * 2. `confirmMapping()` 落定一个群 → 只写一次；
 * 3. 已确认群里学到用户映射 → 一次 feed 只写一次（群映射和用户映射合批）。
 *
 * 做法：把 fs.writeFileSync / fs.renameSync 打桩计数。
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

// ── 打桩计数 ──
let writes = 0;
let renames = 0;
const realWrite = fs.writeFileSync;
const realRename = fs.renameSync;
(fs as unknown as { writeFileSync: unknown }).writeFileSync = (...a: unknown[]) => {
  writes++;
  return (realWrite as (...x: unknown[]) => unknown)(...a);
};
(fs as unknown as { renameSync: unknown }).renameSync = (...a: unknown[]) => {
  renames++;
  return (realRename as (...x: unknown[]) => unknown)(...a);
};

let seq = 0;
function fresh(): string {
  seq++;
  const f = path.join(os.tmpdir(), `test-flush-${process.pid}-${seq}.json`);
  try {
    fs.unlinkSync(f);
  } catch {
    /* 不存在 */
  }
  return f;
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

console.log('=== 一、双路同文到达（热路径）：一次盘都不写 ===');
{
  const file = fresh();
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

  writes = 0;
  renames = 0;
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_A', userOpenid: 'U_A', text: '你好', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1001', userId: 'u1', text: '你好', receivedAt: T0 + 200 }));

  check('不写盘（同文不再产生映射）', writes === 0, `writes=${writes}`);
  check('不 rename', renames === 0, `renames=${renames}`);
  check('内存里也没有映射', s.all().length === 0, s.all().length);
}

console.log('=== 二、confirmMapping 落定：只写一次盘 ===');
{
  const file = fresh();
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

  writes = 0;
  renames = 0;
  const r = s.confirmMapping({ group_id: '1002', group_openid: 'OPEN_B' });
  check('确认成功', r.ok, r.reason);
  check('writeFileSync 只调 1 次', writes === 1, `writes=${writes}`);
  check('renameSync 只调 1 次', renames === 1, `renames=${renames}`);
}

console.log('=== 三、已确认群里双路同文：一次盘都不写，也不写用户映射 ===');
{
  const file = fresh();
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  s.confirmMapping({ group_id: '1003', group_openid: 'OPEN_C' });

  writes = 0;
  renames = 0;
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_C', userOpenid: 'U_C', text: '内容X', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1003', userId: 'u3', text: '内容X', receivedAt: T0 + 100 }));

  check('不写用户映射（同文不证明身份）', s.userByQq('u3') === undefined, s.userByQq('u3'));
  check('两次 feed 合计 0 次写盘', writes === 0, `writes=${writes}`);
  check('群映射没被覆盖', s.byGroupId('1003')?.group_openid === 'OPEN_C', s.byGroupId('1003'));

  // 显式写入才落盘，且只落一次
  writes = 0;
  renames = 0;
  s.upsertUser({ user_id: 'u3', user_openid: 'U_C', source: 'manual' });
  check('显式 upsertUser 写一次盘', writes === 1, `writes=${writes}`);
  check('显式写入后查得到', s.userByQq('u3')?.user_openid === 'U_C', s.userByQq('u3'));
}

console.log('=== 四、未确认群同文：不学、不写盘 ===');
{
  const file = fresh();
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

  writes = 0;
  renames = 0;
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_D', userOpenid: 'U_D', text: '没人确认', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1004', userId: 'u4', text: '没人确认', receivedAt: T0 + 100 }));

  check('没有腾出映射', s.all().length === 0, s.all().length);
  check('也没有用户映射', s.userByQq('u4') === undefined, s.userByQq('u4'));
  check('一次盘都没写', writes === 0, `writes=${writes}`);
}

console.log('=== 五、单独的 upsertUser（非 feed 路径）仍会立刻落盘 ===');
{
  const file = fresh();
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

  writes = 0;
  renames = 0;
  s.upsertUser({ user_id: 'u9', user_openid: 'U_9', source: 'manual' });
  check('外部直接调用会立即写盘', writes === 1, `writes=${writes}`);
}

console.log('=== 六、落盘后重新加载，数据完整 ===');
{
  const file = fresh();
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  s.confirmMapping({ group_id: '1006', group_openid: 'OPEN_F' });
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_F', userOpenid: 'U_F', text: '落盘验证', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1006', userId: 'u6', text: '落盘验证', receivedAt: T0 + 100 }));
  s.upsertUser({ user_id: 'u6', user_openid: 'U_F', source: 'manual' });

  const s2 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  check('重新加载后群映射还在', s2.byGroupId('1006')?.group_openid === 'OPEN_F', s2.byGroupId('1006'));
  check('重新加载后用户映射还在（显式写入的那条）', s2.userByQq('u6')?.user_openid === 'U_F', s2.userByQq('u6'));
  check('群档位随映射一起存', s2.byGroupId('1006')?.capability !== undefined, s2.byGroupId('1006'));
}

// 还原
(fs as unknown as { writeFileSync: unknown }).writeFileSync = realWrite;
(fs as unknown as { renameSync: unknown }).renameSync = realRename;

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
