import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithTimeout } from '../src/core/http.ts';

const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

test('正文与响应头共用截止时间，Response 保持流式且超时中断读取', async t => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let signal!: AbortSignal;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    signal = init.signal!;
    return new Response(new ReadableStream<Uint8Array>({ start(c) { source = c; } }), { headers: { 'x-fixture': 'stream' } });
  });
  const res = await fetchWithTimeout('https://offline.invalid', { timeoutMs: 60 });
  assert(res instanceof Response);
  assert.equal(res.headers.get('x-fixture'), 'stream');
  source.enqueue(new TextEncoder().encode('first'));
  const reader = res.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
  const result = await Promise.race([reader.read().then(() => 'unexpected data', () => 'aborted'), pause(180).then(() => 'hung')]);
  assert.equal(result, 'aborted');
  assert.equal(signal.aborted, true);
});

test('响应头之后的外部 signal 仍中断正文，不重试用户取消', async t => {
  const external = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(new ReadableStream({}));
  });
  const res = await fetchWithTimeout('https://offline.invalid', { signal: external.signal, timeoutMs: 100, retries: 2 });
  const body = res.text();
  external.abort(new Error('caller cancelled'));
  const result = await Promise.race([body.then(() => 'unexpected', e => String(e)), pause(160).then(() => 'hung')]);
  assert.match(result, /caller cancelled/);
  assert.equal(calls, 1);
});

test('正文读完与取消后清理 timer 和外部监听，保留 clone/json 等 Response 方法', async t => {
  const external = new AbortController();
  const removed = t.mock.method(external.signal, 'removeEventListener');
  let signal!: AbortSignal;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    signal = init.signal!;
    return new Response('{"ok":true}');
  });
  const res = await fetchWithTimeout('https://offline.invalid', { signal: external.signal, timeoutMs: 25 });
  const clone = res.clone();
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(await clone.text(), '{"ok":true}');
  await pause(45);
  assert.equal(signal.aborted, false);
  assert(removed.mock.calls.length > 0);
});

test('调用前已取消的 signal 不发请求', async t => {
  const external = new AbortController();
  external.abort(new Error('cancel before fetch'));
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('bad'));
  await assert.rejects(fetchWithTimeout('https://offline.invalid', { signal: external.signal }), /cancel before fetch/);
  assert.equal(fetch.mock.calls.length, 0);
});

test('正文主动 cancel 清理超时并取消源流', async t => {
  let signal!: AbortSignal;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    signal = init.signal!;
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  });
  const res = await fetchWithTimeout('https://offline.invalid', { timeoutMs: 25 });
  await res.body!.cancel();
  await pause(45);
  assert.equal(cancelled, true);
  assert.equal(signal.aborted, false);
});
