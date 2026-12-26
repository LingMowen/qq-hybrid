import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { OfficialReceiver } from '../src/recv/official.ts';
import { OneBotReceiver } from '../src/recv/onebot.ts';
import type { TokenManager } from '../src/core/token.ts';

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  readonly sent: { op?: number; action?: string; echo?: string; d?: unknown }[] = [];
  private listeners = new Map<string, Set<(ev: any) => void>>();
  constructor(_url: string) { FakeWebSocket.instances.push(this); }
  addEventListener(type: string, fn: (ev: any) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (ev: any) => void): void { this.listeners.get(type)?.delete(fn); }
  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('socket closed');
    this.sent.push(JSON.parse(data));
  }
  close(): void { this.readyState = FakeWebSocket.CLOSED; }
  emit(type: string, event: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  frame(frame: unknown): void { this.emit('message', { data: JSON.stringify(frame) }); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(t: TestContext) {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  FakeWebSocket.instances = [];
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10_000 });
  t.after(() => { globalThis.WebSocket = original; });
  const tokens = {
    authHeader: async () => 'offline-auth',
    get: async () => 'offline-token',
  };
  const statuses: string[] = [];
  const messages: string[] = [];
  const official = new OfficialReceiver({
    tokens: tokens as unknown as TokenManager,
    intents: 0,
    onMessage: (m) => messages.push(m.text),
    onStatus: (s) => statuses.push(s),
  });
  const onebot = new OneBotReceiver({
    url: 'ws://offline.invalid/', token: '',
    onMessage: (m) => messages.push(m.text),
    onStatus: (s) => statuses.push(s),
  });
  t.after(() => { official.close(); onebot.close(); });
  return { official, onebot, tokens, statuses, messages };
}

const gateway = () => Response.json({ url: 'wss://offline.invalid/gateway' });
const hello = { op: 10, d: { heartbeat_interval: 40_000 } };
const ready = { op: 0, t: 'READY', s: 1, d: { session_id: 'offline-session' } };
const flush = () => setImmediate();

test('official: close 期间迟到的 gateway 成功不再创建 WebSocket', async (t) => {
  const { official } = setup(t);
  const response = deferred<Response>();
  t.mock.method(globalThis, 'fetch', () => response.promise);
  const connecting = official.connect();
  await flush();
  official.close();
  response.resolve(gateway());
  await connecting;
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('official: close 期间迟到的 gateway 失败不再重试', async (t) => {
  const { official } = setup(t);
  const response = deferred<Response>();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => { requests++; return response.promise; });
  const connecting = official.connect();
  await flush();
  official.close();
  response.reject(new Error('offline gateway failed'));
  await connecting;
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(requests, 1);
});

test('official: close 后同实例重连，上一代 gateway 完成不能替换新连接', async (t) => {
  const { official } = setup(t);
  const oldResponse = deferred<Response>();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => ++requests === 1 ? oldResponse.promise : Promise.resolve(gateway()));
  const oldConnect = official.connect();
  await flush();
  official.close();
  await official.connect();
  const current = FakeWebSocket.instances[0];
  oldResponse.resolve(gateway());
  await oldConnect;
  assert.equal(FakeWebSocket.instances.length, 1);
  current.frame(ready);
  assert.equal(official.ready, true);
});

test('official: 上一代 socket 的 open/message/error/close 不污染重启后的连接', async (t) => {
  const { official, statuses, messages } = setup(t);
  t.mock.method(globalThis, 'fetch', async () => gateway());
  await official.connect();
  const old = FakeWebSocket.instances[0];
  old.frame(ready);
  official.close();
  await official.connect();
  const current = FakeWebSocket.instances[1];
  assert.equal(official.ready, false, '新连接必须等自己的 READY');
  statuses.length = 0;
  old.emit('open');
  old.frame({ op: 0, t: 'GROUP_MESSAGE_CREATE', s: 99, d: { content: 'stale' } });
  old.frame(ready);
  old.frame({ op: 9 });
  old.emit('error', { message: 'stale error' });
  old.emit('close', { code: 1006 });
  t.mock.timers.tick(30_000);
  await flush();
  assert.deepEqual(statuses, []);
  assert.deepEqual(messages, []);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(current.readyState, FakeWebSocket.OPEN);
  current.frame(ready);
  assert.equal(official.ready, true);
});

test('official: 等 token 的旧 Identify 不得发送到重启后的 socket', async (t) => {
  const { official, tokens } = setup(t);
  const token = deferred<string>();
  tokens.get = () => token.promise;
  t.mock.method(globalThis, 'fetch', async () => gateway());
  await official.connect();
  const old = FakeWebSocket.instances[0];
  old.frame(hello);
  official.close();
  await official.connect();
  const current = FakeWebSocket.instances[1];
  token.resolve('offline-token');
  await flush();
  assert.equal(current.sent.length, 0);
  assert.deepEqual(old.sent, []);
  current.frame(hello);
  await flush();
  assert.equal(current.sent[0]?.op, 2);
});

test('official: 等 token 的旧 Resume 不得发送到重启后的 socket', async (t) => {
  const { official, tokens } = setup(t);
  const token = deferred<string>();
  tokens.get = () => token.promise;
  t.mock.method(globalThis, 'fetch', async () => gateway());
  await official.connect();
  const first = FakeWebSocket.instances[0];
  first.frame(ready);
  first.close();
  first.emit('close', { code: 1006 });
  t.mock.timers.tick(1000);
  await flush();
  const resuming = FakeWebSocket.instances[1];
  resuming.frame(hello);
  official.close();
  await official.connect();
  const current = FakeWebSocket.instances[2];
  token.resolve('offline-token');
  await flush();
  assert.deepEqual(current.sent, []);
  assert.deepEqual(resuming.sent, []);
});

test('official: close 清理首次心跳延时，不向下一代 socket 发旧心跳', async (t) => {
  const { official } = setup(t);
  t.mock.method(globalThis, 'fetch', async () => gateway());
  await official.connect();
  FakeWebSocket.instances[0].frame(hello);
  await flush();
  official.close();
  await official.connect();
  const current = FakeWebSocket.instances[1];
  t.mock.timers.tick(2000);
  assert.deepEqual(current.sent, []);
});

test('onebot: 上一代 socket 事件不改变新连接状态，也不分发旧消息', (t) => {
  const { onebot, statuses, messages } = setup(t);
  onebot.connect();
  const old = FakeWebSocket.instances[0];
  old.frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect' });
  onebot.close();
  onebot.connect();
  const current = FakeWebSocket.instances[1];
  assert.equal(onebot.isAccountOnline(), undefined);
  assert.equal(onebot.getHeartbeatAgeMs(), Infinity);
  old.emit('open');
  old.frame({ post_type: 'message', message_type: 'private', message: 'stale' });
  old.frame({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'disable' });
  old.emit('error', { message: 'stale error' });
  old.emit('close', { code: 1006 });
  t.mock.timers.tick(30_000);
  assert.deepEqual(statuses, []);
  assert.deepEqual(messages, []);
  assert.equal(FakeWebSocket.instances.length, 2);
  current.emit('open');
  current.frame({ post_type: 'message', message_type: 'private', message: 'current' });
  assert.deepEqual(statuses, ['open']);
  assert.deepEqual(messages, ['current']);
  assert.equal(onebot.connected, true);
});

test('onebot: 等待连接的旧 action 重试不能跨 close/reconnect 发送', async (t) => {
  const { onebot } = setup(t);
  onebot.connect();
  FakeWebSocket.instances[0].close();
  const action = onebot.callAction('offline_action', {}, 100, { attempts: 2, delaysMs: [500] });
  onebot.close();
  onebot.connect();
  const current = FakeWebSocket.instances[1];
  t.mock.timers.tick(500);
  await flush();
  const sent = [...current.sent];
  t.mock.timers.tick(100);
  const result = await action;
  assert.deepEqual(sent, []);
  assert.equal(result.ok, false);
});

test('official: 等 authHeader 时 close，不继续发起 gateway 请求', async (t) => {
  const { official, tokens } = setup(t);
  const authorization = deferred<string>();
  tokens.authHeader = () => authorization.promise;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; return gateway(); });
  const connecting = official.connect();
  official.close();
  authorization.resolve('offline-auth');
  await connecting;
  assert.equal(requests, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('official: 旧 gateway 失败不能给重启后的连接安排重试', async (t) => {
  const { official } = setup(t);
  const oldResponse = deferred<Response>();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => ++requests === 1 ? oldResponse.promise : Promise.resolve(gateway()));
  const connecting = official.connect();
  await flush();
  official.close();
  await official.connect();
  oldResponse.reject(new Error('offline stale failure'));
  await connecting;
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(requests, 2);
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('onebot: action 等自动重连时仍可在恢复后发送并收到响应', async (t) => {
  const { onebot } = setup(t);
  onebot.connect();
  const old = FakeWebSocket.instances[0];
  old.close();
  old.emit('close', { code: 1006 });
  const action = onebot.callAction('offline_action', {}, 100, { attempts: 2, delaysMs: [1500] });
  t.mock.timers.tick(1000);
  const current = FakeWebSocket.instances[1];
  t.mock.timers.tick(500);
  await flush();
  assert.equal(current.sent[0]?.action, 'offline_action');
  current.frame({ echo: current.sent[0].echo, status: 'ok', retcode: 0, data: 'restored' });
  assert.deepEqual(await action, { ok: true, data: 'restored' });
});
