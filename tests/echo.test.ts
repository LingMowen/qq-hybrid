/**
 * EchoSuppressor 的测试。
 *
 * 它要解决的是自激循环：官方机器人发一条消息 → OneBot 侧也看到这条（因为它就是
 * 群里真实存在的一句话）→ 当成新指令喂给插件 → 插件再回一次 → 无限循环。
 *
 * 两个关键行为必须测到：
 * ① 命中即消耗——同一条回声不该被匹配两次；
 * ② 不误杀真实消息——窗口过了就该放行。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EchoSuppressor } from '../src/core/echo.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('记住后能命中，且命中即消耗', () => {
  const e = new EchoSuppressor();
  e.remember('1106748379', '收到，已处理');
  assert.equal(e.consume('1106748379', '收到，已处理'), true);
  // 同一条回声只该被挡一次；再问就是没命中
  assert.equal(e.consume('1106748379', '收到，已处理'), false);
});

test('没 remember 过的内容不命中', () => {
  const e = new EchoSuppressor();
  assert.equal(e.consume('1106748379', '随便一句话'), false);
});

test('groupId 为空：直接不命中', () => {
  const e = new EchoSuppressor();
  e.remember('1106748379', '收到');
  // 不知道是哪个群的消息，就没法判断是不是回声，不能瞎挡
  assert.equal(e.consume(undefined, '收到'), false);
  assert.equal(e.consume('', '收到'), false);
});

test('不同群不命中', () => {
  const e = new EchoSuppressor();
  e.remember('1106748379', '收到');
  assert.equal(e.consume('999999', '收到'), false);
});

test('不同文本不命中', () => {
  const e = new EchoSuppressor();
  e.remember('1106748379', '收到');
  assert.equal(e.consume('1106748379', '收到啦'), false);
});

test('空白差异不影响匹配', () => {
  const e = new EchoSuppressor();
  e.remember('1106748379', '好的   马上处理');
  // OneBot 侧可能原样透传空白，官方侧会清理过
  assert.equal(e.consume('1106748379', ' 好的 马上处理 '), true);
});

test('多个群里同样的内容各自独立', () => {
  const e = new EchoSuppressor();
  e.remember('111', '收到');
  e.remember('222', '收到');
  assert.equal(e.consume('111', '收到'), true);
  assert.equal(e.consume('222', '收到'), true);
  assert.equal(e.stat().count, 0);
});

test('超出时间窗口：不命中', async () => {
  const e = new EchoSuppressor({ windowMs: 20 });
  e.remember('1106748379', '收到');
  await sleep(40);
  // 窗口过了，同样的内容是群里新说的话，不是回声
  assert.equal(e.consume('1106748379', '收到'), false);
});

test('同一内容记两次才能挡两次', () => {
  const e = new EchoSuppressor();
  e.remember('1106748379', 'a');
  assert.equal(e.consume('1106748379', 'a'), true);
  assert.equal(e.consume('1106748379', 'a'), false, '只记了一次');
  e.remember('1106748379', 'a');
  assert.equal(e.consume('1106748379', 'a'), true);
});

test('超过 limit 时只保留最新的', () => {
  const e = new EchoSuppressor({ limit: 3 });
  for (let i = 0; i < 6; i += 1) {
    e.remember('1106748379', `第${i}条`);
  }
  assert.ok(e.stat().count <= 3, `count=${e.stat().count} 应不超过 limit`);
  // 最新的那条还在
  assert.equal(e.consume('1106748379', '第5条'), true);
  // 最旧的已被挤掉
  assert.equal(e.consume('1106748379', '第0条'), false);
});

test('stat 报 windowMs 与当前条数', () => {
  const e = new EchoSuppressor({ windowMs: 5000 });
  const s = e.stat();
  assert.equal(s.windowMs, 5000);
  assert.equal(s.count, 0);
  e.remember('1', 'x');
  assert.equal(e.stat().count, 1);
});

test('默认窗口是 10 秒', () => {
  // 这个数字不是随手定的：官方发出去到 OneBot 看到，实测在 200ms 内，
  // 但群里可能有人同时发同样的内容，窗口太宽会误杀，太窄会漏挡。
  const e = new EchoSuppressor();
  assert.equal(e.stat().windowMs, 10_000);
});

test('过期的记录会被 stat 清掉', async () => {
  const e = new EchoSuppressor({ windowMs: 20 });
  e.remember('1106748379', 'x');
  await sleep(40);
  assert.equal(e.stat().count, 0, 'stat 会先 trim 再报数');
});
