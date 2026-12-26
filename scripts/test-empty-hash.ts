/**
 * 验证空指纹修复：纯图片/纯表情消息不再参与配对。
 *
 * 背景：normalizeText 会删掉 [图片]/[表情] 这类占位符，导致纯媒体消息
 * 归一化成空串。修复前空串照常算 sha1（固定值 da39a3ee5e6b4b0d），
 * 于是所有纯媒体消息共享同一指纹，两条无关消息会被认成同一条，
 * 把不相干的两个群绑成映射——发错群收不回来。
 */

import { contentHash, normalizeText, MappingStore } from '../src/route/mapping.ts';
import type { UnifiedMessage } from '../src/types/index.ts';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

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

console.log('=== 一、contentHash 对空内容返回空串 ===');

check('空串 → 空串', contentHash('') === '', contentHash(''));
check('纯空格 → 空串', contentHash('   ') === '', contentHash('   '));
check('纯全角空格 → 空串', contentHash('\u3000\u3000') === '', contentHash('\u3000\u3000'));
check('纯 [图片] → 空串', contentHash('[图片]') === '', contentHash('[图片]'));
check('纯 [表情] → 空串', contentHash('[表情]') === '', contentHash('[表情]'));
check('多个占位符 → 空串', contentHash('[图片][表情][语音]') === '', contentHash('[图片][表情][语音]'));
check('CQ 码图片 → 空串', contentHash('[CQ:image,file=abc.jpg]') === '', contentHash('[CQ:image,file=abc.jpg]'));

console.log('=== 二、有文本时指纹正常 ===');

const h1 = contentHash('这里是测试群');
check('有内容 → 非空', h1 !== '', h1);
check('长度 16', h1.length === 16, h1);
check('同样的内容 → 同样的指纹', contentHash('这里是测试群') === h1, contentHash('这里是测试群'));
check('不同内容 → 不同指纹', contentHash('这里是测试群') !== contentHash('这里是别的群'));

console.log('=== 三、文本 + 占位符仍能配对 ===');

check(
  '[图片]你好 与 你好 指纹一致',
  contentHash('[图片]你好') === contentHash('你好'),
  `${contentHash('[图片]你好')} vs ${contentHash('你好')}`
);
check(
  '你好[表情] 与 你好 指纹一致',
  contentHash('你好[表情]') === contentHash('你好')
);

console.log('=== 四、两条纯图片消息不会被配成一对 ===');

function mkMsg(over: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    id: 'x',
    origin: 'onebot',
    groupId: undefined,
    groupOpenid: undefined,
    userId: undefined,
    userOpenid: undefined,
    nickname: undefined,
    text: '',
    receivedAt: Date.now(),
    raw: {},
    ...over,
  } as UnifiedMessage;
}

// 每次从空表开始：MappingStore 构造时会读磁盘上的旧文件，
// 上次运行残留会让「新建映射」变成「更新已有映射」，返回值随之变成 undefined。
const linkFile = path.join(os.tmpdir(), `test-empty-hash-${process.pid}.json`);
try { fs.unlinkSync(linkFile); } catch { /* 本来就不存在 */ }

const table = new MappingStore({ file: linkFile, windowMs: 5000, queueSize: 200 });

const t0 = 1_700_000_000_000;

// A 群（OneBot 侧）发了一张图
const r1 = table.feed(
  mkMsg({
    origin: 'onebot',
    groupId: '111111',
    userId: '1001',
    text: '[图片]',
    receivedAt: t0,
  })
);
check('纯图片 OneBot 侧不产生映射', r1 === undefined, r1);

// B 群（官方侧）在同一时刻也发了一张图
const r2 = table.feed(
  mkMsg({
    origin: 'official',
    groupOpenid: 'OPENID_OTHER',
    userOpenid: 'UOPENID_OTHER',
    text: '[图片]',
    receivedAt: t0 + 200,
  })
);
check('纯图片官方侧不产生映射（修复前这里会误配）', r2 === undefined, r2);

check('映射表里没有凭空出现的群', table.all().length === 0, table.all().length);

console.log('=== 五、正常文本不被误判为空指纹（不误伤） ===');

const ok1 = table.feed(
  mkMsg({
    origin: 'onebot',
    groupId: '222222',
    userId: '1002',
    text: '真实的一句话',
    receivedAt: t0 + 10_000,
  })
);
check('OneBot 侧不自动建映射', ok1 === undefined, ok1);

const ok2 = table.feed(
  mkMsg({
    origin: 'official',
    groupOpenid: 'OPENID_222',
    userOpenid: 'UOPENID_222',
    text: '真实的一句话',
    receivedAt: t0 + 10_400,
  })
);
check('官方侧也不自动建映射（同文不是群身份证据）', ok2 === undefined, ok2);
check('映射表仍为空', table.all().length === 0, table.all().length);
check('两条都进了队列（说明哈希非空，不是被当空指纹丢掉）', table.pendingStat().count === 2, table.pendingStat().count);

// 建群映射只能靠人工确认
const confirmed = table.confirmMapping({ group_id: '222222', group_openid: 'OPENID_222' });
check('人工确认后映射才存在', confirmed.ok, confirmed.reason);
check('配到的群号正确', table.byGroupId('222222')?.group_id === '222222', table.byGroupId('222222'));
check('配到的 openid 正确', table.byGroupId('222222')?.group_openid === 'OPENID_222', table.byGroupId('222222'));
check('映射表现在有 1 个', table.all().length === 1, table.all().length);

console.log('=== 六、归一化本身的边界 ===');

check('纯空归一化后为空串', normalizeText('') === '');
check('只有 @ 前缀归一化后为空', normalizeText('@某人 ') === '', JSON.stringify(normalizeText('@某人 ')));
check('空白全删', normalizeText('你 好') === '你好', normalizeText('你 好'));

try { fs.unlinkSync(linkFile); } catch { /* ignore */ }

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
