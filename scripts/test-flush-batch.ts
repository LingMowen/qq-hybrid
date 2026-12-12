/**
 * 验证配对成功只落盘一次。
 *
 * 背景：配对成功时会同时写群映射（`upsert`）和用户映射（`upsertUser`），
 * 两者各自调 `flush()`，就是两次 writeFileSync + 两次 renameSync。
 * 消息是热路径，每条消息写两次盘既没用、又在两次写之间留下半成品状态。
 *
 * 做法：把 fs.writeFileSync / fs.renameSync 打桩计数，跑一次配对，断言次数。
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
function fresh(): MappingStore {
  seq++;
  const f = path.join(os.tmpdir(), `test-flush-${process.pid}-${seq}.json`);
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

console.log('=== 一、配对成功：只写一次盘 ===');
{
  const s = fresh();
  // 第一条只入队，不写盘
  writes = 0;
  renames = 0;
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_A', userOpenid: 'U_A', text: '你好', receivedAt: T0 }));
  check('只入队时不写盘', writes === 0, `writes=${writes}`);

  // 第二条触发配对：群映射 + 用户映射一起写，应合并成一次
  writes = 0;
  renames = 0;
  const link = s.feed(mk({ origin: 'onebot', groupId: '1001', userId: 'u1', text: '你好', receivedAt: T0 + 200 }));

  check('配对成功', link !== undefined, link);
  check('writeFileSync 只调 1 次', writes === 1, `writes=${writes}`);
  check('renameSync 只调 1 次', renames === 1, `renames=${renames}`);
}

console.log('=== 二、批量结束后数据完整落盘（群映射 + 用户映射都在）===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_B', userOpenid: 'U_B', text: '内容X', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1002', userId: 'u2', text: '内容X', receivedAt: T0 + 100 }));

  // 从内存看
  check('内存里有群映射', s.byGroupId('1002') !== undefined);
  check('内存里有用户映射', s.userByQq('u2') !== undefined);

  // 从磁盘看：新开一个同文件的实例重新读
  const file = path.join(os.tmpdir(), 'flush-reload-check.json');
  try {
    fs.unlinkSync(file);
  } catch {
    /* 不存在 */
  }
  const s2 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  s2.feed(mk({ origin: 'official', groupOpenid: 'OPEN_C', userOpenid: 'U_C', text: '落盘验证', receivedAt: T0 }));
  s2.feed(mk({ origin: 'onebot', groupId: '1003', userId: 'u3', text: '落盘验证', receivedAt: T0 + 100 }));

  const s3 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  check('重新加载后群映射还在', s3.byGroupId('1003')?.group_openid === 'OPEN_C', s3.byGroupId('1003'));
  check('重新加载后用户映射还在', s3.userByQq('u3')?.user_openid === 'U_C', s3.userByQq('u3'));
}

console.log('=== 三、已存在映射只更新证据：仍只写一次 ===');
{
  const s = fresh();
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_D', userOpenid: 'U_D', text: '第一次', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1004', userId: 'u4', text: '第一次', receivedAt: T0 + 100 }));

  writes = 0;
  renames = 0;
  // 第二次配对同一对群：走 existing 分支
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_D', userOpenid: 'U_D2', text: '第二次', receivedAt: T0 + 5000 }));
  s.feed(mk({ origin: 'onebot', groupId: '1004', userId: 'u4b', text: '第二次', receivedAt: T0 + 5100 }));

  check('仍然只写 1 次盘', writes === 1, `writes=${writes}`);
}

console.log('=== 四、不配对的消息完全不写盘 ===');
{
  const s = fresh();
  writes = 0;
  renames = 0;
  s.feed(mk({ origin: 'official', groupOpenid: 'OPEN_E', userOpenid: 'U_E', text: '没人回应', receivedAt: T0 }));
  s.feed(mk({ origin: 'onebot', groupId: '1005', userId: 'u5', text: '完全不同的内容', receivedAt: T0 + 100 }));

  check('没有配对成功', s.all().length === 0, s.all().length);
  check('一次盘都没写', writes === 0, `writes=${writes}`);
}

console.log('=== 五、单独的 upsertUser（非 feed 路径）仍会立刻落盘 ===');
{
  const s = fresh();
  writes = 0;
  renames = 0;
  s.upsertUser({ user_id: 'u9', user_openid: 'U_9', source: 'manual' });
  check('外部直接调用会立即写盘', writes === 1, `writes=${writes}`);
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
