import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageDispatcher } from '../src/send/dispatch.ts';
import { GROUP_INACTIVE } from '../src/route/group-access.ts';
import type { ReplyContext } from '../src/send/official.ts';

function fixture(limit = 5, groupAllowed?: (groupId: string) => Promise<boolean>) {
  let release!: () => void;
  const wait = new Promise<void>(r => { release = r; });
  const sent: string[] = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let outcome: 'ok' | 'fail' | 'throw' = 'ok';
  const send = async (_g: string, text: string) => {
    sent.push(text);
    await wait;
    if (outcome === 'throw') throw new Error('transport disconnected');
    return outcome === 'fail' ? { ok: false, error: 'content rejected' } : { ok: true };
  };
  const record = (method: string) => async (...args: unknown[]) => {
    calls.push({ method, args });
    return send(String(args[0]), `${method}:${String(args[1])}`);
  };
  const sender = { sendGroup: record('text'), sendGroupMarkdown: record('markdown'),
    sendGroupMediaLocal: record('image'), sendGroupMedia: record('media'),
    remainingQuota: () => ({ effective: 100 }) };
  const onebot = { callAction: record('segments') };
  const dispatcher = new MessageDispatcher({ sender: sender as never, onebot: onebot as never,
    mapping: {} as never, groupPerMinute: limit, fallbackEnabled: false, groupAllowed });
  return { dispatcher, sent, calls, release, fail: () => { outcome = 'fail'; },
    throw: () => { outcome = 'throw'; }, succeed: () => { outcome = 'ok'; } };
}

const groupSends = [
  { name: '文字', send: (d: MessageDispatcher, value: string, reply?: ReplyContext) => d.sendGroup('123', value, reply) },
  { name: 'Markdown', send: (d: MessageDispatcher, value: string, reply?: ReplyContext) => d.sendGroupMarkdown('123', value, undefined, reply) },
  { name: '图片', send: (d: MessageDispatcher, value: string, reply?: ReplyContext) => d.sendGroupImage('123', new TextEncoder().encode(value), `${value}.png`, undefined, reply) },
  { name: 'URL媒体', send: (d: MessageDispatcher, value: string) => d.sendGroupMedia('123', `https://media.invalid/${value}.png`) },
  { name: '消息段', send: (d: MessageDispatcher, value: string, reply?: ReplyContext) => d.sendGroupSegments('123', [{ type: 'text', data: { text: value } }], reply) },
];

test('并发十二条只能占用五个业务发送名额', async () => {
  const h = fixture();
  const all = Array.from({ length: 12 }, (_, i) => h.dispatcher.sendGroup('g', `m${i}`));
  await new Promise<void>(r => setImmediate(r));
  const entered = h.sent.length; h.release();
  const results = await Promise.all(all);
  assert.equal(entered, 5);
  assert.equal(results.filter(r => r.rateLimited).length, 7);
});

test('同文并发共享真实失败结果，失败后可以重试', async () => {
  const h = fixture(); h.fail();
  const first = h.dispatcher.sendGroup('g', 'same');
  const second = h.dispatcher.sendGroup('g', 'same');
  await new Promise<void>(r => setImmediate(r));
  const entered = h.sent.length; h.release();
  const results = await Promise.all([first, second]);
  assert.equal(entered, 1);
  assert.deepEqual(results.map(r => r.ok), [false, false]);
  await h.dispatcher.sendGroup('g', 'same');
  assert.equal(h.sent.length, 2);
});

test('文字和Markdown共用并发业务额度，管理员豁免仍有效', async () => {
  const h = fixture(1);
  const first = h.dispatcher.sendGroup('g', 'text');
  const limitedTask = h.dispatcher.sendGroupMarkdown('g', 'md');
  const admin = h.dispatcher.sendGroupMarkdown('g', 'admin', undefined, { fromAdmin: true });
  h.release(); const [limited] = await Promise.all([limitedTask, first, admin]);
  assert.equal(limited.rateLimited, true);
  assert.equal(h.sent.length, 2);
});

test('五类消息共用并发预占和成功后的业务额度', async t => {
  for (const firstKind of groupSends) {
    await t.test(`${firstKind.name}先占名额`, async () => {
      const h = fixture(1);
      const first = firstKind.send(h.dispatcher, 'first');
      const blocked = await Promise.all(groupSends.map(kind => kind.send(h.dispatcher, `blocked-${kind.name}`)));
      assert.ok(blocked.every(result => result.rateLimited === true));
      assert.equal(h.sent.length, 1, '不同入口都不能绕过正在发送的预占');
      h.release();
      assert.equal((await first).ok, true);
      const after = await Promise.all(groupSends.map(kind => kind.send(h.dispatcher, `after-${kind.name}`)));
      assert.ok(after.every(result => result.rateLimited === true));
      assert.equal(h.sent.length, 1, '成功后仍只有一个共享业务名额');
    });
  }
});

test('相同图片字节跨文件名并发去重，字节或键盘不同则独立发送', async () => {
  const h = fixture();
  const data = new Uint8Array([1, 2, 3]);
  const first = h.dispatcher.sendGroupImage('123', data, 'first.png');
  const duplicate = h.dispatcher.sendGroupImage('123', new Uint8Array(data), 'renamed.jpg');
  const differentBytes = h.dispatcher.sendGroupImage('123', new Uint8Array([1, 2, 4]), 'first.png');
  const differentKeyboard = h.dispatcher.sendGroupImage('123', data, 'first.png', { id: 'other-keyboard' });
  h.release();
  const results = await Promise.all([first, duplicate, differentBytes, differentKeyboard]);
  assert.deepEqual(results.map(result => result.deduped === true), [false, true, false, false]);
  assert.ok(results.every(result => result.ok));
  assert.equal(h.calls.length, 3);
  assert.equal((await h.dispatcher.sendGroupImage('123', new Uint8Array(data), 'third.png')).deduped, true);
  assert.equal(h.calls.length, 3, '成功后的图片指纹同样按字节判重');
  assert.equal((await h.dispatcher.sendGroup('123', 'remaining-1')).ok, true);
  assert.equal((await h.dispatcher.sendGroup('123', 'remaining-2')).ok, true);
  assert.equal((await h.dispatcher.sendGroup('123', 'overflow')).rateLimited, true,
    '并发或成功后的图片去重均不多占额度');
});

test('各入口返回失败或抛异常都共享真实失败并释放预占与去重状态', async t => {
  for (const kind of groupSends) {
    for (const outcome of ['fail', 'throw'] as const) {
      await t.test(`${kind.name}/${outcome}`, async () => {
        const h = fixture(1);
        h[outcome]();
        const first = kind.send(h.dispatcher, 'retry');
        const duplicate = kind.send(h.dispatcher, 'retry');
        h.release();
        const [failed, shared] = await Promise.all([first, duplicate]);
        assert.equal(failed.ok, false);
        assert.equal(failed.deduped, undefined);
        assert.match(failed.error ?? '', outcome === 'fail' ? /content rejected/ : /transport disconnected/);
        assert.deepEqual(shared, failed, '并发同内容收到实际失败，不能被伪装成去重成功');
        assert.equal(h.calls.length, 1);
        h.succeed();
        const retried = await kind.send(h.dispatcher, 'retry');
        assert.equal(retried.ok, true);
        assert.equal(retried.deduped, undefined);
        assert.equal(h.calls.length, 2, '失败后原内容能再次实际发送');
        assert.equal((await h.dispatcher.sendGroup('123', 'overflow')).rateLimited, true);
      });
    }
  }
});

test('慢发送跨过一分钟仍保留预占，成功后从完成时刻计满一分钟', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const h = fixture(1);
  const first = h.dispatcher.sendGroupMedia('123', 'https://media.invalid/slow.png');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, 1, '通道已开始发送后再跨过一分钟');
  now += 61_000;
  assert.equal((await h.dispatcher.sendGroup('123', 'still-pending')).rateLimited, true);
  assert.equal(h.calls.length, 1, '未完成的预占不随分钟窗口过期');
  h.release();
  assert.equal((await first).ok, true);
  now += 59_999;
  assert.equal((await h.dispatcher.sendGroup('123', 'before-boundary')).rateLimited, true);
  now += 1;
  assert.equal((await h.dispatcher.sendGroup('123', 'at-boundary')).ok, true);
  assert.equal(h.calls.length, 2);
});

test('群门禁覆盖所有入口，管理员和允许重复也不能绕过', async () => {
  let allowed = false;
  const checked: string[] = [];
  const h = fixture(1, async groupId => { checked.push(groupId); return allowed; });
  const sends = [
    ...groupSends.map(kind => () => kind.send(h.dispatcher, 'gated', { fromAdmin: true, allowRepeat: true })),
    () => h.dispatcher.sendGroupWithKeyboard('123', 'gated-keyboard', { id: 'keyboard' }, { fromAdmin: true }),
    () => h.dispatcher.sendGroupByEvent('123', 'event-1', 'gated-event'),
  ];
  const results = await Promise.all(sends.map(send => send()));
  assert.ok(results.every(result => result.ok === false && result.error === GROUP_INACTIVE));
  assert.ok(results.every(result => result.attempts?.length === 0));
  assert.deepEqual(checked, Array(sends.length).fill('123'));
  assert.equal(h.calls.length, 0);
  allowed = true;
  h.release();
  assert.equal((await h.dispatcher.sendGroup('123', 'gated')).ok, true,
    '门禁拒绝不占额度，也不记录去重');
});

test('管理员可在普通发送占满额度时发送且不消耗普通额度，仍参与去重', async () => {
  const h = fixture(1);
  h.release();
  const admins = groupSends.filter(kind => kind.name !== 'URL媒体');
  for (const kind of admins) {
    const result = await kind.send(h.dispatcher, `admin-${kind.name}`, { fromAdmin: true });
    assert.equal(result.ok, true);
  }
  assert.equal((await h.dispatcher.sendGroupWithKeyboard('123', 'admin-keyboard', { id: 'keyboard' }, { fromAdmin: true })).ok, true);
  assert.equal((await h.dispatcher.sendGroup('123', 'ordinary')).ok, true,
    '管理员在各入口成功都不消耗普通消息额度');
  for (const kind of admins) {
    assert.equal((await kind.send(h.dispatcher, `another-admin-${kind.name}`, { fromAdmin: true })).ok, true);
    assert.equal((await kind.send(h.dispatcher, `another-admin-${kind.name}`, { fromAdmin: true })).deduped, true);
  }
  assert.equal((await h.dispatcher.sendGroup('123', 'ordinary-overflow')).rateLimited, true);
  assert.equal(h.calls.length, admins.length * 2 + 2);
});

test('allowRepeat在图片和消息段保留并发重复发送，但仍预占业务额度', async t => {
  for (const kind of groupSends.filter(kind => kind.name === '图片' || kind.name === '消息段')) {
    await t.test(kind.name, async () => {
      const h = fixture(2);
      const first = kind.send(h.dispatcher, 'repeat', { allowRepeat: true });
      const second = kind.send(h.dispatcher, 'repeat', { allowRepeat: true });
      assert.equal((await kind.send(h.dispatcher, 'repeat', { allowRepeat: true })).rateLimited, true);
      h.release();
      const results = await Promise.all([first, second]);
      assert.ok(results.every(result => result.ok && !result.deduped));
      assert.equal(h.calls.length, 2);
      assert.equal((await kind.send(h.dispatcher, 'repeat')).deduped, true,
        '允许重复的成功发送仍给普通消息留下去重指纹');
    });
  }
});

test('byEvent每次回执可同文并发发送，仍与其他入口共用业务额度', async () => {
  const h = fixture(2);
  const first = h.dispatcher.sendGroupByEvent('123', 'event-1', '已停用');
  const second = h.dispatcher.sendGroupByEvent('123', 'event-2', '已停用');
  const limited = await h.dispatcher.sendGroupByEvent('123', 'event-3', '已停用');
  assert.equal(limited.rateLimited, true);
  h.release();
  const results = await Promise.all([first, second]);
  assert.ok(results.every(result => result.ok && !result.deduped));
  assert.deepEqual(h.calls.map(call => call.args[2]), [{ eventId: 'event-1' }, { eventId: 'event-2' }]);
  assert.equal((await h.dispatcher.sendGroup('123', 'another-message')).rateLimited, true);
});

test('官方回退到OneBot只提交一次业务额度，后续不同入口仍共用剩余额度', async () => {
  const calls: string[] = [];
  const sender = {
    remainingQuota: () => ({ effective: 100 }),
    async sendGroup() { calls.push('official'); return { ok: false, error: '40034100 频控' }; },
    async sendGroupMedia() { calls.push('media'); return { ok: true }; },
  };
  const onebot = {
    async sendGroup() { calls.push('fallback'); return { messageId: 'ob-1' }; },
    async callAction() { calls.push('segments'); return { ok: true }; },
  };
  const dispatcher = new MessageDispatcher({ sender: sender as never, onebot: onebot as never,
    mapping: {} as never, groupPerMinute: 2, fallbackEnabled: true });
  const first = await dispatcher.sendGroup('123', 'fallback-message');
  assert.equal(first.ok, true);
  assert.equal(first.via, 'onebot');
  assert.deepEqual(first.attempts, ['official', 'onebot']);
  assert.equal((await dispatcher.sendGroup('123', 'fallback-message')).deduped, true,
    '回退成功仍提交内容去重指纹');
  assert.equal((await dispatcher.sendGroupMedia('123', 'https://media.invalid/next.png')).ok, true,
    '两条通道的同一次发送只消耗一个名额');
  assert.equal((await dispatcher.sendGroupSegments('123', 'overflow')).rateLimited, true);
  assert.deepEqual(calls, ['official', 'fallback', 'media']);
});
