/**
 * 插件加载器。
 *
 * 目录约定与 kakake 保持一致，方便把现有插件搬过来：
 *
 *   plugins/<插件名>/
 *     plugin.json    清单（名称、显示名、版本、入口文件）
 *     index.mjs      入口，导出声明的钩子
 *
 * 一个插件加载失败不会影响其它插件——这是刻意的：
 * 插件是第三方代码，崩一个不该让整条转发链路停摆。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginContext, PluginHooks, PluginSettings } from './context.ts';
import type { UnifiedMessage, UnifiedNotice, UnifiedRequest, UnifiedInteraction } from '../types/index.ts';
import { logger } from '../core/log.ts';
import { runInReplyScope } from './reply-scope.ts';

const log = logger('plugin');

/** plugin.json 的结构。 */
export interface PluginManifest {
  name?: string;
  displayName?: string;
  plugin?: string;
  version?: string;
  author?: string;
  description?: string;
  entry?: string;
  main?: string;
  priority?: number;
  /** 插件声明的默认配置，宿主会与用户配置合并。 */
  defaults?: Record<string, unknown>;
}

/** 一个已加载的插件。 */
export interface LoadedPlugin {
  /** 目录名，作为插件标识。 */
  id: string;
  manifest: PluginManifest;
  hooks: PluginHooks;
  ctx: PluginContext;
  enabled: boolean;
}

/** 扫描目录，返回所有插件的目录名。 */
export function discoverPluginDirs(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((n) => !n.startsWith('.') && !n.startsWith('_'));
}

/**
 * 加载单个插件。
 *
 * 返回 undefined 表示这个插件不可用（缺入口、加载抛错等），已经打过日志。
 */
async function loadPluginInner(
  root: string,
  id: string,
  makeCtx: (name: string, defaults: Record<string, unknown>) => PluginContext,
  userConfig: Record<string, unknown> = {},
  /**
   * 被用户停用的插件 id。
   *
   * 停用不是「不加载」而是「加载了但不参与分发」：hooks 照样挂上，
   * 只是 `enabled=false`，dispatch / 事件 / 定时器三处都会跳过它。
   * 这样启用/停用只需改一个布尔值，不必把模块重新 import 一遍——
   * 后者会让插件里已有的内存状态（冷却、计数）全部重来。
   */
  disabled: readonly string[] = [],
  isCurrent: () => boolean = () => true
): Promise<LoadedPlugin | undefined> {
  const dir = path.join(root, id);
  const manifestPath = path.join(dir, 'plugin.json');

  let manifest: PluginManifest = {};
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PluginManifest;
    } catch (e) {
      log.error(`${id}: plugin.json 解析失败`, { error: (e as Error).message });
      return undefined;
    }
  }

  if (manifest.priority !== undefined && !Number.isFinite(manifest.priority)) {
    log.warn(`${id}: plugin.json 的 priority 必须是有限数字，按 0 处理`);
    manifest.priority = 0;
  }

  const entryName = manifest.entry ?? manifest.main ?? 'index.mjs';
  const entryPath = path.join(dir, entryName);
  if (!fs.existsSync(entryPath)) {
    log.warn(`${id}: 找不到入口 ${entryName}，跳过`);
    return undefined;
  }

  let hooks: PluginHooks;
  try {
    // 加时间戳避免模块缓存：重载插件时必须拿到新代码
    const url = `${pathToFileURL(entryPath).href}?t=${Date.now()}-${++importSequence}`;
    hooks = (await import(url)) as PluginHooks;
  } catch (e) {
    log.error(`${id}: 加载入口失败`, { error: (e as Error).message });
    return undefined;
  }

  const defaults = manifest.defaults ?? {};
  const config = { ...defaults, ...userConfig };
  // 名字优先级：显示名 > plugin > name > 目录名。
  // `name` 也要认——它在 PluginManifest 里声明的、四个内置插件的 plugin.json 也都写了，
  // 不读它就是死字段；只写 name 的插件会静默退化成目录名（英文），日志里很难认。
  const displayName = manifest.displayName ?? manifest.plugin ?? manifest.name ?? id;
  const ctx = makeCtx(displayName, config);

  // 只有当插件真的导出了钩子才算可用。
  // 申请/通知钩子也要算进来：一个只做「自动审核」的插件只导出 plugin_onrequest，
  // 漏在这里就会被当成空插件丢掉。
  // `plugin_settings` 也算：一个只负责「把自己的设置项报给设置中心」的插件没有别的事件钩子，
  // 漏在这里会被当成空插件丢掉，面板上就永远看不到它。
  // plugin_config_schema 是**数组**不是函数：只声明配置、不处理任何事件的插件
  // 也算可用（设置中心要靠它渲染表单），漏在这里会被当空插件丢掉。
  const hasSchema = Array.isArray((hooks as Record<string, unknown>).plugin_config_schema);
  const usable =
    hasSchema ||
    ['plugin_init', 'plugin_onmessage', 'plugin_onevent', 'plugin_onrequest', 'plugin_onnotice', 'plugin_oninteraction', 'plugin_settings'].some(
      (k) => typeof (hooks as Record<string, unknown>)[k] === 'function'
    );
  if (!usable) {
    log.warn(`${id}: 没有导出任何钩子，跳过`);
    return undefined;
  }

  if (!isCurrent()) return undefined;
  try {
    await inPluginHook(undefined, () => hooks.plugin_init?.(ctx));
  } catch (e) {
    log.error(`${id}: plugin_init 抛错`, { error: (e as Error).message });
    // 初始化失败也可能已经占用了资源；目录锁保持到清理真正结束。
    await inPluginHook(undefined, () => hooks.plugin_cleanup?.(ctx));
    return undefined;
  }

  log.info(`已加载 ${id}${manifest.displayName ? `（${manifest.displayName}）` : ''}`);

  return { id, manifest, hooks, ctx, enabled: !disabled.includes(id) };
}

/** 超时只结束等待；真实 Promise 仍登记在实例上，直到它自行结束。 */
export const PLUGIN_HOOK_TIMEOUT_MS = (() => {
  const v = Number.parseInt(String(process.env.PLUGIN_HOOK_TIMEOUT_MS ?? ''), 10);
  return Number.isFinite(v) && v > 0 ? v : 20_000;
})();

export async function waitBounded<T>(promise: Promise<T>, timeoutMs = PLUGIN_HOOK_TIMEOUT_MS): Promise<{value?: T; timedOut: boolean}> {
  const timeout = Symbol('timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([promise, new Promise<typeof timeout>(resolve => {
      timer = setTimeout(() => resolve(timeout), timeoutMs);
    })]);
    return result === timeout ? {timedOut: true} : {value: result as T, timedOut: false};
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type InstanceState = {paused: boolean; pending: Set<Promise<unknown>>; lifecycle?: Promise<void>; cleaned?: boolean; rootKey?: string};
const instances = new WeakMap<object, InstanceState>();
function state(p: object): InstanceState {
  let value = instances.get(p);
  if (!value) { value = {paused: false, pending: new Set()}; instances.set(p, value); }
  return value;
}
export function pausePlugin(p: object): void { state(p).paused = true; }
export function pluginAvailable(p: {enabled: boolean}): boolean { return p.enabled && !state(p).paused; }
type HookScope = { host?: object; active: boolean; parent?: HookScope };
const runningHook = new AsyncLocalStorage<HookScope>();

async function inPluginHook<T>(host: object | undefined, run: () => T | Promise<T>): Promise<T> {
  const scope = { host, active: true, parent: runningHook.getStore() };
  try {
    return await runningHook.run(scope, run);
  } finally {
    scope.active = false;
  }
}

/** 重载会等待在途钩子；同一调用链不能反过来等待重载。 */
export function pluginHookBlocksReload(target: LoadedPlugin): boolean {
  for (let hook = runningHook.getStore(); hook; hook = hook.parent) {
    if (hook.active && (!hook.host || hook.host === target || state(hook.host).paused)) return true;
  }
  return false;
}
export function trackPluginWork<T>(p: object, run: () => T | Promise<T>): Promise<T> {
  const s = state(p);
  const raw = Promise.resolve().then(() => inPluginHook(p, run));
  s.pending.add(raw);
  void raw.then(() => s.pending.delete(raw), () => s.pending.delete(raw));
  return raw;
}
export async function drainPlugin(p: object, timeoutMs = PLUGIN_HOOK_TIMEOUT_MS): Promise<boolean> {
  const result = await waitBounded(Promise.allSettled([...state(p).pending]), timeoutMs);
  return !result.timedOut;
}
export async function runPluginHook<T>(p: LoadedPlugin, what: string, run: () => T | Promise<T>): Promise<{value?: T; timedOut: boolean}> {
  if (!pluginAvailable(p)) return {timedOut: false};
  const r = await waitBounded(trackPluginWork(p, () => pluginAvailable(p) ? run() : undefined as T));
  if (r.timedOut) log.warn(`${p.id}: ${what} 超过 ${PLUGIN_HOOK_TIMEOUT_MS}ms，停止等待；钩子仍在运行`);
  return r;
}

/** 等待超时后保留隔离，实际清理失败后允许重试。 */
export async function cleanupPlugin(p: LoadedPlugin): Promise<boolean> {
  return (await cleanupResult(p)) === 'cleaned';
}

async function cleanupResult(p: LoadedPlugin): Promise<'cleaned' | 'failed' | 'pending'> {
  const s = state(p);
  pausePlugin(p);
  if (s.cleaned) return 'cleaned';
  if (!s.lifecycle) {
    const lifecycle = s.lifecycle = (async () => {
      await Promise.allSettled([...s.pending]);
      await inPluginHook(undefined, () => p.hooks.plugin_cleanup?.(p.ctx));
      s.cleaned = true;
    })();
    const key = s.rootKey;
    if (key) loading.set(key, lifecycle);
    const release = () => {
      if (key && loading.get(key) === lifecycle) loading.delete(key);
    };
    void lifecycle.then(release, e => {
      release();
      s.lifecycle = undefined;
      log.error(`${p.id}: plugin_cleanup 抛错`, {error: String(e)});
    });
  }
  try {
    const r = await waitBounded(s.lifecycle);
    if (!r.timedOut) return 'cleaned';
    log.warn(`${p.id}: 排空/cleanup 超时，实例保持隔离`);
    return 'pending';
  } catch { return 'failed'; }
}
export async function revivePlugin(p: LoadedPlugin, isCurrent: () => boolean): Promise<boolean> {
  const s = state(p);
  if (!s.cleaned || !isCurrent()) return false;
  s.cleaned = false;
  s.lifecycle = undefined;
  let expired = false;
  const raw = trackPluginWork(p, async () => {
    if (isCurrent()) await inPluginHook(undefined, () => p.hooks.plugin_init?.(p.ctx));
  });
  const settled = raw.then(async () => {
    if (expired || !isCurrent()) await cleanupPlugin(p);
    if (s.lifecycle) await s.lifecycle;
  }, async () => { await cleanupPlugin(p); if (s.lifecycle) await s.lifecycle; });
  if (s.rootKey) {
    const key = s.rootKey;
    loading.set(key, settled);
    void settled.then(() => { if (loading.get(key) === settled) loading.delete(key); }, () => {});
  }
  void settled.catch(e => log.error(`${p.id}: 迟到初始化清理失败`, {error: String(e)}));
  try {
    const r = await waitBounded(raw);
    expired = r.timedOut;
    if (expired || !isCurrent()) return false;
    s.paused = false;
    return true;
  } catch (e) {
    log.error(`${p.id}: 恢复初始化失败`, {error: String(e)});
    return false;
  }
}

const loading = new Map<string, Promise<unknown>>();
export function pluginLoadPending(root: string, id: string): boolean { return loading.has(path.resolve(root, id)); }
let importSequence = 0;
export async function loadPlugin(
  root: string, id: string,
  makeCtx: (name: string, defaults: Record<string, unknown>) => PluginContext,
  userConfig: Record<string, unknown> = {}, disabled: readonly string[] = [],
  isCurrent: () => boolean = () => true
): Promise<LoadedPlugin | undefined> {
  const key = path.resolve(root, id);
  if (loading.has(key) || !isCurrent()) return undefined;
  let expired = false;
  const raw = loadPluginInner(root, id, makeCtx, userConfig, disabled, () => !expired && isCurrent());
  const settled = raw.then(async p => {
    if (p) state(p).rootKey = key;
    if (p && (expired || !isCurrent())) {
      // 即使 cleanup 的等待超时，目录锁也不能提前释放。
      pausePlugin(p);
      await cleanupPlugin(p);
      await state(p).lifecycle;
    }
  });
  loading.set(key, settled);
  void settled.then(() => { if (loading.get(key) === settled) loading.delete(key); }, e => {
    if (loading.get(key) === settled) loading.delete(key);
    log.error(`${id}: 初始化收尾失败`, {error: String(e)});
  });
  try {
    const result = await waitBounded(raw);
    expired = result.timedOut;
    if (expired) log.warn(`${id}: 初始化超时，目录保持隔离直到初始化和清理完成`);
    return expired || !isCurrent() ? undefined : result.value;
  } catch (e) {
    log.error(`${id}: 加载失败`, {error: String(e)});
    return undefined;
  }
}

/** 事件类型 → 专用钩子名。表里没有的类型直接走 plugin_onevent。 */
const DEDICATED_HOOKS: Record<string, { hook: string; label: string }> = {
  request: { hook: 'plugin_onrequest', label: '这条申请' },
  notice: { hook: 'plugin_onnotice', label: '这条通知' },
  interaction: { hook: 'plugin_oninteraction', label: '这个互动' },
};
function dispatchSnapshot(plugins: LoadedPlugin[]): LoadedPlugin[] {
  return [...plugins].sort((a, b) => (b.manifest.priority ?? 0) - (a.manifest.priority ?? 0));
}

/** 把一条消息分发给所有插件，遇到第一个「我处理了」就停。 */
export async function dispatchMessage(plugins: LoadedPlugin[], msg: unknown): Promise<boolean> {
  // 整个分发过程都待在「正在处理这条消息」的作用域里：
  // 插件随后调 sendToGroup* 时，上下文能拿到 msg_id 改走被动回复。
  // 否则主动消息被群主关掉的群里，插件发什么都出不去。
  return runInReplyScope(msg as UnifiedMessage, async () => {
    for (const p of dispatchSnapshot(plugins)) {
      if (!pluginAvailable(p) || !p.hooks.plugin_onmessage) continue;
      const onmsg = p.hooks.plugin_onmessage;
      try {
        const r = await runPluginHook(p, 'plugin_onmessage', () => onmsg(p.ctx, msg as never));
        // 超时当作「没处理」：后面还有插件要收这条消息，不能因为前一个卡住就吞掉
        if (r.timedOut) continue;
        if (r.value === true) {
          log.debug(`${p.id} 处理了这条消息`);
          return true;
        }
      } catch (e) {
        log.error(`${p.id}: 处理消息抛错`, { error: (e as Error).message });
      }
    }
    return false;
  });
}

/**
 * 把非消息事件分发给所有插件。
 *
 * 申请 / 通知 / 互动各有专用钩子，插件可以直接拿到结构化字段，不用自己从
 * unknown 里挖；**没导出专用钩子的插件回落到 plugin_onevent**，这样老插件
 * 不必改签名也能收到这些事件（回落到 catch-all 才是 plugin_onevent 的意义，
 * 否则它只剩「未来新增的未知类型」一种用途）。
 *
 * 专用钩子返回 true 即短路：同一条申请被两个插件各批一次，第二次的 flag
 * 在 QQ 侧已经失效，只会白白吃掉一条「处理失败」。
 */
export async function dispatchEvent(
  plugins: LoadedPlugin[],
  event: { type: string; data: unknown }
): Promise<void> {
  for (const p of dispatchSnapshot(plugins)) {
    if (!pluginAvailable(p)) continue;
    try {
      const dedicated = DEDICATED_HOOKS[event.type];
      if (dedicated) {
        const fn = (p.hooks as Record<string, unknown>)[dedicated.hook];
        if (typeof fn === 'function') {
          const call = fn as (c: never, d: never) => Promise<boolean> | boolean;
          const r = await runPluginHook(p, dedicated.hook, () =>
            call(p.ctx as never, event.data as never)
          );
          if (r.timedOut) continue;
          if (r.value === true) {
            log.debug(`${p.id} 处理了${dedicated.label}`);
            return;
          }
          continue; // 有专用钩子就不再回落，避免同一个插件把同一件事处理两次
        }
        // 没有专用钩子 → 落到下面的 catch-all
      }

      const onevent = p.hooks.plugin_onevent;
      if (!onevent) continue;
      await runPluginHook(p, 'plugin_onevent', () => onevent(p.ctx, event));
    } catch (e) {
      log.error(`${p.id}: 处理事件抛错`, { error: (e as Error).message });
    }
  }
}
/** 卸载全部插件。 */
export async function unloadAll(plugins: LoadedPlugin[]): Promise<string[]> {
  // 先同步关掉所有入口，再等待任一实例。
  for (const p of plugins) pausePlugin(p);
  const failed = await Promise.all(plugins.map(async p => {
    let result = await cleanupResult(p);
    if (result === 'failed') result = await cleanupResult(p);
    if (result === 'cleaned') return undefined;
    log.error(`${p.id}: 停机时未完成清理`, { result });
    return p.id;
  }));
  return failed.filter(id => id !== undefined);
}

/** 设置入口同样参加实例暂停、真实在途登记和钩子截止。 */
export async function readPluginSettings(p: LoadedPlugin, groupId?: string): Promise<PluginSettings | undefined> {
  if (!pluginAvailable(p) || !p.hooks.plugin_settings) return undefined;
  try {
    const result = await runPluginHook(p, 'plugin_settings', () => p.hooks.plugin_settings!(p.ctx, groupId));
    return result.timedOut ? undefined : result.value;
  } catch (e) {
    log.error(`${p.id}: plugin_settings 失败`, {error: String(e)});
    return undefined;
  }
}

export async function runPluginCommand(p: LoadedPlugin, msg: UnifiedMessage): Promise<boolean> {
  if (!pluginAvailable(p) || !p.hooks.plugin_onmessage) return false;
  if (p.hooks.plugin_settings) {
    try {
      const result = await runPluginHook(p, 'plugin_settings', () => p.hooks.plugin_settings!(p.ctx, msg.groupId));
      if (result.timedOut || !pluginAvailable(p)) return false;
      const matches = result.value?.groups.flatMap(g => g.items).filter(item => item.say === msg.text.trim()) ?? [];
      // 重复声明按所有权限约束判断，避免较弱声明覆盖较强声明。
      if (matches.some(item => !p.ctx.allowAtLeast(msg, item.need ?? (item.admin ? 'admin' : 'member')))) return false;
    } catch (e) {
      log.error(`${p.id}: 指令授权读取失败`, {error: String(e)});
      return false;
    }
  }
  return dispatchMessage([p], msg);
}
