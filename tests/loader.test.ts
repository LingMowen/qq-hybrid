/**
 * 插件加载与分发的测试。
 *
 * 这一层最重要的性质是**错误隔离**：一个插件坏掉不能带走其他插件。
 * 所以每个 load 失败分支、每个 dispatch 抛错分支都要单独验一遍，
 * 而不是只验「正常路径能跑」。
 *
 * 用真实临时目录 + 真实 .mjs 文件，因为 loadPlugin 走的是真的 import()，
 * 造假的模块系统测不出「入口语法错」「没导出钩子」这些真实现象。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverPluginDirs,
  loadPlugin,
  dispatchMessage,
  dispatchEvent,
  unloadAll,
  type LoadedPlugin,
} from '../src/plugin/loader.ts';

const root = mkdtempSync(join(tmpdir(), 'qqh-loader-'));

test.after(() => rmSync(root, { recursive: true, force: true }));

/** 造一个插件目录：name 是目录名，files 是目录内文件。 */
function makePlugin(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), content, 'utf8');
  }
  return dir;
}

/** 假的 ctx：只记录名字与收到的配置，够测试断言用。 */
function fakeCtx(name: string, config: Record<string, unknown>) {
  return { __name: name, __config: config } as never;
}

// ── discoverPluginDirs ────────────────────────────────────────────────

test('discoverPluginDirs：目录不存在返回空数组', () => {
  assert.deepEqual(discoverPluginDirs(join(root, 'no-such-dir')), []);
});

test('discoverPluginDirs：只返回目录，不返回文件', () => {
  const base = join(root, 'scan');
  mkdirSync(base, { recursive: true });
  mkdirSync(join(base, 'a-plugin'));
  writeFileSync(join(base, 'loose-file.txt'), 'x', 'utf8');
  const found = discoverPluginDirs(base);
  assert.deepEqual(found, ['a-plugin'], '普通文件不该被当成插件目录');
});

test('discoverPluginDirs：过滤点开头和下划线开头', () => {
  const base = join(root, 'scan-hidden');
  mkdirSync(base, { recursive: true });
  mkdirSync(join(base, 'visible'));
  mkdirSync(join(base, '.git'));
  mkdirSync(join(base, '_archive'));
  const found = discoverPluginDirs(base);
  // `.` 是编辑器和版本控制的目录，`_` 是「先禁用但不删」的约定
  assert.deepEqual(found, ['visible']);
});

// ── loadPlugin：失败分支 ──────────────────────────────────────────────

test('loadPlugin：plugin.json 是坏 JSON 时跳过', async () => {
  makePlugin('bad-manifest', {
    'plugin.json': '{ not json',
    'index.mjs': 'export function plugin_onmessage() {}',
  });
  const p = await loadPlugin(root, 'bad-manifest', fakeCtx);
  assert.equal(p, undefined, '清单解析失败必须跳过，不能带着半份配置往下走');
});

test('loadPlugin：没有入口文件时跳过', async () => {
  makePlugin('no-entry', { 'plugin.json': '{"name":"x"}' });
  const p = await loadPlugin(root, 'no-entry', fakeCtx);
  assert.equal(p, undefined);
});

test('loadPlugin：入口有语法错误时跳过', async () => {
  makePlugin('syntax-error', {
    'plugin.json': '{"entry":"index.mjs"}',
    'index.mjs': 'this is not valid javascript {{{',
  });
  const p = await loadPlugin(root, 'syntax-error', fakeCtx);
  assert.equal(p, undefined);
});

test('loadPlugin：一个钩子都没导出时跳过', async () => {
  makePlugin('no-hooks', {
    'plugin.json': '{"entry":"index.mjs"}',
    'index.mjs': 'export const somethingElse = 1;',
  });
  const p = await loadPlugin(root, 'no-hooks', fakeCtx);
  assert.equal(p, undefined);
});

test('loadPlugin：只导出 plugin_onrequest 也算可用', async () => {
  // 自动审核插件就是这个形态，漏了它会被当成空插件丢掉
  makePlugin('only-request', {
    'plugin.json': '{"entry":"index.mjs"}',
    'index.mjs': 'export function plugin_onrequest() { return false; }',
  });
  const p = await loadPlugin(root, 'only-request', fakeCtx);
  assert.ok(p, '只做审核的插件必须能加载');
  assert.equal(p.id, 'only-request');
});

test('loadPlugin：plugin_init 抛错时跳过', async () => {
  makePlugin('init-throws', {
    'plugin.json': '{"entry":"index.mjs"}',
    'index.mjs': 'export function plugin_init() { throw new Error("boom"); }',
  });
  const p = await loadPlugin(root, 'init-throws', fakeCtx);
  assert.equal(p, undefined, '初始化失败不能当成加载成功');
});

test('六个钩子各自的「单独导出」都算可用', async () => {
  const hooks = [
    'plugin_init',
    'plugin_onmessage',
    'plugin_onevent',
    'plugin_onrequest',
    'plugin_onnotice',
    'plugin_oninteraction',
  ];
  for (const hook of hooks) {
    const name = `only-${hook}`;
    makePlugin(name, {
      'plugin.json': '{"entry":"index.mjs"}',
      'index.mjs': `export function ${hook}() { return false; }`,
    });
    const p = await loadPlugin(root, name, fakeCtx);
    assert.ok(p, `只导出 ${hook} 应该算可用`);
  }
});

// ── loadPlugin：正常路径与配置合并 ────────────────────────────────────

test('loadPlugin：正常加载返回完整结构', async () => {
  makePlugin('good', {
    'plugin.json': JSON.stringify({ name: 'good', displayName: '好插件', version: '1.0.0' }),
    'index.mjs': 'export function plugin_onmessage() { return false; }',
  });
  const p = await loadPlugin(root, 'good', fakeCtx);
  assert.ok(p);
  assert.equal(p.id, 'good');
  assert.equal(p.manifest.displayName, '好插件');
  assert.equal(p.enabled, true);
  assert.equal(typeof p.hooks.plugin_onmessage, 'function');
  assert.ok(p.ctx);
});

test('loadPlugin：入口优先级 entry > main > index.mjs', async () => {
  // entry 赢
  makePlugin('pref-entry', {
    'plugin.json': '{"entry":"a.mjs","main":"b.mjs"}',
    'a.mjs': 'export function plugin_onmessage() { return false; }',
    'b.mjs': 'export function plugin_onmessage() { return true; }',
  });
  const a = await loadPlugin(root, 'pref-entry', fakeCtx);
  assert.ok(a, 'entry 指定的 a.mjs 应该被找到');

  // 没有 entry 时 main 赢
  makePlugin('pref-main', {
    'plugin.json': '{"main":"b.mjs"}',
    'b.mjs': 'export function plugin_onmessage() { return false; }',
  });
  const b = await loadPlugin(root, 'pref-main', fakeCtx);
  assert.ok(b, 'main 指定的 b.mjs 应该被找到');

  // 两者都没有时默认 index.mjs
  makePlugin('pref-default', {
    'plugin.json': '{}',
    'index.mjs': 'export function plugin_onmessage() { return false; }',
  });
  const c = await loadPlugin(root, 'pref-default', fakeCtx);
  assert.ok(c, '默认入口 index.mjs 应该被找到');
});

test('loadPlugin：用户配置覆盖插件默认值', async () => {
  makePlugin('cfg', {
    'plugin.json': JSON.stringify({
      entry: 'index.mjs',
      defaults: { threshold: 10, name: 'default', keep: 'yes' },
    }),
    'index.mjs': 'export function plugin_onmessage() { return false; }',
  });
  let captured: Record<string, unknown> = {};
  const p = await loadPlugin(root, 'cfg', (n, c) => {
    captured = c;
    return fakeCtx(n, c);
  }, { threshold: 99, name: 'user' });
  assert.ok(p);
  assert.equal(captured.threshold, 99, '用户配置必须赢');
  assert.equal(captured.name, 'user');
  assert.equal(captured.keep, 'yes', '用户没写的键要保留插件默认值');
});

test('loadPlugin：ctx 名字取 displayName > name > 目录名', async () => {
  let seen = '';
  makePlugin('named', {
    'plugin.json': JSON.stringify({ entry: 'index.mjs', displayName: '显示名', name: '插件名' }),
    'index.mjs': 'export function plugin_onmessage() { return false; }',
  });
  await loadPlugin(root, 'named', (n) => {
    seen = n;
    return fakeCtx(n, {});
  });
  assert.equal(seen, '显示名');

  makePlugin('named2', {
    'plugin.json': JSON.stringify({ entry: 'index.mjs', name: '插件名' }),
    'index.mjs': 'export function plugin_onmessage() { return false; }',
  });
  await loadPlugin(root, 'named2', (n) => {
    seen = n;
    return fakeCtx(n, {});
  });
  assert.equal(seen, '插件名');

  makePlugin('named3', {
    'plugin.json': JSON.stringify({ entry: 'index.mjs' }),
    'index.mjs': 'export function plugin_onmessage() { return false; }',
  });
  await loadPlugin(root, 'named3', (n) => {
    seen = n;
    return fakeCtx(n, {});
  });
  assert.equal(seen, 'named3', '都没有时退回目录名，不能是空串');
});

// ── dispatchMessage ───────────────────────────────────────────────────

function fakePlugin(id: string, hooks: Record<string, unknown>, enabled = true): LoadedPlugin {
  return { id, manifest: {}, hooks: hooks as never, ctx: {} as never, enabled };
}

test('dispatchMessage：返回 true 就短路，后面的插件不执行', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('a', { plugin_onmessage: () => { calls.push('a'); return true; } }),
    fakePlugin('b', { plugin_onmessage: () => { calls.push('b'); return false; } }),
  ];
  assert.equal(await dispatchMessage(plugins, {}), true);
  assert.deepEqual(calls, ['a'], '有人处理了就该停，否则同一条消息会被回两次');
});

test('dispatchMessage：没人处理返回 false', async () => {
  const plugins = [
    fakePlugin('a', { plugin_onmessage: () => false }),
    fakePlugin('b', { plugin_onmessage: () => undefined }),
  ];
  assert.equal(await dispatchMessage(plugins, {}), false);
});

test('dispatchMessage：未启用的插件被跳过', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('off', { plugin_onmessage: () => { calls.push('off'); return true; } }, false),
    fakePlugin('on', { plugin_onmessage: () => { calls.push('on'); return false; } }),
  ];
  assert.equal(await dispatchMessage(plugins, {}), false);
  assert.deepEqual(calls, ['on']);
});

test('dispatchMessage：某个插件抛错不影响后面的', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('bad', { plugin_onmessage: () => { throw new Error('boom'); } }),
    fakePlugin('good', { plugin_onmessage: () => { calls.push('good'); return true; } }),
  ];
  // 一条插件故障不能带走整条分发链
  assert.equal(await dispatchMessage(plugins, {}), true);
  assert.deepEqual(calls, ['good']);
});

// ── dispatchEvent ─────────────────────────────────────────────────────

test('dispatchEvent：request 走专用钩子', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('p', {
      plugin_onrequest: () => { calls.push('request'); return false; },
      plugin_onevent: () => { calls.push('onevent'); return false; },
    }),
  ];
  await dispatchEvent(plugins, { type: 'request', data: { kind: 'group-apply' } });
  assert.deepEqual(calls, ['request'], '有专用钩子就不该再落到 plugin_onevent');
});

test('dispatchEvent：notice 与 interaction 各有专用钩子', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('p', {
      plugin_onnotice: () => { calls.push('notice'); return false; },
      plugin_oninteraction: () => { calls.push('interaction'); return false; },
    }),
  ];
  await dispatchEvent(plugins, { type: 'notice', data: {} });
  await dispatchEvent(plugins, { type: 'interaction', data: {} });
  assert.deepEqual(calls, ['notice', 'interaction']);
});

test('dispatchEvent：没有专用钩子时落到 plugin_onevent', async () => {
  const calls: string[] = [];
  const plugins = [fakePlugin('p', { plugin_onevent: () => { calls.push('onevent'); } })];
  await dispatchEvent(plugins, { type: 'request', data: {} });
  await dispatchEvent(plugins, { type: 'weird-type', data: {} });
  assert.deepEqual(calls, ['onevent', 'onevent'], '不认识的类型也要给老插件一次机会');
});

test('dispatchEvent：request 返回 true 就短路', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('a', { plugin_onrequest: () => { calls.push('a'); return true; } }),
    fakePlugin('b', { plugin_onrequest: () => { calls.push('b'); return true; } }),
  ];
  await dispatchEvent(plugins, { type: 'request', data: {} });
  // 同一条申请被两个插件各批一次，第二次的 flag 已失效，只会白吃一条失败
  assert.deepEqual(calls, ['a']);
});

test('dispatchEvent：某插件抛错不影响后面的', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('bad', { plugin_onnotice: () => { throw new Error('boom'); } }),
    fakePlugin('good', { plugin_onnotice: () => { calls.push('good'); return false; } }),
  ];
  await dispatchEvent(plugins, { type: 'notice', data: {} });
  assert.deepEqual(calls, ['good']);
});

// ── unloadAll ─────────────────────────────────────────────────────────

test('unloadAll：每个插件都收到 plugin_cleanup', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('a', { plugin_cleanup: () => { calls.push('a'); } }),
    fakePlugin('b', { plugin_cleanup: () => { calls.push('b'); } }),
  ];
  await unloadAll(plugins);
  assert.deepEqual(calls.sort(), ['a', 'b']);
});

test('unloadAll：清理抛错不阻止其他插件清理', async () => {
  const calls: string[] = [];
  const plugins = [
    fakePlugin('bad', { plugin_cleanup: () => { throw new Error('boom'); } }),
    fakePlugin('good', { plugin_cleanup: () => { calls.push('good'); } }),
  ];
  await unloadAll(plugins);
  assert.deepEqual(calls, ['good'], '一个插件清理失败不能让别的插件漏清');
});

test('unloadAll：没有 plugin_cleanup 的插件不报错', async () => {
  await unloadAll([fakePlugin('a', {})]);
  // 走到这里没抛就是通过
});
