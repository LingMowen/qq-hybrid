/**
 * 群管通道（moderation）的选路验证。
 *
 * 测的是「该走哪条腿」，不是「腾讯收不收」——后者只能真机验。
 * 这套逻辑最容易悄悄错的地方是：协议端掉了之后悄悄什么也没做，
 * 而插件以为已经禁言了。所以每个分支都断言「另一条腿到底被没被调用」。
 */
import assert from 'node:assert/strict';
import { createModeration } from '../src/plugin/moderation.ts';
import type { ModerationDeps } from '../src/plugin/moderation.ts';
import type { UnifiedMessage } from '../src/types/index.ts';

let pass = 0;
let fail = 0;

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return (async () => {
    try {
      await fn();
      pass += 1;
      console.log(`  ✓ ${name}`);
    } catch (e) {
      fail += 1;
      console.log(`  ✗ ${name}`);
      console.log(`    ${(e as Error).message.split('\n')[0]}`);
    }
  })();
}

interface Recorder {
  calls: string[];
  deps: ModerationDeps;
}

/**
 * 造一套可控的两条腿。
 *
 * onebotOk / officialOk 控制「成功还是失败」，online 控制协议端连没连上，
 * 每次调用都记进 calls，这样能断言「本该走 A 的时候 B 一次都没被碰」。
 */
function makeDeps(opts: {
  online?: boolean;
  onebotOk?: boolean;
  officialOk?: boolean;
  openid?: string | null;
} = {}): Recorder {
  const calls: string[] = [];
  const deps: ModerationDeps = {
    account: {
      deleteMsg: async (id) => {
        calls.push(`onebot:delete:${String(id)}`);
        return opts.onebotOk === false ? { ok: false, error: '协议端未连接' } : { ok: true };
      },
      banMember: async (gid, uid, sec) => {
        calls.push(`onebot:ban:${gid}:${uid}:${sec}`);
        return opts.onebotOk === false ? { ok: false, error: '协议端未连接' } : { ok: true };
      },
      kickMember: async (gid, uid, reject) => {
        calls.push(`onebot:kick:${gid}:${uid}:${reject ? 'reject' : 'plain'}`);
        return opts.onebotOk === false ? { ok: false, error: '协议端未连接' } : { ok: true };
      },
    },
    sender: {
      recallGroupMsg: async (gid, mid) => {
        calls.push(`official:delete:${gid}:${mid}`);
        return opts.officialOk === false
          ? { ok: false, error: 'HTTP 403: 没有操作权限' }
          : { ok: true };
      },
      muteMember: async (gid, uid, sec) => {
        calls.push(`official:mute:${gid}:${uid}:${sec}`);
        return opts.officialOk === false ? { ok: false, error: 'HTTP 403: 需要群管理员' } : { ok: true };
      },
      removeMembers: async (gid, ids) => {
        calls.push(`official:kick:${gid}:${ids.join(',')}`);
        return opts.officialOk === false ? { ok: false, error: 'HTTP 403: 没开移除权限' } : { ok: true };
      },
    } as unknown as ModerationDeps['sender'],
    openidOf: (groupId) =>
      opts.openid === null ? undefined : (opts.openid ?? `OPENID_OF_${groupId}`),
    onebotOnline: () => opts.online !== false,
  };
  return { calls, deps };
}

/** 一条来自真实账号（OneBot）的群消息：只有 QQ 号，没有 openid */
const fromOneBot: UnifiedMessage = {
  id: 'MSG_ONEBOT_1',
  origin: 'onebot',
  kind: 'group',
  groupId: '1106748379',
  userId: '3444282004',
  text: '测试',
};

/** 一条来自官方通道的群消息：只有 openid */
const fromOfficial: UnifiedMessage = {
  id: 'MSG_OFFICIAL_1',
  origin: 'official',
  kind: 'group',
  groupId: '1106748379',
  groupOpenid: 'GROUP_OPENID_A',
  userOpenid: 'USER_OPENID_A',
  text: '测试',
};

async function main(): Promise<void> {
  console.log('=== 一、targetOf 把两套标识都抽出来 ===');
  await check('真实账号消息：拿到 QQ 号和消息 id', () => {
    const { deps } = makeDeps();
    const t = createModeration(deps).targetOf(fromOneBot);
    assert.equal(t.groupId, '1106748379');
    assert.equal(t.userId, '3444282004');
    assert.equal(t.messageId, 'MSG_ONEBOT_1');
    assert.equal(t.origin, 'onebot');
  });
  await check('官方消息：拿到 openid，而不是把 openid 当 QQ 号', () => {
    const { deps } = makeDeps();
    const t = createModeration(deps).targetOf(fromOfficial);
    assert.equal(t.userId, undefined);
    assert.equal(t.userOpenid, 'USER_OPENID_A');
    assert.equal(t.groupOpenid, 'GROUP_OPENID_A');
    assert.equal(t.origin, 'official');
  });

  console.log('\n=== 二、协议端在线时优先真实账号 ===');
  await check('禁言走 onebot，官方一次都没被调用', async () => {
    const { calls, deps } = makeDeps({ online: true });
    const m = createModeration(deps);
    // 必须是带 QQ 号的消息：官方消息没有 QQ 号，真实账号那条腿本就该跳过
    const r = await m.mute(m.targetOf(fromOneBot), 600);
    assert.equal(r.via, 'onebot');
    assert.deepEqual(calls, ['onebot:ban:1106748379:3444282004:600']);
  });
  await check('踢人走 onebot，且带上 reject 语义', async () => {
    const { calls, deps } = makeDeps({ online: true });
    const m = createModeration(deps);
    const r = await m.kick(
      { groupId: '1106748379', userId: '3444282004' },
      true
    );
    assert.equal(r.via, 'onebot');
    assert.deepEqual(calls, ['onebot:kick:1106748379:3444282004:reject']);
  });

  console.log('\n=== 三、协议端掉线时官方兜底 ===');
  await check('禁言降级到官方，并带上 openid', async () => {
    const { calls, deps } = makeDeps({ online: false });
    const m = createModeration(deps);
    const r = await m.mute(m.targetOf(fromOfficial), 600);
    assert.equal(r.via, 'official');
    assert.equal(r.ok, true);
    assert.deepEqual(calls, ['official:mute:GROUP_OPENID_A:USER_OPENID_A:600']);
  });
  await check('降级成功时 note 说明「真实账号没连上」', async () => {
    const { deps } = makeDeps({ online: false });
    const m = createModeration(deps);
    const r = await m.mute(m.targetOf(fromOfficial), 60);
    assert.match(r.note ?? '', /真实账号没连上/);
  });
  await check('踢人降级到官方，即使 rejectAdd 为真也只报「没拉黑」', async () => {
    const { calls, deps } = makeDeps({ online: false });
    const m = createModeration(deps);
    const r = await m.kick(m.targetOf(fromOfficial), true);
    assert.equal(r.via, 'official');
    assert.equal(r.ok, true);
    assert.deepEqual(calls, ['official:kick:GROUP_OPENID_A:USER_OPENID_A']);
    assert.match(r.note ?? '', /拉黑/);
  });

  console.log('\n=== 四、真实账号在线但失败，也要降级 ===');
  await check('禁言：onebot 报错后官方接手，两个都被调用', async () => {
    const { calls, deps } = makeDeps({ online: true, onebotOk: false });
    const m = createModeration(deps);
    // 两套标识都有的消息：先试真实账号，失败再让官方接手
    const both = {
      groupId: '1106748379',
      groupOpenid: 'GROUP_OPENID_A',
      userId: '3444282004',
      userOpenid: 'USER_OPENID_A',
    };
    const r = await m.mute(both, 300);
    assert.equal(r.via, 'official');
    assert.deepEqual(calls, [
      'onebot:ban:1106748379:3444282004:300',
      'official:mute:GROUP_OPENID_A:USER_OPENID_A:300',
    ]);
  });

  console.log('\n=== 五、撤回只能同源，不能跨腿 ===');
  await check('官方消息即使协议端在线，也走官方', async () => {
    const { calls, deps } = makeDeps({ online: true });
    const m = createModeration(deps);
    const r = await m.recall(m.targetOf(fromOfficial));
    assert.equal(r.via, 'official');
    assert.deepEqual(calls, ['official:delete:GROUP_OPENID_A:MSG_OFFICIAL_1']);
  });
  await check('真实账号消息走 onebot，官方一次都没被碰', async () => {
    const { calls, deps } = makeDeps({ online: true });
    const m = createModeration(deps);
    const r = await m.recall(m.targetOf(fromOneBot));
    assert.equal(r.via, 'onebot');
    assert.deepEqual(calls, ['onebot:delete:MSG_ONEBOT_1']);
  });
  await check('官方消息撤回失败也不会拿这个 id 去找 OneBot', async () => {
    const { calls, deps } = makeDeps({ online: true, officialOk: false });
    const m = createModeration(deps);
    const r = await m.recall(m.targetOf(fromOfficial));
    assert.equal(r.ok, false);
    assert.equal(r.via, 'official');
    assert.deepEqual(calls, ['official:delete:GROUP_OPENID_A:MSG_OFFICIAL_1']);
  });
  await check('没有消息 id 时两条腿都不碰', async () => {
    const { calls, deps } = makeDeps({ online: true });
    const m = createModeration(deps);
    const r = await m.recall({ groupId: '1106748379', origin: 'onebot' });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /没有消息 id/);
    assert.deepEqual(calls, []);
  });

  console.log('\n=== 六、两个标识都没有时要说清为什么 ===');
  await check('没 QQ 号且协议端断线：官方要 openid，也说没有', async () => {
    const { calls, deps } = makeDeps({ online: false });
    const m = createModeration(deps);
    const r = await m.mute({ groupId: '1106748379', userId: '123' }, 60);
    assert.equal(r.ok, false);
    assert.equal(r.via, 'none');
    assert.match(r.error ?? '', /没有 member_openid/);
    assert.deepEqual(calls, []);
  });
  await check('群没配对（拿不到 openid）：如实说官方也用不了', async () => {
    const { deps } = makeDeps({ online: false, openid: null });
    const m = createModeration(deps);
    // 消息里没有 groupOpenid、映射也查不到，官方腿才是真的无路可走
    const r = await m.kick({ groupId: '1106748379', userOpenid: 'USER_OPENID_A' });
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /拿不到群 openid/);
  });

  console.log('\n=== 七、禁言 0 秒是解除 ===');
  await check('seconds=0 原样传下去（由官方腿翻译成 op=del）', async () => {
    const { calls, deps } = makeDeps({ online: false });
    const m = createModeration(deps);
    await m.mute(m.targetOf(fromOfficial), 0);
    assert.deepEqual(calls, ['official:mute:GROUP_OPENID_A:USER_OPENID_A:0']);
  });
  await check('负数被夹成 0，不会传出让平台报错的荒谬值', async () => {
    const { calls, deps } = makeDeps({ online: false });
    const m = createModeration(deps);
    await m.mute(m.targetOf(fromOfficial), -30);
    assert.deepEqual(calls, ['official:mute:GROUP_OPENID_A:USER_OPENID_A:0']);
  });

  console.log(`\n${'='.repeat(56)}`);
  console.log(`通过 ${pass}，失败 ${fail}`);
  if (fail > 0) process.exitCode = 1;
}

await main();
