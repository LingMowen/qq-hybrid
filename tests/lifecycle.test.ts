import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LoadedPlugin } from '../src/plugin/loader.ts';
import type { PluginContext } from '../src/plugin/context.ts';
process.env.PLUGIN_HOOK_TIMEOUT_MS = '30';
const { dispatchMessage, loadPlugin, unloadAll } = await import('../src/plugin/loader.ts');
const { PluginHotReloader } = await import('../src/plugin/hot-reload.ts');
const { PluginScheduler } = await import('../src/plugin/scheduler.ts');
const { HybridCore } = await import('../src/core/index.ts');
const sleep = (ms = 0) => new Promise<void>(r => setTimeout(r, ms));
function gate() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function plugin(id: string, hooks: Record<string, unknown>): LoadedPlugin { return { id, enabled: true, ctx: {} as PluginContext, manifest: {}, hooks }; }
function fixture(t: { after(fn: () => void): void }, source = 'export function plugin_onmessage(){return false;}') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-life-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'demo')); fs.writeFileSync(path.join(root, 'demo/index.mjs'), source);
  return root;
}
function reloader(root: string, plugins: LoadedPlugin[]) { return new PluginHotReloader({root, plugins, makeCtx: () => ({} as PluginContext), userConfig: {}}); }

test('停用插件仍加载并初始化，跳过分发且卸载只清理一次', async t => {
  const events: string[] = [];
  const root = fixture(t, `export function plugin_init(ctx){ctx.events.push('init')}
    export function plugin_onmessage(ctx){ctx.events.push('message');return true}
    export function plugin_cleanup(ctx){ctx.events.push('cleanup')}`);
  const p = await loadPlugin(root, 'demo', () => ({ events } as unknown as PluginContext), {}, ['demo']);
  assert.ok(p);
  assert.equal(p.enabled, false);
  assert.equal(await dispatchMessage([p], {}), false);
  await unloadAll([p]);
  assert.deepEqual(events, ['init', 'cleanup']);
});

test('重载先排空在途消息且清理期间拒绝新分发', async t => {
  const root = fixture(t); const running = gate(); let calls = 0, cleanups = 0;
  const old = plugin('demo', {plugin_onmessage: async () => { calls++; await running.promise; }, plugin_cleanup: () => { cleanups++; }});
  const plugins = [old]; const r = reloader(root, plugins); t.after(() => r.stop());
  const message = dispatchMessage(plugins, {}); await sleep();
  const reload = r.reloadOne('demo'); await sleep(); await dispatchMessage(plugins, {});
  assert.equal(calls, 1); assert.equal(cleanups, 0);
  running.resolve(); await message; await reload; assert.equal(cleanups, 1);
});

test('同键显式重载等待实际完成并返回applied', async t => {
  const root = fixture(t); const hold = gate(); const entered = gate();
  const r = reloader(root, [plugin('demo', {plugin_cleanup: async () => { entered.resolve(); await hold.promise; }})]); t.after(() => r.stop());
  const first = r.reloadOne('demo'); await entered.promise;
  let done = false; const second = r.reloadOne('demo').then(result => { done = true; return result; });
  await sleep(); assert.equal(done, false); hold.resolve();
  assert.equal((await first as any).status, 'applied'); assert.equal((await second as any).status, 'applied');
});

test('重载期间stop阻止后续init和数组插回', async t => {
  const root = fixture(t, 'export function plugin_init(){globalThis.__lifeInit=(globalThis.__lifeInit??0)+1;}');
  const hold = gate(), entered = gate(); const plugins = [plugin('demo', {plugin_cleanup: async () => { entered.resolve(); await hold.promise; }})];
  const r = reloader(root, plugins); const pending = r.reloadOne('demo'); await entered.promise; r.stop(); plugins.length = 0; hold.resolve();
  await pending; assert.equal((globalThis as any).__lifeInit, undefined); assert.equal(plugins.length, 0);
});

test('坏新版本返回restored而非applied', async t => {
  const root = fixture(t, 'throw new Error("broken fixture");'); let init = 0;
  const old = plugin('demo', {plugin_init: () => { init++; }}); const plugins = [old]; const r = reloader(root, plugins); t.after(() => r.stop());
  const result = await r.reloadOne('demo'); assert.equal((result as any)?.status, 'restored'); assert.equal(init, 1);
});

test('cleanup超时有界返回且不能重复清理或加载新实例', async t => {
  const root = fixture(t); const hold = gate(); let cleanups = 0;
  const old = plugin('demo', {plugin_cleanup: async () => { cleanups++; await hold.promise; }}); const plugins = [old]; const r = reloader(root, plugins); t.after(() => r.stop());
  const result = await Promise.race([r.reloadOne('demo'), sleep(150).then(() => 'hung')]);
  assert.notEqual(result, 'hung'); await r.reloadOne('demo'); assert.equal(cleanups, 1); assert.equal(plugins[0], old);
  hold.resolve(); await sleep();
});

test('初始化超时返回且目录锁保留到迟到初始化清理完', async t => {
  const root = fixture(t, 'export async function plugin_init(ctx){ctx.enter();await ctx.wait();} export function plugin_cleanup(ctx){ctx.clean();}');
  const hold = gate(); let inits = 0, cleanups = 0; const ctx = () => ({enter: () => inits++, wait: () => hold.promise, clean: () => cleanups++} as unknown as PluginContext);
  const p = await Promise.race([loadPlugin(root, 'demo', ctx), sleep(150).then(() => 'hung')]); assert.equal(p, undefined);
  await loadPlugin(root, 'demo', ctx); assert.equal(inits, 1); hold.resolve(); await sleep(10); assert.equal(cleanups, 1);
});

test('调度器drain等待在途任务且超时后仍不重入', async () => {
  const hold = gate(); let runs = 0; const h = plugin('demo', {plugin_schedules: () => [{name: 'job', cron: '* * * * *', run: async () => { runs++; await hold.promise; }}]});
  const s = new PluginScheduler({getHosts: () => [h], log: {info(){},warn(){},error(){}}});
  await s.tick(new Date(2026, 11, 12, 9, 0)); s.stop(); let done = false;
  const drain = (s as any).drain(100).then(() => { done = true; }); await sleep(); assert.equal(done, false);
  await sleep(40); await s.tick(new Date(2026, 11, 12, 9, 1)); assert.equal(runs, 1); hold.resolve(); await drain;
});

function coreFixture() {
  const core = Object.create(HybridCore.prototype) as any;
  Object.assign(core, {started:false, plugins:[], mapping:{all:()=>[]}, onebot:{connect(){},close(){}},official:{async connect(){},close(){}},loadPlugins:async()=>{}});
  return core;
}
test('start失败回滚并可重试，并发start只启动一次', async () => {
  const c = coreFixture(); let loads = 0; c.loadPlugins = async () => { if (++loads === 1) throw new Error('fixture'); };
  await assert.rejects(c.start(), /fixture/); assert.equal(c.started, false); await c.start(); assert.equal(loads, 2);
  const d = coreFixture(), hold = gate(); let connections = 0; d.loadPlugins = () => hold.promise; d.onebot.connect = () => connections++;
  let done = false; const first = d.start(); const second = d.start().then(() => { done = true; }); await sleep(); assert.equal(done, false);
  hold.resolve(); await Promise.all([first, second]); assert.equal(connections, 1);
});
test('并发stop阻断尚未完成的start且cleanup早于close', async () => {
  const c = coreFixture(), hold = gate(); const order: string[] = [];
  c.loadPlugins = () => hold.promise; c.onebot.connect = () => order.push('connect'); c.onebot.close = () => order.push('close');
  c.plugins = [plugin('demo', {plugin_cleanup: () => order.push('cleanup')})];
  const start = c.start(); const stop = c.stop(); hold.resolve(); await Promise.allSettled([start, stop]);
  assert.equal(order.includes('connect'), false); assert.ok(order.indexOf('cleanup') < order.indexOf('close'));
});
test('同实例scheduler停止后startScheduler可以再次启动', () => {
  const c = coreFixture(); let starts = 0; c.scheduler = {start:()=>starts++,describe:()=>[]}; c.startScheduler(); assert.equal(starts, 1);
});
test('unloadAll等待超时消息的真实结束才cleanup，排空超时则隔离', async () => {
  const hold = gate(); let cleanup = 0; const old = plugin('demo', {plugin_onmessage: () => hold.promise, plugin_cleanup: () => cleanup++});
  const keep = setTimeout(()=>{}, 200); const msg = dispatchMessage([old], {}); await sleep(); await unloadAll([old]); assert.equal(cleanup, 0);
  hold.resolve(); await msg; await sleep(); clearTimeout(keep);
});

test('设置动作经过受控钩子、停用隔离和实际声明need校验', async () => {
  const { readPluginSettings, runPluginCommand, pausePlugin } = await import('../src/plugin/loader.ts') as any;
  let calls = 0; const p = plugin('demo', {plugin_settings: () => ({groups:[{name:'管理',items:[{label:'删除',say:'删除',need:'owner'}]}]}),plugin_onmessage:()=>{calls++;return true;}});
  p.ctx = {allowAtLeast: (msg: any, need: string) => need === 'member' || msg.role === need} as PluginContext;
  assert.equal(await runPluginCommand(p, {kind:'group',text:'删除',role:'member'}), false); assert.equal(calls,0);
  assert.equal(await runPluginCommand(p, {kind:'group',text:'删除',role:'owner'}), true); assert.equal(calls,1);
  p.enabled=false; assert.equal(await readPluginSettings(p),undefined); assert.equal(await runPluginCommand(p,{text:'未声明'}),false);
  p.enabled=true; pausePlugin(p); assert.equal(await runPluginCommand(p,{text:'未声明'}),false);
});
test('配置删除覆盖恢复绿色配置且新版本未应用返回失败', async t => {
  const root = fixture(t), c = coreFixture(); c.pluginSettingsDir=root;
  c.cfg={plugin:{config:{demo:{green:1}}}}; c.pluginOverrides={demo:{green:2}}; c.pluginUserConfig={demo:{green:2}}; c.plugins=[plugin('demo',{})];
  c.hotReload={reloadOne:async()=>({status:'restored',error:'fixture'})};
  const result=await c.applyPluginConfig('demo',{green:null});
  assert.equal(result.ok,false); assert.equal(result.reloaded,false); assert.equal(c.pluginUserConfig.demo.green,2);
  assert.equal(fs.existsSync(path.join(root,'demo.json')),false);
});

test('恢复旧init超时后目录锁保留至迟到清理结束', async t => {
  const root=fixture(t, 'export async function plugin_init(ctx){await ctx.init();} export async function plugin_cleanup(ctx){await ctx.clean();}');
  const hold=gate(); let inits=0, cleanups=0;
  const ctx=()=>({init:async()=>{if(++inits>1) await hold.promise;},clean:()=>{cleanups++;}} as unknown as PluginContext);
  const old=await loadPlugin(root,'demo',ctx); assert.ok(old);
  fs.writeFileSync(path.join(root,'demo/index.mjs'),'throw new Error("bad new");');
  const plugins=[old]; const r=reloader(root,plugins); t.after(()=>r.stop());
  assert.equal((await r.reloadOne('demo')).status,'failed');
  fs.writeFileSync(path.join(root,'demo/index.mjs'),'export function plugin_onmessage(){}');
  assert.equal(await loadPlugin(root,'demo',ctx),undefined);
  hold.resolve(); await sleep(10); assert.equal(cleanups,2);
});
test('消息门禁等待跨stop-start后不得进入新代插件', async()=>{
  const c=coreFixture(), hold=gate(); let calls=0;
  Object.assign(c,{groupAccess:{allows:()=>hold.promise.then(()=>true)},echo:{consume:()=>false},dedup:{isDuplicate:()=>false},handlers:[],mapping:{all:()=>[],feed:()=>undefined,pendingStat:()=>({count:0})}});
  const pending=c.processMessage({origin:'onebot',kind:'group',groupId:'1',userId:'2',text:'x'});
  await sleep(); await c.stop(); await c.start();
  c.plugins.push(plugin('new',{plugin_onmessage:()=>{calls++;}}));
  hold.resolve(); await pending; await sleep(); assert.equal(calls,0); await c.stop();
});
test('自消息先过滤，不能进入映射或插件',async()=>{
  const c=coreFixture(); let feeds=0;
  c.mapping={feed:()=>{feeds++;},all:()=>[]};
  await c.processMessage({isSelf:true,origin:'onebot',kind:'group',groupId:'1',text:'x'});
  assert.equal(feeds,0);
});

test('stop有界返回后再次start等待旧连接结束再真正重启',async()=>{
  const c=coreFixture(), hold=gate(), entered=gate(); let connects=0;
  c.official.connect=async()=>{if(++connects===1){entered.resolve();await hold.promise;}};
  const first=c.start(); await entered.promise; await c.stop();
  const restart=c.start(); hold.resolve(); await Promise.all([first,restart]);
  assert.equal(connects,2); assert.equal(c.started,true); await c.stop();
});

test('M04 已确认群与成员的双路消息补全身份后只分发一次，两种顺序均成立', async t => {
  const { MappingStore } = await import('../src/route/mapping.ts');
  const { GroupAccess } = await import('../src/route/group-access.ts');
  const { DualPathDedup } = await import('../src/core/dedup.ts');
  const mapping = new MappingStore({ file: path.join(fixture(t), 'links.json'), windowMs: 5000, queueSize: 20 });
  const groupOpenid = 'B'.repeat(32);
  assert.ok(mapping.confirmMapping({ group_id: '101', group_openid: groupOpenid }).ok);
  assert.ok(mapping.upsertUser({ user_id: '202', user_openid: 'U', source: 'manual' }));
  for (const officialFirst of [true, false]) {
    const c = coreFixture();
    const delivered: string[] = [];
    Object.assign(c, { mapping, groupAccess: new GroupAccess(mapping, async () => true),
      echo: { consume: () => false }, dedup: new DualPathDedup(),
      handlers: [(msg: {origin: string}) => delivered.push(msg.origin)] });
    const common = { kind: 'group', text: '同一条消息', receivedAt: Date.now(), raw: {} };
    const official = { ...common, origin: 'official', groupOpenid, userOpenid: 'U' };
    const onebot = { ...common, origin: 'onebot', groupId: '101', userId: '202' };
    for (const msg of officialFirst ? [official, onebot] : [onebot, official]) await c.processMessage(msg);
    assert.deepEqual(delivered, [officialFirst ? 'official' : 'onebot']);
    assert.equal(Reflect.get(official, 'groupId'), '101');
    assert.equal(Reflect.get(official, 'userId'), '202');
    assert.equal(Reflect.get(official, 'senderKey'), '202');
  }
});

test('核心映射接口只转发签发候选和人工确认，不自动发送',()=>{
  const c=coreFixture(); const seen:unknown[]=[]; const candidate=[{group_id:'1',group_openid:'G'}];
  c.mapping={issueChallenge:(...args:unknown[])=>{seen.push(args);return{nonce:'N',expiresAt:2};},pendingChallenges:()=>candidate,confirmMapping:(...args:unknown[])=>{seen.push(args);return{ok:false,reason:'冲突'};}};
  assert.deepEqual(c.issueMappingChallenge('1',100),{nonce:'N',expiresAt:2});
  assert.equal(c.pendingMappingChallenges(),candidate);
  assert.deepEqual(c.confirmMapping({group_id:'1',group_openid:'G'}),{ok:false,reason:'冲突'});
  assert.deepEqual(seen,[['1',100],[{group_id:'1',group_openid:'G'},{}]]);
});

test('core.stop 在关闭通道后报告两次清理仍失败的插件', async () => {
  const c = coreFixture();
  let attempts = 0;
  const closed: string[] = [];
  c.plugins = [plugin('broken', {plugin_cleanup: () => { attempts++; throw new Error('fixture'); }})];
  c.onebot.close = () => closed.push('onebot');
  c.official.close = () => closed.push('official');
  await assert.rejects(c.stop(), /broken/);
  assert.equal(attempts, 2);
  assert.deepEqual(closed, ['onebot', 'official']);
});
