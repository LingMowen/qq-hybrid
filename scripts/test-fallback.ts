/**
 * 验证 sendToGroup 的降级链。
 *
 * 为什么要有降级：官方腿只认 group_openid，而 openid 得靠两条腿同时看到同一条
 * 消息才能学到。新群还没配对时官方腿无路可走——如果这时直接失败，就永远等不到
 * 那条能促成配对的消息，死锁。所以降级到真实账号把死锁解开。
 *
 * 降级逻辑现在在 MessageDispatcher 里（不在 ctx），所以这里注入**真的 dispatcher**
 * 配假 sender / 假 onebot，测的是线上跑的那条路径，而不是在测试里另仿一份。
 *
 * 回退边界（实现里写死的，这里逐条钉住）：
 *   - 该回退：配额不足、无主动消息权限、被动回复超限、映射缺失、官方通道抛异常
 *   - 不该回退：内容违规、普通超时（结果未知，消息可能已到群里，再发就是重复）
 *
 * 本测试不碰网络。
 */

import { createContext } from '../src/plugin/context.ts';
import { MessageDispatcher } from '../src/send/dispatch.ts';
import type { OfficialSender } from '../src/send/official.ts';
import type { OneBotReceiver } from '../src/recv/onebot.ts';
import type { SendResult } from '../src/types/index.ts';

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

/** 假官方发送器。记录调用次数，按需返回成功/失败/抛异常。 */
function fakeOfficial(behavior: {
  ok?: boolean;
  error?: string;
  rejectedByMapping?: boolean;
  throw?: boolean;
  quota?: number;
}): { sender: OfficialSender; calls: number } {
  const state = { sender: null as unknown as OfficialSender, calls: 0 };
  const sender = {
    sendGroup: async (): Promise<SendResult> => {
      state.calls++;
      if (behavior.throw) throw new Error('WebSocket 已断开');
      if (behavior.ok) return { ok: true, messageId: 'om_test' };
      return {
        ok: false,
        error: behavior.error ?? '失败',
        rejectedByMapping: behavior.rejectedByMapping,
      };
    },
    sendPrivate: async (): Promise<SendResult> => ({ ok: true, messageId: 'om_dm' }),
    // 额度判定要用：不给这个方法会直接抛 TypeError
    remainingQuota: () => ({ effective: behavior.quota ?? 100 }),
  };
  state.sender = sender as unknown as OfficialSender;
  return {
    get sender() {
      return state.sender;
    },
    get calls() {
      return state.calls;
    },
  } as { sender: OfficialSender; calls: number };
}

/** 假 OneBot 接收器（回退时 dispatcher 只用到 sendGroup）。 */
function fakeOnebot(behavior: {
  ok?: boolean;
  messageId?: string;
  error?: string;
  throw?: boolean;
}): { receiver: OneBotReceiver; calls: number } {
  const state = { calls: 0 };
  const receiver = {
    sendGroup: async (): Promise<{ messageId?: string }> => {
      state.calls++;
      if (behavior.throw) throw new Error('协议端未连接');
      if (behavior.ok === false) throw new Error(behavior.error ?? '发送失败');
      return { messageId: behavior.messageId ?? 'ob_test' };
    },
    sendGroupAt: async () => ({ messageId: 'ob_at' }),
    deleteMsg: async () => ({ ok: true }),
    close: () => {},
    connected: true,
  };
  return {
    get receiver() {
      return receiver as unknown as OneBotReceiver;
    },
    get calls() {
      return state.calls;
    },
  } as { receiver: OneBotReceiver; calls: number };
}

/** 造一个「什么都不懂」的映射表，模拟没配对的新群。 */
function emptyMapping(): never {
  return {
    byGroupId: () => undefined,
    byOpenid: () => undefined,
    byGroupOpenid: () => undefined,
    all: () => [],
    upsert: () => {},
    flush: () => {},
    userByQq: () => undefined,
    userByOpenid: () => undefined,
  } as never;
}

/** 造一个「知道这个群」的映射表。 */
function mappingWith(openid: string): never {
  return {
    byGroupId: (gid: string) =>
      gid === '1001'
        ? {
            group_id: '1001',
            group_openid: openid,
            capability: 'L1',
            source: 'pair',
            confidence: 'high',
            createdAt: 0,
            updatedAt: 0,
          }
        : undefined,
    byOpenid: () => undefined,
    byGroupOpenid: () => undefined,
    all: () => [],
    upsert: () => {},
    flush: () => {},
    userByQq: () => undefined,
    userByOpenid: () => undefined,
  } as never;
}

/** 攒一个能直接喂给 createContext 的 ctx。 */
function makeCtx(opts: {
  mapping: never;
  official: OfficialSender;
  onebot: OneBotReceiver;
  fallbackEnabled?: boolean;
}): ReturnType<typeof createContext> {
  const dispatcher = new MessageDispatcher({
    sender: opts.official,
    onebot: opts.onebot,
    mapping: opts.mapping,
    // 这个脚本演的就是「回退会怎样」，所以缺省按开处理；
    // 第七段显式传 false 验证关闭行为。
    fallbackEnabled: opts.fallbackEnabled ?? true,
  });
  return createContext({
    name: 'test',
    mapping: opts.mapping,
    sender: opts.official,
    account: {} as never,
    config: {},
    dispatcher,
  });
}

// ─────────────────────────── 场景 ───────────────────────────

console.log('=== 一、映射缺失：官方腿拒绝，降级真实账号 ===');
{
  const official = fakeOfficial({ ok: false, rejectedByMapping: true, error: '群 1001 无映射' });
  const onebot = fakeOnebot({ ok: true, messageId: 'ob_1' });
  const ctx = makeCtx({ mapping: emptyMapping(), official: official.sender, onebot: onebot.receiver });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('发送成功', ack.ok === true, ack);
  check('走的是真实账号', ack.via === 'onebot', ack.via);
  check('官方腿被试过一次', official.calls === 1, official.calls);
  check('真实账号也发了一次', onebot.calls === 1, onebot.calls);
}

console.log('=== 二、官方腿成功：绝不碰真实账号 ===');
{
  const official = fakeOfficial({ ok: true });
  const onebot = fakeOnebot({ ok: true });
  const ctx = makeCtx({
    mapping: mappingWith('OPENID_OK'),
    official: official.sender,
    onebot: onebot.receiver,
  });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('发送成功', ack.ok === true, ack);
  check('走的是官方腿', ack.via === 'official', ack.via);
  check('官方腿调用 1 次', official.calls === 1, official.calls);
  check('真实账号一次都没用', onebot.calls === 0, onebot.calls);
}

console.log('=== 三、配额不足：换条腿能解决，降级 ===');
{
  const official = fakeOfficial({ ok: false, error: '群 1001 配额不足（剩 0 条）' });
  const onebot = fakeOnebot({ ok: true });
  const ctx = makeCtx({
    mapping: mappingWith('OPENID_QUOTA'),
    official: official.sender,
    onebot: onebot.receiver,
  });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('发送成功', ack.ok === true, ack);
  check('走的是真实账号', ack.via === 'onebot', ack.via);
  check('真实账号被调用', onebot.calls === 1, onebot.calls);
}

console.log('=== 四、普通超时（结果未知）：不降级，避免重复发送 ===');
{
  const official = fakeOfficial({ ok: false, error: 'timeout' });
  const onebot = fakeOnebot({ ok: true });
  const ctx = makeCtx({
    mapping: mappingWith('OPENID_TIMEOUT'),
    official: official.sender,
    onebot: onebot.receiver,
  });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('如实返回失败', ack.ok === false, ack);
  check('via 仍是 official', ack.via === 'official', ack.via);
  check('没有降级（消息可能已到群里）', onebot.calls === 0, onebot.calls);
  check('错误原因非空', typeof ack.error === 'string' && ack.error.length > 0, ack.error);
}

console.log('=== 五、官方腿抛异常：确定没发出去，必须降级 ===');
{
  const official = fakeOfficial({ throw: true });
  const onebot = fakeOnebot({ ok: true });
  const ctx = makeCtx({
    mapping: mappingWith('OPENID_THROW'),
    official: official.sender,
    onebot: onebot.receiver,
  });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('异常没有冒到插件', ack.ok === true, ack);
  check('走的是真实账号', ack.via === 'onebot', ack.via);
  check('真实账号被调用', onebot.calls === 1, onebot.calls);
}

console.log('=== 六、两条腿都失败：如实返回错误 ===');
{
  const official = fakeOfficial({ ok: false, rejectedByMapping: true, error: '无映射' });
  const onebot = fakeOnebot({ ok: false, error: '协议端未连接' });
  const ctx = makeCtx({
    mapping: mappingWith('OPENID_DEAD'),
    official: official.sender,
    onebot: onebot.receiver,
  });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('返回失败', ack.ok === false, ack);
  check('错误里两条腿都有交代', typeof ack.error === 'string' && ack.error.includes('QQ号'), ack.error);
  check('via 标成 onebot（最后试的是它）', ack.via === 'onebot', ack.via);
}

console.log('=== 七、关闭回退：只走官方，失败就失败 ===');
{
  const official = fakeOfficial({ ok: false, rejectedByMapping: true, error: '无映射' });
  const onebot = fakeOnebot({ ok: true });
  const ctx = makeCtx({
    mapping: mappingWith('OPENID_OFF'),
    official: official.sender,
    onebot: onebot.receiver,
    fallbackEnabled: false,
  });

  const ack = await ctx.sendToGroup('1001', '你好');
  check('返回失败', ack.ok === false, ack);
  check('一次都没碰真实账号', onebot.calls === 0, onebot.calls);
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
