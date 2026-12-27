import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HybridCore } from '../src/core/index.ts';
import type { PluginContext, SetPluginConfigResult } from '../src/plugin/context.ts';
import { dispatchEvent, dispatchMessage, loadPlugin, cleanupPlugin, pluginLoadPending, unloadAll, type LoadedPlugin } from '../src/plugin/loader.ts';
import { writeJsonAtomic } from '../src/core/atomic-json.ts';
import { MappingStore } from '../src/route/mapping.ts';
import type { Config } from '../src/types/index.ts';

function temp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-reliability-'));
}

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { ready, open };
}

const demoSource = `
  export const plugin_config_schema = [
    {key:'banMinutes',type:'number',label:'禁言分钟',min:0,max:60},
    {key:'unbounded',type:'number',label:'数字',description:'0 到 60'},
    {key:'mode',type:'select',label:'单选',options:[{value:1},{value:'2'}]},
    {key:'actions',type:'multi-select',label:'多选',options:[{value:1},{value:'2'}]},
    {key:'active',type:'boolean',label:'开关'},
    {key:'text',type:'string',label:'文本'},
  ];
  export async function plugin_init(ctx) {
    if (ctx.config.fail) throw new Error('init fixture');
    await globalThis.reliabilityInit?.(ctx);
  }
  export async function plugin_onmessage(ctx) {
    if (ctx.config.self) globalThis.reliabilityResult = await ctx.setPluginConfig('demo', {banMinutes: 7});
  }
`;

function pluginFiles(root: string, id: string, source = demoSource, manifest = '{}') {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), source);
  fs.writeFileSync(path.join(dir, 'plugin.json'), manifest);
  return dir;
}

const hooks = globalThis as typeof globalThis & {
  reliabilityInit?: (ctx: PluginContext) => Promise<void>;
  reliabilityResult?: SetPluginConfigResult;
};

async function coreFixture(t: TestContext, { hotReload = true, disabled = false, self = false } = {}) {
  const root = temp();
  const pluginRoot = path.join(root, 'plugins');
  pluginFiles(pluginRoot, 'demo', demoSource, JSON.stringify({ defaults: { banMinutes: 3, self } }));
  const cfg = {
    onebot: { url: 'ws://offline.invalid' }, official: { appId: 'test', clientSecret: 'test' },
    mapping: { file: path.join(root, 'mapping.json'), pairWindowMs: 5000, queueSize: 10 },
    plugin: { dir: pluginRoot, hotReload, hotReloadDebounceMs: 60_000, disabled: disabled ? ['demo'] : [], config: { demo: { banMinutes: 4 } } },
  } as unknown as Config;
  const core = new HybridCore(cfg);
  const settings = path.join(root, 'settings');
  const file = path.join(settings, 'demo.json');
  const configPath = path.join(root, 'config.json');
  const internals = core as any;
  Object.assign(internals, { configPath, pluginSettingsDir: settings });
  t.after(async () => {
    delete hooks.reliabilityInit;
    delete hooks.reliabilityResult;
    try { await core.stop(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  fs.mkdirSync(settings);
  fs.writeFileSync(file, '{"banMinutes":5}');
  await core.loadPlugins();
  const plugins: LoadedPlugin[] = internals.plugins;
  return { root, core, configPath, settings, file, plugins, internals };
}

test('配置按 schema 校验，数字及字符串选项和 null 可保存', async t => {
  const { file, plugins } = await coreFixture(t, { hotReload: false });
  const ctx = plugins[0]!.ctx;
  for (const patch of [
    { banMinutes: -5 }, { banMinutes: 61 }, { banMinutes: '5' }, { banMinutes: Infinity },
    { mode: '1' }, { actions: [1, 'unknown'] }, { actions: '2' }, { active: 1 }, { text: false },
  ]) {
    const result = await ctx.setPluginConfig('demo', patch);
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /配置未保存/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"banMinutes":5}');
  }
  assert.deepEqual(await ctx.setPluginConfig('demo', {
    banMinutes: null, unbounded: -5, mode: 1, actions: [1, '2'], extra: { ok: true },
  }), { ok: true, reloaded: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    unbounded: -5, mode: 1, actions: [1, '2'], extra: { ok: true },
  });
  assert.equal((await ctx.setPluginConfig('demo', { mode: '2', actions: [] })).ok, true);
});

test('配置试载失败保留原文件和内存，同插件并发修改串行提交', { timeout: 5000 }, async t => {
  const { file, plugins, internals } = await coreFixture(t);
  const ctx = plugins[0]!.ctx;
  const result = await ctx.setPluginConfig('demo', { banMinutes: null, fail: true });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /配置未保存/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"banMinutes":5}');
  assert.deepEqual(internals.pluginOverrides.demo, { banMinutes: 5 });
  assert.deepEqual(internals.pluginUserConfig.demo, { banMinutes: 5 });
  assert.equal(plugins[0]!.ctx.config.banMinutes, 5);

  const entered = gate(), release = gate();
  hooks.reliabilityInit = async next => {
    if (next.config.banMinutes === 6 && !next.config.active) {
      entered.open();
      await release.ready;
    }
  };
  const first = ctx.setPluginConfig('demo', { banMinutes: 6 });
  try {
    await Promise.race([entered.ready, first.then(() => assert.fail('试载未进入初始化'))]);
    const second = ctx.setPluginConfig('demo', { active: true });
    assert.equal(fs.readFileSync(file, 'utf8'), '{"banMinutes":5}');
    release.open();
    assert.deepEqual(await Promise.all([first, second]), [
      { ok: true, reloaded: true }, { ok: true, reloaded: true },
    ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { banMinutes: 6, active: true });
    assert.equal(plugins[0]!.ctx.config.active, true);
  } finally {
    release.open();
  }
});

test('消息钩子和初始化钩子修改自身配置立即返回，不互等', { timeout: 5000 }, async t => {
  const { plugins, file } = await coreFixture(t, { self: true });
  await dispatchMessage(plugins, {});
  assert.equal(hooks.reliabilityResult?.ok, false);
  assert.match(hooks.reliabilityResult?.error ?? '', /钩子不能等待/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"banMinutes":5}');

  hooks.reliabilityInit = async ctx => {
    hooks.reliabilityResult = await ctx.setPluginConfig('demo', { active: true });
  };
  const result = await plugins[0]!.ctx.setPluginConfig('demo', { banMinutes: 6 });
  assert.deepEqual(result, { ok: true, reloaded: true });
  assert.equal(hooks.reliabilityResult?.ok, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { banMinutes: 6 });
});

test('配置和启停原子替换失败时保留旧文件且清理临时文件', async t => {
  const { root, core, configPath, settings, file, plugins } = await coreFixture(t);
  fs.writeFileSync(configPath, '{"extra":1}');
  const rename = fs.renameSync;
  const attempted: string[] = [];
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file || to === configPath) {
      assert.equal(path.dirname(String(from)), path.dirname(String(to)));
      attempted.push(String(to));
      throw new Error('rename fixture');
    }
    return rename(from, to);
  });
  assert.match((await core.setPluginEnabled('demo', false)).error ?? '', /rename fixture/);
  const result = await plugins[0]!.ctx.setPluginConfig('demo', { banMinutes: 6 });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /rename fixture/);
  assert.equal(plugins[0]!.enabled, true);
  assert.equal(plugins[0]!.ctx.config.banMinutes, 5);
  assert.equal(fs.readFileSync(configPath, 'utf8'), '{"extra":1}');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"banMinutes":5}');
  assert.deepEqual(attempted, [configPath, file]);
  assert.deepEqual(fs.readdirSync(settings), ['demo.json']);
  assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
});

for (const enabled of [false, true]) {
  test(`重载初始化期间${enabled ? '启用' : '停用'}插件，新实例沿用最新状态`, { timeout: 5000 }, async t => {
    const { core, plugins, internals } = await coreFixture(t, { disabled: enabled });
    const entered = gate(), release = gate();
    hooks.reliabilityInit = async () => { entered.open(); await release.ready; };
    const old = plugins[0]!;
    const reload = internals.hotReload.reloadOne('demo');
    try {
      await entered.ready;
      assert.equal((await core.setPluginEnabled('demo', enabled)).ok, true);
    } finally {
      release.open();
    }
    assert.equal((await reload).status, 'applied');
    assert.notEqual(plugins[0], old);
    assert.equal(plugins[0]!.enabled, enabled);
  });
}

test('cleanup 明确失败释放目录锁并可重试，停机只报告仍失败的插件', async t => {
  const root = temp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  pluginFiles(root, 'demo', `export function plugin_init(){}
    export function plugin_cleanup(ctx){ctx.clean()}`);
  let tries = 0;
  const p = await loadPlugin(root, 'demo', () => ({
    clean: () => { if (++tries === 1) throw new Error('cleanup fixture'); },
  } as unknown as PluginContext));
  assert.ok(p);
  assert.equal(await cleanupPlugin(p), false);
  assert.equal(pluginLoadPending(root, 'demo'), false);
  assert.equal(await cleanupPlugin(p), true);
  assert.equal(tries, 2);

  const attempts = { heals: 0, fails: 0 };
  const make = (id: keyof typeof attempts): LoadedPlugin => ({
    id, enabled: true, manifest: {}, ctx: {} as PluginContext,
    hooks: { plugin_cleanup() {
      if (++attempts[id] === 1 || id === 'fails') throw new Error(id);
    } },
  });
  assert.deepEqual(await unloadAll([make('heals'), make('fails')]), ['fails']);
  assert.deepEqual(attempts, { heals: 2, fails: 2 });
});

function mappingFixture(t: TestContext) {
  const root = temp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'mapping.json');
  const store = new MappingStore({ file, windowMs: 5000, queueSize: 10 });
  const confirm = { group_id: 'new', group_openid: 'OPEN' };
  const feedChallenge = (mapping: MappingStore) => {
    const { nonce } = mapping.issueChallenge(confirm.group_id);
    mapping.feed({ origin: 'official', groupOpenid: confirm.group_openid, kind: 'group',
      id: 'probe', text: nonce, receivedAt: Date.now(), raw: {}, senderKey: 'user', senderIsQq: false });
  };
  return { root, file, store, confirm, feedChallenge };
}

test('显式映射写盘失败恢复旧映射及候选，嵌套批次整体回滚', t => {
  const { root, file, store, confirm, feedChallenge } = mappingFixture(t);
  assert.equal(store.confirmMapping({ ...confirm, group_id: 'old' }).ok, true);
  assert.equal(store.upsertUser({ user_id: 'old', user_openid: 'USER', source: 'pair' }), true);
  const before = fs.readFileSync(file, 'utf8');
  feedChallenge(store);
  const candidates = store.pendingChallenges();
  const rename = fs.renameSync;
  let writes = 0;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === file) { writes++; throw new Error('rename fixture'); }
    return rename(from, to);
  });
  const assertFailure = (result: unknown) => assert.deepEqual(result, { ok: false, reason: '保存映射失败：rename fixture' });
  const user = { user_id: 'new', user_openid: 'USER', source: 'manual' } as const;
  assertFailure(store.confirmMapping(confirm, { force: true }));
  // 这几个返回布尔值：给对象的话，调用方写 if (store.upsert(...)) 会把失败当成功。
  assert.equal(store.upsertUser(user), false);
  assert.equal(store.setCapability('old', 'L2'), false);
  const run = (store as any).batch.bind(store);
  assertFailure(run(() => {
    assert.equal(store.confirmMapping(confirm, { force: true }).ok, true);
    run(() => assert.equal(store.upsertUser(user), true));
  }));
  assert.equal(writes, 4);
  assert.deepEqual(store.pendingChallenges(), candidates);
  assert.equal(store.byOpenid('OPEN')?.group_id, 'old');
  assert.equal(store.byGroupId('old')?.capability, 'L1');
  assert.equal(store.byGroupId('new'), undefined);
  assert.equal(store.userByOpenid('USER')?.user_id, 'old');
  assert.equal(store.userByQq('new'), undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(root), ['mapping.json']);

  stub.mock.restore();
  assert.equal(store.confirmMapping(confirm, { force: true }).ok, true);
  assert.deepEqual(store.pendingChallenges(), []);
});

test('原子写沿用原文件的权限，替换前就收紧临时文件', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, '{}');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const steps: unknown[] = [];
  const { statSync, renameSync } = fs;
  t.mock.method(fs, 'statSync', (p: fs.PathLike) => p === file ? { mode: 0o100600 } : statSync(p));
  t.mock.method(fs, 'chmodSync', (_: fs.PathLike, mode: number) => { steps.push(mode); });
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => { steps.push('rename'); renameSync(from, to); });
  writeJsonAtomic(file, { a: 1 });
  assert.deepEqual(steps, [0o600, 'rename']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });
});

test('只读映射拒绝显式写入，feed 仍能登记候选', t => {
  const { file, confirm, feedChallenge } = mappingFixture(t);
  fs.writeFileSync(file, '{bad json');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (from === file) throw new Error('backup fixture');
    return rename(from, to);
  });
  const store = new MappingStore({ file, windowMs: 5000, queueSize: 10 });
  assert.equal(store.isReadOnly, true);
  assert.doesNotThrow(() => feedChallenge(store));
  const rejected = { ok: false, reason: '映射存储处于只读模式' };
  assert.deepEqual(store.confirmMapping(confirm), rejected);
  assert.equal(store.upsertUser({ user_id: 'new', user_openid: 'U', source: 'manual' }), false);
  assert.equal(store.pendingChallenges().length, 1);
  assert.equal(store.all().length, 0);
  assert.equal(store.userByQq('new'), undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad json');
});

for (const event of [false, true]) {
  test(`${event ? '事件' : '消息'}按优先级稳定分发，本次使用数组快照`, { timeout: 5000 }, async () => {
    const entered = gate(), release = gate();
    const seen: string[] = [];
    function host(id: string, priority: number, wait = false): LoadedPlugin {
      const run = async () => {
        seen.push(id);
        if (wait) { entered.open(); await release.ready; }
      };
      return { id, manifest: { priority }, enabled: true, ctx: {} as PluginContext,
        hooks: { plugin_onmessage: run, plugin_onnotice: run } };
    }
    const plugins = [host('tie-a', 0), host('high', 10, true), host('tie-b', 0), host('low', -1)];
    const pending = event ? dispatchEvent(plugins, { type: 'notice', data: {} }) : dispatchMessage(plugins, {});
    try {
      await entered.ready;
      assert.deepEqual(plugins.map(p => p.id), ['tie-a', 'high', 'tie-b', 'low']);
      plugins.splice(0, 2, host('new', 20));
      assert.deepEqual(seen, ['high']);
    } finally {
      release.open();
    }
    await pending;
    assert.deepEqual(seen, ['high', 'tie-a', 'tie-b', 'low']);
  });
}

test('清单非有限优先级按零处理，热重载更新下一次分发顺序', async t => {
  const { internals, plugins } = await coreFixture(t);
  const root: string = internals.cfg.plugin.dir;
  const ctx = plugins[0]!.ctx;
  pluginFiles(root, 'other', 'export function plugin_onmessage(){return true}', '{"priority":1e999}');
  const other = await loadPlugin(root, 'other', () => ctx);
  assert.ok(other);
  plugins.push(other);
  assert.equal(other.manifest.priority, 0);
  plugins[0]!.hooks = { plugin_onmessage: () => true };
  other.hooks = { plugin_onmessage: () => assert.fail('同优先级应先处理 demo') };
  assert.equal(await dispatchMessage(plugins, {}), true);

  fs.writeFileSync(path.join(root, 'other', 'plugin.json'), '{"priority":5}');
  assert.equal((await internals.hotReload.reloadOne('other')).status, 'applied');
  const order: string[] = [];
  plugins[0]!.hooks = { plugin_onmessage: () => { order.push('demo'); return false; } };
  plugins[1]!.hooks = { plugin_onmessage: () => { order.push('other'); return false; } };
  await dispatchMessage(plugins, {});
  assert.deepEqual(order, ['other', 'demo']);
  assert.deepEqual(plugins.map(p => p.id), ['demo', 'other']);
});
