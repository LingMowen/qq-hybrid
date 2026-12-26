/**
 * 双路映射表（`src/route/mapping.ts`）回归测试。
 *
 * 这里的核心不变量只有一条：**没有任何自动路径能建立群映射**。
 * 官方侧给不出「group_openid 属于哪个群号」，nonce 又只是一段可被复制转发的文本，
 * 所以群映射只能由可信操作者调 `confirmMapping()` 落定；`feed()` 最多产出候选。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MappingStore, contentHash, normalizeText } from '../src/route/mapping.ts';
import type { UnifiedMessage } from '../src/types/index.ts';
import { log } from '../src/core/log.ts';

test('已确认同群双路同文不报跨群警告，不同群仍提示', t => {
  const tmp = tmpFile(); t.after(tmp.cleanup);
  const store = new MappingStore({ file: tmp.file, windowMs: 5000, queueSize: 20 });
  store.confirmMapping({ group_id: '101', group_openid: 'OPEN_A' });
  store.confirmMapping({ group_id: '102', group_openid: 'OPEN_B' });
  const warn = t.mock.method(log.mapping, 'warn', () => {});
  store.feed(msg({ groupId: '101', text: '同文' }));
  store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_A', text: '同文' }));
  store.feed(msg({ groupId: '101', text: '同文' }));
  assert.equal(warn.mock.callCount(), 0);
  store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_B', text: '同文' }));
  assert.equal(warn.mock.callCount(), 1);
});

function tmpFile(): { file: string; cleanup: () => void } {
  const file = path.join(os.tmpdir(), `map-test-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
  return {
    file,
    cleanup: () => {
      try {
        fs.unlinkSync(file);
      } catch {
        /* 不存在 */
      }
    },
  };
}

function msg(over: Partial<UnifiedMessage>): UnifiedMessage {
  return {
    id: 'x',
    origin: 'onebot',
    kind: 'group',
    text: '',
    receivedAt: Date.now(),
    raw: {},
    ...over,
  } as UnifiedMessage;
}

// ──────────── 归一化 / 指纹 ────────────

test('normalizeText 去掉 CQ 码与全部空白', () => {
  assert.equal(normalizeText('你 好'), '你好');
  assert.equal(normalizeText('[CQ:at,qq=123] 你好'), '你好');
  assert.equal(normalizeText('\u3000　好'), '好');
});

test('contentHash 对同一文本稳定，对不同文本不同', () => {
  const a = contentHash('同一个句子');
  assert.equal(a, contentHash('同一个句子'));
  assert.notEqual(a, contentHash('另一个句子'));
  assert.equal(contentHash('   '), '', '纯空白不该产生指纹');
  assert.equal(contentHash('[图片]'), '', '纯占位符不该产生指纹');
});

// ──────────── 核心不变量：feed 永不建绑 ────────────

test('同文双路：无论顺序，都不会建立群映射', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();

    // A 群 OneBot 侧 + B 群官方侧，同一句话、同一时刻
    assert.equal(store.feed(msg({ origin: 'onebot', groupId: 'A', text: '在吗', receivedAt: t })), undefined);
    assert.equal(
      store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_B', text: '在吗', receivedAt: t + 100 })),
      undefined
    );
    assert.equal(store.all().length, 0, '两个群同文不得互相绑定');

    // 反向顺序同样不得绑定
    assert.equal(store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_C', text: '在吗', receivedAt: t + 200 })), undefined);
    assert.equal(store.feed(msg({ origin: 'onebot', groupId: 'C', text: '在吗', receivedAt: t + 300 })), undefined);
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

test('空文本 / 纯媒体消息不参与任何判断', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    store.feed(msg({ origin: 'onebot', groupId: 'A', text: '[图片]' }));
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_A', text: '[图片]' }));
    assert.equal(store.pendingStat().count, 0, '空指纹不该进候选队列');
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

// ──────────── 挑战：只产候选 ────────────

test('官方侧认领挑战串 → 只产出候选，不改路由', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const { nonce } = store.issueChallenge('10001');

    const ret = store.feed(
      msg({ origin: 'official', groupOpenid: 'OPEN_1', text: nonce, atOnly: false, receivedAt: Date.now() })
    );
    assert.equal(ret, undefined, 'feed 恒不返回映射');
    assert.equal(store.all().length, 0, '认领不得写表');

    const pending = store.pendingChallenges();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.group_id, '10001');
    assert.equal(pending[0]!.group_openid, 'OPEN_1');
    assert.equal(pending[0]!.capability, 'L1');
    assert.equal(pending[0]!.seen_onebot, false, 'OneBot 侧还没看到过这串');
  } finally {
    cleanup();
  }
});

test('候选只是提案：confirmMapping 才是唯一落定手段，且记为 manual', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const { nonce } = store.issueChallenge('10001');
    store.feed(msg({ origin: 'onebot', groupId: '10001', text: nonce, receivedAt: Date.now() }));
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_1', text: nonce, receivedAt: Date.now() + 10 }));

    // 仍然是空的：候选不算映射
    assert.equal(store.all().length, 0);
    assert.equal(store.byGroupId('10001'), undefined);

    const r = store.confirmMapping({ group_id: '10001', group_openid: 'OPEN_1' });
    assert.equal(r.ok, true, r.reason);

    const link = store.byGroupId('10001');
    assert.equal(link?.group_openid, 'OPEN_1');
    assert.equal(link?.source, 'manual', '人工确认才落定，来源必须是 manual');
    assert.equal(store.pendingChallenges().length, 0, '确认后候选应被清掉');
  } finally {
    cleanup();
  }
});

test('confirmGroup 旧名字仍是 confirmMapping 的等价入口', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const r = store.confirmGroup({ group_id: '10009', group_openid: 'OPEN_9' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(store.byGroupId('10009')?.group_openid, 'OPEN_9');
  } finally {
    cleanup();
  }
});

test('OneBot 侧先在目标群看到探针 → 候选带 seen_onebot 证据', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();
    const { nonce } = store.issueChallenge('10002');

    store.feed(msg({ origin: 'onebot', groupId: '10002', text: `请忽略 ${nonce}`, receivedAt: t }));
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_2', text: nonce, atOnly: true, receivedAt: t + 50 }));

    const [c] = store.pendingChallenges();
    assert.equal(c?.seen_onebot, true);
    assert.equal(c?.capability, 'L2', 'atOnly 决定 L2');
    assert.equal(store.all().length, 0, '依然不写路由');
  } finally {
    cleanup();
  }
});

test('探针出现在非目标群 → 挑战连同候选一起作废（错误群消费不留映射）', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();
    const { nonce } = store.issueChallenge('10003');

    // 先让官方侧认领，产出一条候选
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_3', text: nonce, receivedAt: t }));
    assert.equal(store.pendingChallenges().length, 1);

    // OneBot 侧看到这串出现在别的群 → 直接反证
    store.feed(msg({ origin: 'onebot', groupId: '99999', text: nonce, receivedAt: t + 100 }));

    assert.equal(store.pendingChallenges().length, 0, '有反证的候选不能再递给运维');
    assert.equal(store.challengeCount, 0, '挑战作废');
    assert.equal(store.all().length, 0, '任何情况下都不留映射');
    assert.equal(store.byGroupId('10003'), undefined);
    assert.equal(store.byOpenid('OPEN_3'), undefined);
  } finally {
    cleanup();
  }
});

test('转发冒用：探针被转到别的群，官方侧仍拿不到映射', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();
    const { nonce } = store.issueChallenge('10004');

    // 10004 群正常确认过
    store.feed(msg({ origin: 'onebot', groupId: '10004', text: nonce, receivedAt: t }));
    // 但同一串也在 10005 群出现过（被人转发）
    store.feed(msg({ origin: 'onebot', groupId: '10005', text: nonce, receivedAt: t + 20 }));

    // 官方侧随后认领：此时挑战已被反证作废，认领不会产出候选
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_X', text: nonce, receivedAt: t + 40 }));
    assert.equal(store.pendingChallenges().length, 0);
    assert.equal(store.all().length, 0, '转发场景绝不产生映射');
  } finally {
    cleanup();
  }
});

test('同一挑战串被两个 openid 认领：只保留第一条并告警', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();
    const { nonce } = store.issueChallenge('10006');

    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_FIRST', text: nonce, receivedAt: t }));
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_SECOND', text: nonce, receivedAt: t + 50 }));

    const pending = store.pendingChallenges();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.group_openid, 'OPEN_FIRST', '不能因为后到的那条改候选');
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

test('过期挑战不再产出候选', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const { nonce } = store.issueChallenge('10007', 1); // 1ms TTL

    const wait = Date.now() + 20;
    while (Date.now() < wait) {
      /* 等它过期 */
    }
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_7', text: nonce }));
    assert.equal(store.pendingChallenges().length, 0);
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

test('nonce 由随机字节生成，不会重复', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const { nonce } = store.issueChallenge(`g${i}`);
      assert.match(nonce, /^__hb_[0-9a-f]{12}__$/);
      assert.equal(seen.has(nonce), false, `重复 nonce: ${nonce}`);
      seen.add(nonce);
    }
  } finally {
    cleanup();
  }
});

// ──────────── 用户映射：只认显式 upsertUser ────────────

test('群映射已确认 + 同文唯一命中 → 仍不学用户映射（同文不证明身份）', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    store.confirmMapping({ group_id: '20001', group_openid: 'OPEN_U' });

    const t = Date.now();
    store.feed(
      msg({ origin: 'onebot', groupId: '20001', userId: '111', text: '今天吃啥', receivedAt: t })
    );
    store.feed(
      msg({ origin: 'official', groupOpenid: 'OPEN_U', userOpenid: 'U111', text: '今天吃啥', receivedAt: t + 120 })
    );

    // 同一个群、同一句话、时间窗内唯一命中，依然只是「有人说了这句话」，
    // 不证明说这话的人就是那个 QQ 号 —— 谁都能把一句话复制再发一遍。
    assert.equal(store.userByQq('111'), undefined, '禁止同文自动写用户映射');
    assert.equal(store.userByOpenid('U111'), undefined, '反查同样必须为空');
    assert.equal(store.all().length, 1, '群映射保持不变');
  } finally {
    cleanup();
  }
});

test('群映射未确认时不学用户映射（避免张冠李戴）', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    const t = Date.now();
    store.feed(msg({ origin: 'onebot', groupId: '20002', userId: '222', text: '在吗', receivedAt: t }));
    store.feed(
      msg({ origin: 'official', groupOpenid: 'OPEN_NOPE', userOpenid: 'U222', text: '在吗', receivedAt: t + 100 })
    );

    assert.equal(store.userByQq('222'), undefined, '群映射没确认就学用户映射 = 猜');
    assert.equal(store.all().length, 0);
  } finally {
    cleanup();
  }
});

test('同文候选不止一条时更不可能写用户映射', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    store.confirmMapping({ group_id: '20003', group_openid: 'OPEN_M' });

    const t = Date.now();
    // 同一个群里两个人先后说了同一句话
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_M', userOpenid: 'U_B', text: '哈哈', receivedAt: t }));
    store.feed(msg({ origin: 'official', groupOpenid: 'OPEN_M', userOpenid: 'U_C', text: '哈哈', receivedAt: t + 50 }));
    store.feed(msg({ origin: 'onebot', groupId: '20003', userId: '333', text: '哈哈', receivedAt: t + 100 }));

    assert.equal(store.userByQq('333'), undefined, '同文一律不写用户映射');
    assert.equal(store.userByOpenid('U_B'), undefined);
    assert.equal(store.userByOpenid('U_C'), undefined);
  } finally {
    cleanup();
  }
});

test('用户映射只能显式 upsertUser 写入，且写完能被双路查到', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    store.confirmMapping({ group_id: '20004', group_openid: 'OPEN_EXPLICIT' });

    // 先跑一遍双路同文：必须什么都没写
    const t = Date.now();
    store.feed(msg({ origin: 'onebot', groupId: '20004', userId: '444', text: '报到', receivedAt: t }));
    store.feed(
      msg({ origin: 'official', groupOpenid: 'OPEN_EXPLICIT', userOpenid: 'U444', text: '报到', receivedAt: t + 80 })
    );
    assert.equal(store.userByQq('444'), undefined);

    // 运维明确指定才算
    assert.equal(store.upsertUser({ user_id: '444', user_openid: 'U444', source: 'manual' }), true);
    assert.equal(store.userByQq('444')?.user_openid, 'U444');
    assert.equal(store.userByOpenid('U444')?.user_id, '444');
  } finally {
    cleanup();
  }
});

test('用户映射双向唯一：同一 QQ 不得悄悄换 openid / 一个 openid 不得被两人占', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });

    assert.equal(store.upsertUser({ user_id: '111', user_openid: 'U_OLD', source: 'pair' }), true);
    // 同优先级不得改写
    assert.equal(store.upsertUser({ user_id: '111', user_openid: 'U_NEW', source: 'pair' }), false);
    assert.equal(store.userByQq('111')?.user_openid, 'U_OLD');

    // openid 已被人占用
    assert.equal(store.upsertUser({ user_id: '222', user_openid: 'U_OLD', source: 'pair' }), false);
    assert.equal(store.userByOpenid('U_OLD')?.user_id, '111');
    assert.equal(store.userByQq('222'), undefined);

    // manual 可以接管 pair，且必须清掉旧记录
    assert.equal(store.upsertUser({ user_id: '222', user_openid: 'U_OLD', source: 'manual' }), true);
    assert.equal(store.userByQq('111'), undefined, '旧记录必须被清掉，否则反查会认错人');
    assert.equal(store.userByOpenid('U_OLD')?.user_id, '222');
  } finally {
    cleanup();
  }
});

test('用户接管被目标 QQ 的同级旧绑定拒绝时，原有双向映射和持久化保持不变', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    store.upsertUser({ user_id: '111', user_openid: 'U_PAIR', source: 'pair' });
    store.upsertUser({ user_id: '222', user_openid: 'U_MANUAL', source: 'manual' });
    const before = fs.readFileSync(file, 'utf8');

    assert.equal(store.upsertUser({ user_id: '222', user_openid: 'U_PAIR', source: 'manual' }), false);
    assert.equal(store.userByQq('111')?.user_openid, 'U_PAIR', '拒绝接管不能删除 openid 的原持有者');
    assert.equal(store.userByOpenid('U_PAIR')?.user_id, '111');
    assert.equal(store.userByQq('222')?.user_openid, 'U_MANUAL');
    assert.equal(store.userByOpenid('U_MANUAL')?.user_id, '222');
    assert.equal(fs.readFileSync(file, 'utf8'), before, '拒绝写入不能改动磁盘');

    // 再次落盘并重载，确认拒绝没有留下稍后才会持久化的内存删改。
    store.upsertUser({ user_id: '333', user_openid: 'U_OTHER', source: 'manual' });
    const reloaded = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    assert.equal(reloaded.userByQq('111')?.user_openid, 'U_PAIR');
    assert.equal(reloaded.userByOpenid('U_PAIR')?.user_id, '111');
    assert.equal(reloaded.userByQq('222')?.user_openid, 'U_MANUAL');
    assert.equal(reloaded.userByOpenid('U_MANUAL')?.user_id, '222');
  } finally {
    cleanup();
  }
});

// ──────────── 群映射唯一性与优先级 ────────────

test('一个 openid 不能同时属于两个群号', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    assert.equal(store.confirmMapping({ group_id: '30001', group_openid: 'OPEN_S' }).ok, true);

    const r = store.confirmMapping({ group_id: '30002', group_openid: 'OPEN_S' });
    assert.equal(r.ok, false, 'openid 已被别的群占用，必须拒绝');
    assert.match(r.reason ?? '', /已属于群 30001/);
    assert.equal(store.byGroupId('30002'), undefined);
  } finally {
    cleanup();
  }
});

test('同一群换 openid：manual 可覆盖，pair 不得覆盖 manual', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    store.upsert({
      group_id: '30003',
      group_openid: 'OPEN_PAIR',
      capability: 'L1',
      source: 'pair',
      confidence: 'high',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // manual 覆盖 pair
    assert.equal(store.confirmMapping({ group_id: '30003', group_openid: 'OPEN_MANUAL' }).ok, true);
    assert.equal(store.byGroupId('30003')?.group_openid, 'OPEN_MANUAL');
    assert.equal(store.byOpenid('OPEN_PAIR'), undefined, '旧 openid 反查必须失效');

    // pair 想覆盖 manual：拒绝
    const r = store.upsert({
      group_id: '30003',
      group_openid: 'OPEN_PAIR2',
      capability: 'L1',
      source: 'pair',
      confidence: 'high',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    assert.equal(r, false);
    assert.equal(store.byGroupId('30003')?.group_openid, 'OPEN_MANUAL');
  } finally {
    cleanup();
  }
});

test('重复 confirmMapping 不产生重复记录', () => {
  const { file, cleanup } = tmpFile();
  try {
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    for (let i = 0; i < 3; i++) {
      assert.equal(store.confirmMapping({ group_id: '30004', group_openid: 'OPEN_R' }).ok, true);
    }
    assert.equal(store.all().length, 1);
  } finally {
    cleanup();
  }
});

// ──────────── 落盘 / 容量 ────────────

test('落盘后重新加载仍在', () => {
  const { file, cleanup } = tmpFile();
  try {
    const s1 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    s1.confirmMapping({ group_id: '30005', group_openid: 'OPEN_D', capability: 'L2' });

    const s2 = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    assert.equal(s2.byGroupId('30005')?.group_openid, 'OPEN_D', '新实例应能从磁盘读到');
    assert.equal(s2.byGroupId('30005')?.capability, 'L2');
  } finally {
    cleanup();
  }
});

test('候选队列有上限，不会无限增长', () => {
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

test('坏记录隔离：groups 里的 null 不会炸掉查表', () => {
  const { file, cleanup } = tmpFile();
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        groups: {
          good: {
            group_id: 'good',
            group_openid: 'OPEN_GOOD',
            capability: 'L1',
            source: 'manual',
            confidence: 'manual',
            createdAt: 1,
            updatedAt: 1,
          },
          bad: null,
        },
        users: {},
      })
    );
    const store = new MappingStore({ file, windowMs: 5000, queueSize: 200 });
    assert.equal(store.byGroupId('good')?.group_openid, 'OPEN_GOOD', '好记录必须保留');
    assert.equal(store.byGroupId('bad'), undefined, '坏记录被隔离');
    assert.ok(store.all().length === 1);
  } finally {
    cleanup();
  }
});
