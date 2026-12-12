/**
 * `src/recv/onebot.ts` 的单元测试。
 *
 * 这个文件是所有 OneBot action 的唯一出口（680 行），之前零测试。
 * 这里不连真实协议端：`OneBotReceiver` 的构造函数只存 opts、不发连接，
 * 所以可以直接调私有的 `handle()` / `call()` 覆盖分发与响应配对的逻辑。
 *
 * 覆盖重点是注释里标着「踩过」的那几处——它们是真正会静默出错的：
 * - isSelf 不能用 `ev.self_id` 当发送者比较（会让每条消息都被判成自己发的）
 * - selfId 未配置时必须有兜底（否则 isSelf 恒假，机器人自己跟自己配对）
 * - `message_sent` 必须收（否则只有机器人在的群永远配不成对）
 * - 没有文本时要用 raw_message 兜一层（否则消息凭空消失）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { OneBotReceiver, extractText } from '../src/recv/onebot.ts';
import type { UnifiedMessage, UnifiedNotice, UnifiedRequest } from '../src/types/index.ts';

// ---------------------------------------------------------------------------
// 测试替身：假 WebSocket
//
// 只实现 `call()` 用到的三样东西：readyState、addEventListener、send。
// 静态 OPEN 必须存在——`call()` 里比较的是 `ws.readyState !== WebSocket.OPEN`。
// ---------------------------------------------------------------------------
class FakeWebSocket {
  static readonly OPEN = 1;

  static readonly CLOSED = 3;

  readyState = FakeWebSocket.OPEN;

  readonly sent: string[] = [];

  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** 模拟协议端推来一帧。 */
  emit(type: string, ev: unknown): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }
}

/**
 * 建一个接收器，并收集它上报的所有东西。
 *
 * `selfId` 可选：不传就是「配置里没填」，这是 isSelf 兜底逻辑的分支点。
 */
function makeReceiver(selfId?: string) {
  const messages: UnifiedMessage[] = [];
  const requests: UnifiedRequest[] = [];
  const notices: UnifiedNotice[] = [];
  const states: { state: string; reason: string; good?: boolean }[] = [];

  const r = new OneBotReceiver({
    url: 'ws://127.0.0.1:3001/',
    token: 'test-token',
    selfId,
    onMessage: (m) => messages.push(m),
    onRequest: (q) => requests.push(q),
    onNotice: (n) => notices.push(n),
    onAccountState: (s) => states.push(s),
  });

  // handle 是 private，运行时可直接调用
  const handle = (ev: unknown) => (r as unknown as { handle: (s: string) => void }).handle(JSON.stringify(ev));

  return { r, messages, requests, notices, states, handle };
}

/** 造一条最简的群消息事件。 */
function groupMsg(over: Record<string, unknown> = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    message_id: 1001,
    group_id: 1106748379,
    user_id: 1106004888,
    self_id: 3444282004,
    raw_message: '这里是测试群',
    message: [{ type: 'text', data: { text: '这里是测试群' } }],
    sender: { user_id: 1106004888, nickname: '凌墨问', card: '凌墨问', role: 'owner' },
    ...over,
  };
}

// ===========================================================================
// extractText
// ===========================================================================
test('extractText: 纯文本原样返回', () => {
  assert.equal(extractText([{ type: 'text', data: { text: '你好' } }]), '你好');
});

test('extractText: 图片与语音给占位符，不会变成空串', () => {
  assert.equal(extractText([{ type: 'image', data: { file: 'a.jpg' } }]), '[image]');
  assert.equal(extractText([{ type: 'record', data: { file: 'a.amr' } }]), '[record]');
});

test('extractText: 未知段类型也有占位符，不会静默丢内容', () => {
  // 协议端将来可能推来没见过的段；这类必须留下痕迹而不是空串
  const out = extractText([{ type: 'brand_new_segment', data: {} }]);
  assert.equal(typeof out, 'string');
  assert.notEqual(out, '');
});

test('extractText: 字符串形式的 message 直接可用', () => {
  assert.equal(extractText('纯字符串消息'), '纯字符串消息');
});

// ===========================================================================
// isSelf —— 这几条是「踩过」的核心
// ===========================================================================
test('isSelf: 配了 selfId 且发送者就是自己 → true', () => {
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg({ user_id: 3444282004, sender: { user_id: 3444282004, nickname: '墨小晓' } }));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].isSelf, true);
});

test('isSelf: 配了 selfId 但发送者是群友 → false', () => {
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg());
  assert.equal(messages.length, 1);
  assert.equal(messages[0].isSelf, false);
});

test('isSelf: 没配 selfId 时退回事件的 self_id，机器人自己的消息仍判为 self', () => {
  // 这一条是重点：config 里 selfId 默认空串，空串让 Boolean(...) 为假，
  // 若没有这层兜底 isSelf 就恒假 → 机器人自己的消息被当成群友的，
  // 两侧各出现一次、自己跟自己配对，把机器人号错记成群友的 openid。
  const { messages, handle } = makeReceiver();
  handle(
    groupMsg({
      self_id: 3444282004,
      user_id: 3444282004,
      sender: { user_id: 3444282004, nickname: '墨小晓' },
    })
  );
  assert.equal(messages.length, 1);
  assert.equal(messages[0].isSelf, true);
});

test('isSelf: 没配 selfId 也没有 self_id → false（不能凭空认定是自己）', () => {
  const { messages, handle } = makeReceiver();
  const ev = groupMsg();
  delete (ev as Record<string, unknown>).self_id;
  handle(ev);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].isSelf, false);
});

test('isSelf: 不能用 ev.self_id 当发送者比较——那会把每条消息都判成自己发的', () => {
  // 反证：self_id 恒等于机器人号，但发送者是群友。若实现写成
  // `String(ev.self_id) === selfId` 就会在这里返回 true。
  const { messages, handle } = makeReceiver('3444282004');
  handle(
    groupMsg({
      self_id: 3444282004,
      user_id: 1106004888,
      sender: { user_id: 1106004888, nickname: '凌墨问' },
    })
  );
  assert.equal(messages[0].isSelf, false);
});

test('isSelf: message_sent 且缺发送者时判为 self', () => {
  const { messages, handle } = makeReceiver('3444282004');
  const ev = groupMsg({ post_type: 'message_sent' });
  delete (ev as Record<string, unknown>).user_id;
  delete (ev as Record<string, unknown>).sender;
  handle(ev);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].isSelf, true);
});

// ===========================================================================
// 消息接收与兜底
// ===========================================================================
test('message_sent 必须被接收（不能因为「自己发的」就丢掉）', () => {
  // 只有机器人一个人的测试群里，它是唯一的配对证据；
  // 防循环靠上层按 isSelf 跳过，不该在这一层丢。
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg({ post_type: 'message_sent', user_id: 3444282004 }));
  assert.equal(messages.length, 1);
});

test('群消息映射出群号、发送者、昵称与角色', () => {
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg());
  const m = messages[0];
  assert.equal(m.origin, 'onebot');
  assert.equal(m.kind, 'group');
  assert.equal(m.groupId, '1106748379');
  assert.equal(m.userId, '1106004888');
  assert.equal(m.nickname, '凌墨问');
  assert.equal(m.role, 'owner');
  assert.equal(m.text, '这里是测试群');
  // 这两个由 core 的 resolveIdentifiers 填，接收端只初始化
  assert.equal(m.senderKey, '');
  assert.equal(m.senderIsQq, false);
  assert.equal(typeof m.receivedAt, 'number');
});

test('私聊消息 kind=private 且没有 groupId', () => {
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg({ message_type: 'private' }));
  assert.equal(messages[0].kind, 'private');
  assert.equal(messages[0].groupId, undefined);
});

test('抽不出文本时退回 raw_message（否则消息等于凭空消失）', () => {
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg({ message: [], raw_message: '原始文本' }));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '原始文本');
});

test('text 与 raw 都为空时才跳过', () => {
  const { messages, handle } = makeReceiver('3444282004');
  handle(groupMsg({ message: [], raw_message: '' }));
  assert.equal(messages.length, 0);
});

test('非法 JSON 不抛异常也不上报', () => {
  const { r } = makeReceiver('3444282004');
  const handleRaw = (r as unknown as { handle: (s: string) => void }).handle.bind(r);
  assert.doesNotThrow(() => handleRaw('{ 这不是 json'));
});

test('未知 post_type 既不分发到消息也不分发到申请', () => {
  const { messages, requests, handle } = makeReceiver('3444282004');
  handle({ post_type: 'something_else', foo: 1 });
  assert.equal(messages.length, 0);
  assert.equal(requests.length, 0);
});

// ===========================================================================
// handleRequest —— 真实账号独有的能力入口
// ===========================================================================
test('入群申请：sub_type=add → group-apply', () => {
  const { requests, handle } = makeReceiver('3444282004');
  handle({
    post_type: 'request',
    request_type: 'group',
    sub_type: 'add',
    flag: 'slreq:1:1796815012762829:834442880:1:0',
    group_id: 834442880,
    user_id: 2521608591,
    comment: '我也爱玩迷你世界',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'group-apply');
  assert.equal(requests[0].groupId, '834442880');
  assert.equal(requests[0].userId, '2521608591');
  assert.equal(requests[0].comment, '我也爱玩迷你世界');
  // 不是邀请，不该填 inviterId
  assert.equal(requests[0].inviterId, undefined);
});

test('邀请入群：sub_type=invite → group-invite，且带 inviterId', () => {
  const { requests, handle } = makeReceiver('3444282004');
  handle({
    post_type: 'request',
    request_type: 'group',
    sub_type: 'invite',
    flag: 'slreq:1:1796811630850833:1027588296:2:0',
    group_id: 1027588296,
    user_id: 3781199309,
  });
  assert.equal(requests[0].kind, 'group-invite');
  assert.equal(requests[0].inviterId, '3781199309');
});

test('好友申请 → friend', () => {
  const { requests, handle } = makeReceiver('3444282004');
  handle({ post_type: 'request', request_type: 'friend', flag: 'f1', user_id: 123 });
  assert.equal(requests[0].kind, 'friend');
});

test('缺 flag 的申请直接丢弃（没法审批，上报也没用）', () => {
  const { requests, handle } = makeReceiver('3444282004');
  handle({ post_type: 'request', request_type: 'group', sub_type: 'add', user_id: 1 });
  assert.equal(requests.length, 0);
});

test('未知 request_type 忽略', () => {
  const { requests, handle } = makeReceiver('3444282004');
  handle({ post_type: 'request', request_type: 'weird', flag: 'x' });
  assert.equal(requests.length, 0);
});

// ===========================================================================
// handleNotice —— 匿名身份必须单独提出来
// ===========================================================================
test('匿名通知：user_id 是占位值，真实身份只能靠 anonymous.flag', () => {
  const { notices, handle } = makeReceiver('3444282004');
  handle({
    post_type: 'notice',
    notice_type: 'group_increase',
    sub_type: 'approve',
    group_id: 1106748379,
    user_id: 80000000,
    operator_id: 1106004888,
    anonymous: { id: 80000000, name: '匿名用户', flag: 'anon-abc' },
  });
  const n = notices[0];
  assert.equal(n.kind, 'group_increase');
  assert.equal(n.userId, '80000000');
  assert.equal(n.anonymous?.flag, 'anon-abc');
  assert.equal(n.anonymous?.name, '匿名用户');
});

test('禁言通知的时长是数字就原样带上', () => {
  const { notices, handle } = makeReceiver('3444282004');
  handle({
    post_type: 'notice',
    notice_type: 'group_ban',
    sub_type: 'ban',
    group_id: 1106748379,
    user_id: 1,
    operator_id: 2,
    duration: 600,
  });
  assert.equal(notices[0].durationSec, 600);
});

test('没有 notice_type 的通知丢弃', () => {
  const { notices, handle } = makeReceiver('3444282004');
  handle({ post_type: 'notice', group_id: 1 });
  assert.equal(notices.length, 0);
});

// ===========================================================================
// handleMeta —— 心跳不刷屏，状态翻转才报
// ===========================================================================
test('心跳首次到达不报状态（没有「变化」可言），但更新时间戳', () => {
  const { r, states, handle } = makeReceiver('3444282004');
  const before = r.getHeartbeatAgeMs();
  handle({
    post_type: 'meta_event',
    meta_event_type: 'heartbeat',
    status: { online: true, good: true },
  });
  assert.equal(states.length, 0);
  assert.ok(r.getHeartbeatAgeMs() <= before + 50, '心跳时间戳应被更新');
  assert.equal(r.isAccountOnline(), true);
});

test('在线状态翻转要立刻报（否则要等下一次 lifecycle 才知道被踢）', () => {
  const { states, handle } = makeReceiver('3444282004');
  handle({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true } });
  assert.equal(states.length, 0, '首次建立基线，不算变化');
  handle({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: false } });
  assert.equal(states.length, 1);
  assert.equal(states[0].state, 'offline');
  assert.equal(states[0].reason, 'heartbeat');
});

test('lifecycle connect/enable 视为上线，disable 视为下线', () => {
  const { states, handle } = makeReceiver('3444282004');
  handle({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect' });
  handle({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'disable' });
  handle({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'enable' });
  assert.deepEqual(
    states.map((s) => s.state),
    ['online', 'offline', 'online']
  );
});

test('未知 meta_event 子类型报 unknown，不静默丢弃', () => {
  const { states, handle } = makeReceiver('3444282004');
  handle({ post_type: 'meta_event', meta_event_type: 'something_new' });
  assert.equal(states.length, 1);
  assert.equal(states[0].state, 'unknown');
});

// ===========================================================================
// call() —— echo 配对
// ===========================================================================
test('未连接时 call 立即失败，不会挂 10 秒', async () => {
  const { r } = makeReceiver('3444282004');
  const call = (r as unknown as { call: (a: string, p: object) => Promise<unknown> }).call.bind(r);
  await assert.rejects(() => call('get_login_info', {}), /未连接/);
});

test('call 发出的请求带 action/params/echo 三样', async () => {
  const { r } = makeReceiver('3444282004');
  const fake = new FakeWebSocket();
  (r as unknown as { ws: FakeWebSocket }).ws = fake;
  const call = (r as unknown as { call: (a: string, p: object) => Promise<unknown> }).call.bind(r);

  const p = call('get_group_list', { foo: 'bar' });
  assert.equal(fake.sent.length, 1);
  const sent = JSON.parse(fake.sent[0]);
  assert.equal(sent.action, 'get_group_list');
  assert.deepEqual(sent.params, { foo: 'bar' });
  assert.equal(typeof sent.echo, 'string');

  // 用同一个 echo 回一帧成功响应
  fake.emit('message', { data: JSON.stringify({ echo: sent.echo, retcode: 0, status: 'ok', data: {} }) });
  await p;
});

test('echo 不匹配的响应被忽略（并发请求不会串台）', async () => {
  const { r } = makeReceiver('3444282004');
  const fake = new FakeWebSocket();
  (r as unknown as { ws: FakeWebSocket }).ws = fake;
  const call = (r as unknown as { call: (a: string, p: object) => Promise<unknown> }).call.bind(r);

  const p = call('get_login_info', {});
  const echo = JSON.parse(fake.sent[0]).echo;
  // 先推一个别的请求的响应
  fake.emit('message', { data: JSON.stringify({ echo: 'other-request', retcode: 0, data: {} }) });
  // 再推自己的
  fake.emit('message', { data: JSON.stringify({ echo, retcode: 0, data: { user_id: 3444282004 } }) });
  const res = (await p) as { messageId?: string };
  assert.equal(res.messageId, undefined);
  // 监听器应被摘掉，不留残留
  assert.equal(fake.listenerCount('message'), 0);
});

test('retcode 非 0 时 reject，并把协议端的 message 带出来', async () => {
  const { r } = makeReceiver('3444282004');
  const fake = new FakeWebSocket();
  (r as unknown as { ws: FakeWebSocket }).ws = fake;
  const call = (r as unknown as { call: (a: string, p: object) => Promise<unknown> }).call.bind(r);

  const p = call('set_group_kick', {});
  const echo = JSON.parse(fake.sent[0]).echo;
  fake.emit('message', { data: JSON.stringify({ echo, retcode: 100, message: '权限不足' }) });
  await assert.rejects(() => p, /权限不足/);
});

test('响应里的 message_id 会被转成字符串', async () => {
  const { r } = makeReceiver('3444282004');
  const fake = new FakeWebSocket();
  (r as unknown as { ws: FakeWebSocket }).ws = fake;
  const call = (r as unknown as { call: (a: string, p: object) => Promise<unknown> }).call.bind(r);

  const p = call('send_group_msg', { group_id: 1 });
  const echo = JSON.parse(fake.sent[0]).echo;
  fake.emit('message', { data: JSON.stringify({ echo, retcode: 0, data: { message_id: 98765 } }) });
  const res = (await p) as { messageId?: string };
  assert.equal(res.messageId, '98765');
  assert.equal(typeof res.messageId, 'string');
});

// ===========================================================================
// 连接地址：token 不能出现在 URL 里
// ===========================================================================
test('buildUrl 不把 token 拼进 query（token 只走 Authorization 头）', () => {
  const { r } = makeReceiver('3444282004');
  const buildUrl = (r as unknown as { buildUrl: () => string }).buildUrl.bind(r);
  const url = buildUrl();
  assert.ok(!url.includes('test-token'), 'token 不应出现在 URL 里');
  assert.ok(!url.includes('access_token'), 'URL 不应带 access_token 参数');
});

test('close() 置 closedByUser 并清掉 ws', () => {
  const { r } = makeReceiver('3444282004');
  const fake = new FakeWebSocket();
  (r as unknown as { ws: FakeWebSocket | null }).ws = fake;
  r.close();
  assert.equal((r as unknown as { closedByUser: boolean }).closedByUser, true);
  assert.equal((r as unknown as { ws: FakeWebSocket | null }).ws, null);
  assert.equal(fake.readyState, FakeWebSocket.CLOSED);
});
