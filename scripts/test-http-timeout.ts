/**
 * 验证 fetchWithTimeout 真的会超时，而不是永久挂住。
 *
 * 关键场景：对端接受连接但永不响应（网络黑洞、半死连接）。
 * 裸 fetch 在这里会一直 await，进程看着正常，实际卡死。
 */

import http from 'node:http';
import { fetchWithTimeout } from '../src/core/http.ts';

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

// 一个永远不回包的服务器
const hang = http.createServer(() => {
  /* 故意不响应 */
});
await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
const hangPort = (hang.address() as { port: number }).port;

// 一个正常回包的服务器
const ok = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ hello: 'world' }));
});
await new Promise<void>((r) => ok.listen(0, '127.0.0.1', r));
const okPort = (ok.address() as { port: number }).port;

// 一个 500 的服务器
const bad = http.createServer((_req, res) => {
  res.writeHead(500);
  res.end('boom');
});
await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r));
const badPort = (bad.address() as { port: number }).port;

console.log('=== 一、正常响应照常返回 ===');
{
  const res = await fetchWithTimeout(`http://127.0.0.1:${okPort}/`);
  check('HTTP 200', res.status === 200, res.status);
  const body = await res.json();
  check('body 正确', body.hello === 'world', body);
}

console.log('=== 二、对端不回包时按时超时 ===');
{
  const t0 = Date.now();
  let err: Error | undefined;
  try {
    await fetchWithTimeout(`http://127.0.0.1:${hangPort}/`, { timeoutMs: 800 });
  } catch (e) {
    err = e as Error;
  }
  const cost = Date.now() - t0;

  check('抛出了错误', err !== undefined);
  check('在 800ms 附近返回（没有永久挂住）', cost < 2500, `${cost}ms`);
  check('错误信息说明是无响应', /无响应/.test(err?.message ?? ''), err?.message);
  check('用的是 RetryableError', err?.name === 'RetryableError', err?.name);
}

console.log('=== 三、HTTP 500 不重试、原样返回 ===');
{
  const t0 = Date.now();
  const res = await fetchWithTimeout(`http://127.0.0.1:${badPort}/`, {
    timeoutMs: 3000,
    retries: 3,
  });
  const cost = Date.now() - t0;
  check('拿到 500', res.status === 500, res.status);
  check('没有重试等待（总耗时很短）', cost < 1000, `${cost}ms`);
}

console.log('=== 四、重试次数生效 ===');
{
  const t0 = Date.now();
  let err: Error | undefined;
  try {
    await fetchWithTimeout(`http://127.0.0.1:${hangPort}/`, { timeoutMs: 300, retries: 2 });
  } catch (e) {
    err = e as Error;
  }
  const cost = Date.now() - t0;
  check('最终仍然失败', err !== undefined);
  // 3 次尝试 × 300ms + 退避(500 + 1000) ≈ 2400ms
  check('耗时反映 3 次尝试 + 退避', cost >= 2000 && cost < 6000, `${cost}ms`);
}

console.log('=== 五、连接被拒绝时快速失败 ===');
{
  // 用一个大几率无人监听的端口
  const t0 = Date.now();
  let err: Error | undefined;
  try {
    await fetchWithTimeout('http://127.0.0.1:1/', { timeoutMs: 5000 });
  } catch (e) {
    err = e as Error;
  }
  const cost = Date.now() - t0;
  check('抛出错误', err !== undefined, err?.message);
  check('快速失败而非等满 5 秒', cost < 3000, `${cost}ms`);
}

hang.close();
ok.close();
bad.close();

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
