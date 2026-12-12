/**
 * 验证映射文件损坏时不会静默清空。
 *
 * 修复前：read() 解析失败 → 返回空表 → 之后任意 upsert 触发 flush()
 * → 空表覆盖原文件 → 全部群映射永久丢失。而映射重建需要两条通道
 * 同时抓到同一条消息（其中一条现在还是掉线状态），等于这些群再也发不出消息。
 *
 * 修复后：解析失败先把原文件改名成 `<file>.corrupt-<时间戳>` 留证据，
 * 再从空表启动；连改名都失败则整轮只读，绝不覆盖。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MappingStore } from '../src/route/mapping.ts';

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-recover-'));
const file = path.join(dir, 'group-links.json');

const GOOD = {
  version: 1,
  groups: {
    '111111': {
      group_id: '111111',
      group_openid: 'OPENID_A',
      capability: 'L1',
      source: 'manual',
      confidence: 'high',
      createdAt: 1,
      updatedAt: 1,
    },
  },
  users: {},
};

console.log('=== 一、正常文件原样读出 ===');
fs.writeFileSync(file, JSON.stringify(GOOD), 'utf8');
{
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  check('读到 1 个群', s.all().length === 1, s.all().length);
  check('不是只读模式', s.isReadOnly === false);
  check('原文件仍在原位', fs.existsSync(file));
}

console.log('=== 二、损坏文件被保留，不被静默清空 ===');
fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
const CORRUPT_TEXT = fs.readFileSync(file, 'utf8');
{
  const s = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
  check('以空表启动', s.all().length === 0, s.all().length);
  check('不是只读模式（备份成功）', s.isReadOnly === false);

  // 关键：此时写一条新映射，不能把损坏的原文件内容吞掉
  s.upsert({
    group_id: '222222',
    group_openid: 'OPENID_B',
    capability: 'L1',
    source: 'pair',
    confidence: 'high',
    createdAt: 2,
    updatedAt: 2,
  });

  const files = fs.readdirSync(dir).filter((f) => f.includes('.corrupt-'));
  check('生成了 .corrupt- 备份', files.length === 1, files);

  const preserved = path.join(dir, files[0]);
  check(
    '备份内容与损坏原文完全一致',
    fs.readFileSync(preserved, 'utf8') === CORRUPT_TEXT,
    fs.readFileSync(preserved, 'utf8')
  );

  const now = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('新映射写进了新文件', Boolean(now.groups['222222']));
  check('新文件里没有旧的假数据', now.groups['111111'] === undefined);
}

console.log('=== 三、连备份都失败时进入只读，绝不覆盖 ===');
{
  // 用一份正常文件，直接打开只读开关，验证 flush() 不会动它。
  // （损坏文件的场景在第二组，那时原文件已被改名移走，不能再用同一个路径。）
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'map-ro-'));
  const f2 = path.join(dir2, 'group-links.json');
  const ORIGINAL = JSON.stringify(GOOD);
  fs.writeFileSync(f2, ORIGINAL, 'utf8');

  const s = new MappingStore({ file: f2, windowMs: 5000, queueSize: 200 });
  check('先读到原有 1 个群', s.all().length === 1, s.all().length);

  // 模拟「改名失败」：readOnly 由 read() 在备份失败时置位，
  // 这里直接置位以验证 flush() 的行为。
  (s as unknown as { readOnly: boolean }).readOnly = true;
  (s as unknown as { readOnlyWarned: boolean }).readOnlyWarned = false;

  const before = fs.readFileSync(f2, 'utf8');
  s.upsert({
    group_id: '333333',
    group_openid: 'OPENID_C',
    capability: 'L1',
    source: 'pair',
    confidence: 'high',
    createdAt: 3,
    updatedAt: 3,
  });
  const after = fs.readFileSync(f2, 'utf8');

  check('只读模式下文件一字未改', before === after, { before, after });
  check('文件仍是原来那份内容', after === ORIGINAL);
  check('内存里新增的映射仍在', s.all().length === 2, s.all().length);
  check('isReadOnly 为 true', s.isReadOnly === true);
}

console.log('=== 四、文件不存在时正常建新表 ===');
{
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'map-new-'));
  const f3 = path.join(dir3, 'nested', 'group-links.json');
  const s = new MappingStore({ file: f3, windowMs: 5000, queueSize: 200 });
  check('空表启动', s.all().length === 0);
  s.upsert({
    group_id: '444444',
    group_openid: 'OPENID_D',
    capability: 'L2',
    source: 'pair',
    confidence: 'medium',
    createdAt: 4,
    updatedAt: 4,
  });
  check('自动创建了目录与文件', fs.existsSync(f3));
  const back = new MappingStore({ file: f3, windowMs: 5000, queueSize: 200 });
  check('重新加载能读回来', back.all().length === 1, back.all().length);
  check('capability 保留', back.byGroupId('444444')?.capability === 'L2', back.byGroupId('444444')?.capability);
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
