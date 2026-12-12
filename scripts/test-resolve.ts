/**
 * 验证 resolveIdentifiers：官方侧只带 openid 的消息，能否补回真实群号 / QQ 号。
 *
 * 为什么需要这一步：官方腿收到的消息只有 group_openid 和 member_openid，
 * 插件里拿到的却是群号和 QQ 号。不补的话，插件按 QQ 号查配置（白名单、
 * 管理员名单、禁言名单）全部查不到，看起来像"配置没生效"。
 *
 * 这个脚本原来只 console.log 打印结果、没有任何断言，等于没测。现在改成
 * 用独立的临时映射文件（不碰真实 data/group-links.json），并把四个场景都断言。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HybridCore } from '../src/core/index.ts';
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

// ── 独立的映射文件，不碰真实数据 ──
const file = path.join(os.tmpdir(), `test-resolve-${process.pid}.json`);
try {
  fs.unlinkSync(file);
} catch {
  /* 不存在 */
}

const mapping = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

const GROUP_ID = '1106748379';
const GROUP_OPENID = 'C647DE8F888E91E0F59AF15719946A7B';
const USER_ID = '778741648';
const USER_OPENID = 'B57B86BCB83230DD07A7B63D481B6961';

// 塞进两条已知映射（模拟"已经配对过"）
mapping.upsert({
  group_id: GROUP_ID,
  group_openid: GROUP_OPENID,
  capability: 'L1',
  source: 'pair',
  confidence: 'high',
  createdAt: 0,
  updatedAt: 0,
});
mapping.upsertUser({
  user_id: USER_ID,
  user_openid: USER_OPENID,
  nickname: '凌墨问',
  source: 'pair',
});

// 借用真实实例的原型方法，不启动网络
const core = Object.create(HybridCore.prototype) as { mapping: MappingStore; resolveIdentifiers(m: UnifiedMessage): void };
core.mapping = mapping;

function mk(over: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    id: 'x',
    origin: 'official',
    kind: 'group',
    text: '测试',
    raw: {},
    receivedAt: Date.now(),
    ...over,
  } as UnifiedMessage;
}

console.log('=== 一、已配对的群 + 已配对的用户：两个都补上 ===');
{
  const msg = mk({ groupOpenid: GROUP_OPENID, userOpenid: USER_OPENID });
  core.resolveIdentifiers(msg);
  check('补出了群号', msg.groupId === GROUP_ID, msg.groupId);
  check('补出了 QQ 号', msg.userId === USER_ID, msg.userId);
  check('原 openid 保留（不销毁证据）', msg.groupOpenid === GROUP_OPENID && msg.userOpenid === USER_OPENID);
}

console.log('=== 二、已配对的群 + 没配对过的群友：只补群号 ===');
{
  const msg = mk({ groupOpenid: GROUP_OPENID, userOpenid: 'AAAA1111BBBB2222CCCC3333DDDD4444' });
  core.resolveIdentifiers(msg);
  check('补出了群号', msg.groupId === GROUP_ID, msg.groupId);
  check('QQ 号仍然为空（不瞎猜）', msg.userId === undefined, msg.userId);
  check('陌生人的 openid 保留', msg.userOpenid === 'AAAA1111BBBB2222CCCC3333DDDD4444');
}

console.log('=== 三、没配对过的群 + 已配对的用户：只补 QQ 号 ===');
{
  const msg = mk({ groupOpenid: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF', userOpenid: USER_OPENID });
  core.resolveIdentifiers(msg);
  check('群号仍然为空（不瞎猜）', msg.groupId === undefined, msg.groupId);
  check('补出了 QQ 号', msg.userId === USER_ID, msg.userId);
}

console.log('=== 四、OneBot 消息本来就带真实号：不能被改动 ===');
{
  const msg = mk({ origin: 'onebot', groupId: GROUP_ID, userId: USER_ID });
  core.resolveIdentifiers(msg);
  check('群号不变', msg.groupId === GROUP_ID, msg.groupId);
  check('QQ 号不变', msg.userId === USER_ID, msg.userId);
}

console.log('=== 五、已经有 groupId 时不覆盖（官方侧 group_openid 可能对不上已学到的）===');
{
  // 这条带着一个"错的" openid，但已经有正确群号
  const msg = mk({ groupId: '999999', groupOpenid: GROUP_OPENID, userOpenid: USER_OPENID });
  core.resolveIdentifiers(msg);
  check('已有的 groupId 保持不变', msg.groupId === '999999', msg.groupId);
  check('QQ 号仍被补上', msg.userId === USER_ID, msg.userId);
}

console.log('=== 六、私聊消息（没有 groupOpenid）：只补用户 ===');
{
  const msg = mk({ kind: 'private', groupOpenid: undefined, userOpenid: USER_OPENID });
  core.resolveIdentifiers(msg);
  check('没有群号', msg.groupId === undefined, msg.groupId);
  check('补出了 QQ 号', msg.userId === USER_ID, msg.userId);
}

console.log('=== 七、senderKey：已配对用户 → 用真实 QQ 号 ===');
{
  const msg = mk({ groupOpenid: GROUP_OPENID, userOpenid: USER_OPENID });
  core.resolveIdentifiers(msg);
  check('senderKey 是 QQ 号', msg.senderKey === USER_ID, msg.senderKey);
  check('senderIsQq 为 true', msg.senderIsQq === true, msg.senderIsQq);
}

console.log('=== 八、senderKey：没配对过的用户 → 用 openid 顶着 ===');
{
  const stranger = 'AAAA1111BBBB2222CCCC3333DDDD4444';
  const msg = mk({ groupOpenid: GROUP_OPENID, userOpenid: stranger });
  core.resolveIdentifiers(msg);
  check('senderKey 是 openid（不是空）', msg.senderKey === stranger, msg.senderKey);
  check('senderIsQq 为 false（明确告知不是 QQ 号）', msg.senderIsQq === false, msg.senderIsQq);
  check('userId 仍为空（不把 openid 塞进 QQ 号字段）', msg.userId === undefined, msg.userId);
}

console.log('=== 九、senderKey：同一个陌生人在不同群 → 标识一致 ===');
{
  // openid 是用户维度的，群不同不影响
  const a = mk({ groupOpenid: GROUP_OPENID, userOpenid: 'STRANGER_X' });
  const b = mk({ groupOpenid: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF', userOpenid: 'STRANGER_X' });
  core.resolveIdentifiers(a);
  core.resolveIdentifiers(b);
  check('两个群拿到的 senderKey 相同', a.senderKey === b.senderKey && a.senderKey === 'STRANGER_X', {
    a: a.senderKey,
    b: b.senderKey,
  });
}

console.log('=== 十、senderKey：什么都没有时是空串，不是 undefined ===');
{
  const msg = mk({});
  core.resolveIdentifiers(msg);
  check('senderKey 是空字符串', msg.senderKey === '', JSON.stringify(msg.senderKey));
  check('senderIsQq 为 false', msg.senderIsQq === false, msg.senderIsQq);
}

console.log('=== 七、什么都没有：不报错、不臆造 ===');
{
  const msg = mk({});
  let threw = false;
  try {
    core.resolveIdentifiers(msg);
  } catch {
    threw = true;
  }
  check('不抛异常', threw === false);
  check('没有臆造群号', msg.groupId === undefined);
  check('没有臆造 QQ 号', msg.userId === undefined);
}

// 清理临时文件
try {
  fs.unlinkSync(file);
} catch {
  /* 已删或不存在 */
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
