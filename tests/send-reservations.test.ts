import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SendLimiter, type SendLimiterOptions } from '../src/send/limits.ts';
import { OfficialSender } from '../src/send/official.ts';
import type { MappingStore } from '../src/route/mapping.ts';
import type { TokenManager } from '../src/core/token.ts';
import { initLog } from '../src/core/log.ts';

initLog({ level: 'error' });

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function sender(opts: SendLimiterOptions = {}) {
  const limiter = new SendLimiter(opts);
  const s = new OfficialSender({
    tokens: { authHeader: async () => 'fixture' } as unknown as TokenManager,
    mapping: { byGroupId: (id: string) => ({ group_openid: `OPEN_${id}`, capability: 'L1' }) } as unknown as MappingStore,
    apiBase: 'http://offline.invalid',
  });
  // 只替换内存配额；请求均由下面的 fetch 替身接管，不建 socket。
  Object.assign(s, { limiter });
  return { s, limiter };
}

const paths = {
  group: (s: OfficialSender, id: string) => s.sendGroup(id, 'text'),
  private: (s: OfficialSender, id: string) => s.sendPrivate(id, 'text'),
  markdown: (s: OfficialSender, id: string) => s.sendGroupMarkdown(id, '**text**'),
  localMedia: (s: OfficialSender, id: string) => s.sendGroupMediaLocal(id, new Uint8Array([1]), 'fixture.png'),
  groupMedia: (s: OfficialSender, id: string) => s.sendGroupMedia(id, 'https://fixture.invalid/image.png'),
  privateMedia: (s: OfficialSender, id: string) => s.sendPrivateMedia(id, 'https://fixture.invalid/image.png'),
};

for (const [name, send] of Object.entries(paths)) {
  test(`${name}：并发发送前预占关系配额，媒体在上传前也要拦截`, async () => {
    const { s } = sender({ perRelationPerMinute: 2 });
    const finish = gate();
    let messages = 0, uploads = 0;
    s.uploadGroupMediaLocal = async () => { uploads++; await finish.promise; return { fileInfo: 'fixture' }; };
    const saved = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/files')) { uploads++; return Response.json({ file_info: 'fixture' }); }
      messages++;
      await finish.promise;
      return Response.json({ id: `sent-${messages}` });
    };
    const pending = Array.from({ length: 8 }, () => send(s, 'g1'));
    try {
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(s.remainingQuota('g1').perRelation, 0, '在途请求已经占用额度');
      if (name === 'localMedia') assert.equal(uploads, 2);
      else assert.equal(messages, 2);
      if (name === 'groupMedia' || name === 'privateMedia') assert.equal(uploads, 2);
      finish.resolve();
      const results = await Promise.all(pending);
      assert.equal(results.filter((r) => r.ok).length, 2);
      assert.equal(messages, 2);
    } finally { finish.resolve(); await Promise.allSettled(pending); globalThis.fetch = saved; }
  });

  test(`${name}：失败和抛异常均释放三个维度的预占`, async () => {
    const { s } = sender({ globalPerMinute: 1, perRelationPerMinute: 1, perGroupDaily: 1 });
    const saved = globalThis.fetch;
    let fail = true;
    s.uploadGroupMediaLocal = async () => ({ fileInfo: 'fixture' });
    globalThis.fetch = async (url) => String(url).endsWith('/files')
      ? Response.json({ file_info: 'fixture' })
      : fail ? Response.json({ code: 123, message: 'fixture fail' }) : Response.json({ id: 'ok' });
    try {
      assert.equal((await send(s, 'g1')).ok, false);
      assert.deepEqual(s.remainingQuota('g1'), { global: 1, perRelation: 1, daily: 1, effective: 1 });
      const tokens = (s as unknown as { opts: { tokens: { authHeader: () => Promise<string> } } }).opts.tokens;
      const auth = tokens.authHeader;
      tokens.authHeader = async () => { throw new Error('fixture auth failure'); };
      await assert.rejects(() => send(s, 'g1'), /fixture auth failure/);
      assert.equal(s.remainingQuota('g1').effective, 1);
      tokens.authHeader = auth;
      fail = false;
      assert.equal((await send(s, 'g1')).ok, true);
      assert.deepEqual(s.remainingQuota('g1'), { global: 0, perRelation: 0, daily: 0, effective: 0 });
    } finally { globalThis.fetch = saved; }
  });
}

test('混合主动路径共享全局额度，慢群不会串行阻塞其它关系', async () => {
  const { s } = sender({ globalPerMinute: 3 });
  const finish = gate();
  const called: string[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => {
    called.push(String(url));
    if (String(url).includes('OPEN_slow')) await finish.promise;
    return Response.json({ id: 'fixture' });
  };
  const slow = s.sendGroup('slow', 'slow');
  try {
    await new Promise<void>((r) => setImmediate(r));
    assert.equal((await s.sendPrivate('user', 'fast')).ok, true, '其它关系不等慢群网络完成');
    assert.equal((await s.sendGroupMarkdown('fast', 'fast')).ok, true);
    assert.equal((await s.sendGroup('overflow', 'overflow')).ok, false);
    assert.equal(called.length, 3);
    finish.resolve();
    assert.equal((await slow).ok, true);
  } finally { finish.resolve(); await Promise.allSettled([slow]); globalThis.fetch = saved; }
});

test('被动文本、私聊、Markdown和本地媒体保持免主动配额', async () => {
  const { s } = sender({ globalPerMinute: 1, perRelationPerMinute: 1, perGroupDaily: 1 });
  const saved = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ id: 'fixture' });
  try {
    assert.equal((await s.sendGroup('g1', 'active')).ok, true);
    assert.equal((await s.sendGroup('g1', 'msg reply', { msgId: 'incoming' })).ok, true);
    assert.equal((await s.sendPrivate('g1', 'event reply', { eventId: 'event' })).ok, true);
    assert.equal((await s.sendGroupMarkdown('g1', 'reply', { eventId: 'event' })).ok, true);
    s.uploadGroupMediaLocal = async () => ({ fileInfo: 'fixture' });
    assert.equal((await s.sendGroupMediaLocal('g1', new Uint8Array([1]), 'x', 1, { msgId: 'incoming' })).ok, true);
    assert.equal(s.remainingQuota('g1').daily, 0);
  } finally { globalThis.fetch = saved; }
});

test('原子凭据幂等结算、慢请求不因分钟过期被重复放行', () => {
  const savedNow = Date.now;
  let now = Date.parse('2026-12-12T15:59:59Z');
  Date.now = () => now;
  try {
    const l = new SendLimiter({ globalPerMinute: 1, perRelationPerMinute: 1, perGroupDaily: 10 });
    const first = l.reserve('g', false);
    if (!first.allowed) throw new Error('fixture reservation rejected');
    now += 61_000;
    assert.equal(l.reserve('g', false).allowed, false, '未完成请求的预占不随分钟自动失效');
    first.release(); first.release(); first.commit();
    assert.equal(l.remaining('g').effective, 1, '释放后不能再次提交');
    const second = l.reserve('g', false);
    if (!second.allowed) throw new Error('fixture reservation rejected');
    second.commit(); second.commit(); second.release();
    assert.equal(l.remaining('g').daily, 9, '提交后不能撤回或重复记账');
    now += 61_000;
    assert.equal(l.remaining('g').global, 1);
  } finally { Date.now = savedNow; }
});

test('日界固定北京时间，跨零点在途请求按完成日结算', () => {
  const savedNow = Date.now;
  let now = Date.parse('2026-12-12T15:59:59Z');
  Date.now = () => now;
  try {
    const l = new SendLimiter({ globalPerMinute: 10, perRelationPerMinute: 10, perGroupDaily: 1 });
    const first = l.reserve('g', false);
    if (!first.allowed) throw new Error('fixture reservation rejected');
    now += 1_000;
    assert.equal(l.remaining('g').daily, 0, '跨日未完成预占仍占当天额度');
    first.commit();
    now += 61_000;
    assert.equal(l.reserve('g', false).allowed, false, '成功计入北京时间次日而不是预占日');
    now = Date.parse('2026-12-13T16:00:00Z');
    assert.equal(l.remaining('g').daily, 1, '北京时间下一日零点重置，和宿主时区无关');
  } finally { Date.now = savedNow; }
});

test('每日限额独立于分钟限额，同时预占失败不留下半笔记录', () => {
  const l = new SendLimiter({ perGroupDaily: 1, globalPerMinute: 10, perRelationPerMinute: 10 });
  const first = l.reserve('g', false);
  assert.equal(first.allowed, true);
  assert.equal(l.reserve('g', false).allowed, false);
  assert.equal(l.remaining('other').global, 9);
  if (first.allowed) first.release();
  assert.equal(l.remaining('g').effective, 1);
});

for (const name of ['localMedia', 'groupMedia', 'privateMedia'] as const) {
  test(`${name}：上传返回失败或抛异常不记消息额度`, async () => {
    const { s } = sender({ globalPerMinute: 1, perRelationPerMinute: 1, perGroupDaily: 1 });
    const saved = globalThis.fetch;
    let called = 0;
    globalThis.fetch = async () => { called++; throw new Error('unexpected network call'); };
    try {
      const method = name === 'localMedia' ? 'uploadGroupMediaLocal' : name === 'groupMedia' ? 'uploadGroupMedia' : 'uploadPrivateMedia';
      s[method] = async () => undefined;
      assert.equal((await paths[name](s, 'g')).ok, false);
      assert.equal(s.remainingQuota('g').effective, 1);
      s[method] = async () => { throw new Error('fixture upload failure'); };
      await assert.rejects(() => paths[name](s, 'g'), /fixture upload failure/);
      assert.equal(s.remainingQuota('g').effective, 1);
      assert.equal(called, 0, '上传失败时没有发送消息');
    } finally { globalThis.fetch = saved; }
  });
}

test('自己消息锚点被剔除后按主动消息预占，合法 event_id 仍是被动', async () => {
  const { s } = sender({ globalPerMinute: 1 });
  const saved = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ id: 'self' }); };
  try {
    assert.equal((await s.sendGroup('g', 'first')).ok, true);
    assert.equal((await s.sendGroup('g', 'self reply', { msgId: 'self' })).ok, false);
    assert.equal(calls, 1, '被剔除锚点不能绕过主动配额');
    assert.equal((await s.sendGroup('g', 'event', { msgId: 'self', eventId: 'event' })).ok, true);
  } finally { globalThis.fetch = saved; }
});

test('发送已成功但 onSent 抛错仍保留成功配额', async () => {
  const { s } = sender({ globalPerMinute: 1 });
  const saved = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ id: 'self' });
  const opts = (s as unknown as { opts: { onSent: () => void } }).opts;
  opts.onSent = () => { throw new Error('fixture observer failure'); };
  try {
    await assert.rejects(() => s.sendGroup('g', 'first'), /fixture observer failure/);
    assert.equal(s.remainingQuota('g').global, 0);
  } finally { globalThis.fetch = saved; }
});

test('原 M11：默认单关系 25 并发只发送并成功 20 条', async () => {
  const { s } = sender();
  const finish = gate();
  const saved = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; await finish.promise; return Response.json({ id: 'fixture' }); };
  const pending = Array.from({ length: 25 }, (_, i) => s.sendGroup('g', `fixture ${i}`));
  try {
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(calls, 20);
    finish.resolve();
    const results = await Promise.all(pending);
    assert.equal(results.filter((r) => r.ok).length, 20);
    assert.equal(s.remainingQuota('g').perRelation, 0);
  } finally { finish.resolve(); await Promise.allSettled(pending); globalThis.fetch = saved; }
});

test('六类主动消息并发共享同一 Bot 全局预占', async () => {
  const { s } = sender({ globalPerMinute: 3 });
  const finish = gate();
  const saved = globalThis.fetch;
  let messages = 0;
  s.uploadGroupMediaLocal = async () => ({ fileInfo: 'fixture' });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/files')) return Response.json({ file_info: 'fixture' });
    messages++;
    await finish.promise;
    return Response.json({ id: 'fixture' });
  };
  const pending = Object.values(paths).map((send, i) => send(s, `relation-${i}`));
  try {
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(messages, 3);
    assert.equal(s.remainingQuota('another').global, 0);
    finish.resolve();
    assert.equal((await Promise.all(pending)).filter((r) => r.ok).length, 3);
  } finally { finish.resolve(); await Promise.allSettled(pending); globalThis.fetch = saved; }
});
