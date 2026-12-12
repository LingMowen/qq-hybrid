/**
 * 映射配对的核心逻辑测试。
 *
 * 这里的每条断言都对应一个真实会踩的坑：
 * - 内容不完全一致（OneBot 带 CQ 码、官方带清理后的纯文本）
 * - 两条消息时间差太大，不能配对
 * - 同一侧的消息互相配对（会把群 A 和群 B 配到一起）
 * - 手工标注被自动学习覆盖
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MappingStore, normalizeText, contentHash } from '../src/route/mapping.ts';
import type { UnifiedMessage } from '../src/types/index.ts';

function tmpFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'qqh-map-'));
  return { file: join(dir, 'group-links.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function msg(over: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    id: 'x',
    origin: 'onebot',
    kind: 'group',
    text: '这里是测试群',
    raw: {},
    receivedAt: Date.now(),
    senderKey: '',
    senderIsQq: false,
    ...over,
  };
}

test('normalizeText 去掉 CQ 码与全部空白', () => {
  // 空白刻意全删而不是折叠：两侧对空白的处理不一致，删光才能吸收差异。
  assert.equal(normalizeText('[CQ:at,qq=3444282004] 你好  世界 '), '你好世界');
  assert.equal(normalizeText('  [CQ:face,id=1]  嗯 '), '嗯');
  assert.equal(normalizeText('@天童爱丽丝 你好'), '你好');
});

test('contentHash 对同一文本稳定，对不同文本不同', () => {
  const a = contentHash(normalizeText('[CQ:at,qq=1] 测试 '));
  const b = contentHash(normalizeText('测试'));
  assert.equal(a, b, '归一化后应该同哈希');
  assert.notEqual(contentHash('测试'), contentHash('测试2'));
});

test('两侧同内容、时间接近 → 配对成功并落盘', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();

    const r1 = store.feed(msg({ origin: 'onebot', groupId: '1106748379', userId: '778741648', receivedAt: t }));
    assert.equal(r1, undefined, '只有一侧时不该配对');

    const r2 = store.feed(
      msg({
        origin: 'official',
        groupOpenid: 'C647DE8F888E91E0F59AF15719946A7B',
        userOpenid: 'B57B86BCB83230DD07A7B63D481B6961',
        receivedAt: t + 300,
      })
    );

    assert.ok(r2, '第二侧到达应该配对');
    assert.equal(r2.group_id, '1106748379');
    assert.equal(r2.group_openid, 'C647DE8F888E91E0F59AF15719946A7B');
    assert.equal(r2.source, 'pair');
    assert.equal(r2.confidence, 'high', '300ms 内应判为 high');

    // 查表两个方向都要通
    assert.equal(store.byGroupId('1106748379')?.group_openid, 'C647DE8F888E91E0F59AF15719946A7B');
    assert.equal(store.byOpenid('C647DE8F888E91E0F59AF15719946A7B')?.group_id, '1106748379');

    // 用户映射也要学到
    assert.equal(store.userByQq('778741648')?.user_openid, 'B57B86BCB83230DD07A7B63D481B6961');
    assert.equal(store.userByOpenid('B57B86BCB83230DD07A7B63D481B6961')?.user_id, '778741648');
  } finally {
    cleanup();
  }
});

test('时间差超过窗口 → 不配对', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 1000, queueSize: 200 });
    const t = Date.now();

    store.feed(msg({ origin: 'onebot', groupId: '111', receivedAt: t }));
    const r = store.feed(msg({ origin: 'official', groupOpenid: 'AAA', receivedAt: t + 3000 }));

    assert.equal(r, undefined, '3 秒 > 1 秒窗口，不该配对');
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

test('同一侧的两条消息不会互相配对', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();

    store.feed(msg({ origin: 'onebot', groupId: '111', receivedAt: t }));
    const r = store.feed(msg({ origin: 'onebot', groupId: '222', receivedAt: t + 100 }));

    assert.equal(r, undefined, '同一侧不能配对，否则群号会错配');
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

test('内容不同 → 不配对', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();

    store.feed(msg({ origin: 'onebot', groupId: '111', text: '你好', receivedAt: t }));
    const r = store.feed(msg({ origin: 'official', groupOpenid: 'AAA', text: '再见', receivedAt: t + 100 }));
    assert.equal(r, undefined);
  } finally {
    cleanup();
  }
});

test('手工标注不会被自动学习覆盖', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

    store.upsert({
      group_id: '111',
      group_openid: 'MANUAL-OPENID',
      capability: 'L2',
      source: 'manual',
      confidence: 'high',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const t = Date.now();
    store.feed(msg({ origin: 'onebot', groupId: '111', receivedAt: t }));
    const r = store.feed(msg({ origin: 'official', groupOpenid: 'AUTO-OPENID', receivedAt: t + 100 }));

    assert.equal(r, undefined, '手工项已存在，自动配对应让位');
    assert.equal(store.byGroupId('111')?.group_openid, 'MANUAL-OPENID');
    assert.equal(store.byGroupId('111')?.capability, 'L2', '档位也不该被冲掉');
  } finally {
    cleanup();
  }
});

test('重复配对同一群不产生重复记录', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

    for (let i = 0; i < 3; i++) {
      const t = Date.now() + i * 10000;
      store.feed(msg({ origin: 'onebot', groupId: '111', text: `消息${i}`, receivedAt: t }));
      store.feed(msg({ origin: 'official', groupOpenid: 'AAA', text: `消息${i}`, receivedAt: t + 100 }));
    }

    assert.equal(store.all().length, 1, '同一个群只该有一条记录');
  } finally {
    cleanup();
  }
});

test('落盘后重新加载仍在', () => {
  const { file, cleanup } = tmpFile();
  try {
    const s1 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();
    s1.feed(msg({ origin: 'onebot', groupId: '111', receivedAt: t }));
    s1.feed(msg({ origin: 'official', groupOpenid: 'AAA', receivedAt: t + 100 }));

    const s2 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    assert.equal(s2.byGroupId('111')?.group_openid, 'AAA', '新实例应能从磁盘读到');
  } finally {
    cleanup();
  }
});

test('队列有上限，不会无限增长', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 1, queueSize: 5 });
    const t = Date.now();
    for (let i = 0; i < 50; i++) {
      store.feed(msg({ origin: 'onebot', groupId: `g${i}`, text: `t${i}`, receivedAt: t }));
    }
    assert.ok(store.pendingStat().count <= 5, `队列应被截到 5，实际 ${store.pendingStat().count}`);
  } finally {
    cleanup();
  }
});
