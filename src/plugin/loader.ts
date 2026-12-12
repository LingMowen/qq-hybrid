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

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginContext, PluginHooks } from './context.ts';
import type { UnifiedNotice, UnifiedRequest, UnifiedInteraction } from '../types/index.ts';
import { logger } from '../core/log.ts';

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
export async function loadPlugin(
  root: string,
  id: string,
  makeCtx: (name: string, defaults: Record<string, unknown>) => PluginContext,
  userConfig: Record<string, unknown> = {}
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

  const entryName = manifest.entry ?? manifest.main ?? 'index.mjs';
  const entryPath = path.join(dir, entryName);
  if (!fs.existsSync(entryPath)) {
    log.warn(`${id}: 找不到入口 ${entryName}，跳过`);
    return undefined;
  }

  let hooks: PluginHooks;
  try {
    // 加时间戳避免模块缓存：重载插件时必须拿到新代码
    const url = `${pathToFileURL(entryPath).href}?t=${Date.now()}`;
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

  try {
    await hooks.plugin_init?.(ctx);
  } catch (e) {
    log.error(`${id}: plugin_init 抛错`, { error: (e as Error).message });
    return undefined;
  }

  log.info(`已加载 ${id}${manifest.displayName ? `（${manifest.displayName}）` : ''}`);

  return { id, manifest, hooks, ctx, enabled: true };
}

/** 超时哨兵。用 Symbol 而不是 null，免得和插件真的返回 null 撞车。 */
const HOOK_TIMEOUT = Symbol('hook-timeout');

/**
 * 插件钩子最长等待时间。
 *
 * 为什么必须有这条：钩子内部会调协议端接口（发消息、查成员、拉群列表）。
 * OneBot 掉线时这些调用**不是快速失败，而是一直挂着**——没有超时的话，
 * 一个插件卡住就堵死整条分发链，后面的插件连消息都收不到，
 * 现场表现是「所有插件同时失效」，极难归因（踩过）。
 *
 * 超时之后只**停止等待并告警**，不取消插件内部那件事（JS 没有取消语义），
 * 让它自己结束。kakake 的 awaitPluginHandler 是同一个处理方式。
 *
 * 用环境变量 `PLUGIN_HOOK_TIMEOUT_MS` 改，测试里设小值可验证这条路径。
 */
const HOOK_TIMEOUT_MS = (() => {
  const v = Number.parseInt(String(process.env.PLUGIN_HOOK_TIMEOUT_MS ?? ''), 10);
  return Number.isFinite(v) && v > 0 ? v : 20_000;
})();

/**
 * 在超时保护下跑一个插件钩子。
 *
 * run 用函数传入而不是直接给 Promise：直接给 Promise 的话，构造它时就已经
 * 开始执行，超时保护等于从「已经跑了很久」才开始计时。
 */
async function awaitHook<T>(
  id: string,
  what: string,
  run: () => Promise<T> | T
): Promise<{ value?: T; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  const guard = new Promise<typeof HOOK_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(HOOK_TIMEOUT), HOOK_TIMEOUT_MS);
    // unref：别为了一个定时器把进程钉在事件循环里（测试跑完要能自己退出）
    timer.unref?.();
  });
  try {
    const r = await Promise.race([Promise.resolve().then(run), guard]);
    if (r === HOOK_TIMEOUT) {
      log.warn(`${id}: ${what} 超过 ${Date.now() - started}ms 未返回，放弃等待继续分发`, {
        hint: `可以用 PLUGIN_HOOK_TIMEOUT_MS 调整上限（当前 ${HOOK_TIMEOUT_MS}ms）`,
      });
      return { timedOut: true };
    }
    return { value: r as T, timedOut: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 事件类型 → 专用钩子名。表里没有的类型直接走 plugin_onevent。 */
const DEDICATED_HOOKS: Record<string, { hook: string; label: string }> = {
  request: { hook: 'plugin_onrequest', label: '这条申请' },
  notice: { hook: 'plugin_onnotice', label: '这条通知' },
  interaction: { hook: 'plugin_oninteraction', label: '这个互动' },
};
/** 把一条消息分发给所有插件，遇到第一个「我处理了」就停。 */
export async function dispatchMessage(plugins: LoadedPlugin[], msg: unknown): Promise<boolean> {
  for (const p of plugins) {
    if (!p.enabled || !p.hooks.plugin_onmessage) continue;
    const onmsg = p.hooks.plugin_onmessage;
    try {
      const r = await awaitHook(p.id, 'plugin_onmessage', () => onmsg(p.ctx, msg as never));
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
  for (const p of plugins) {
    if (!p.enabled) continue;
    try {
      const dedicated = DEDICATED_HOOKS[event.type];
      if (dedicated) {
        const fn = (p.hooks as Record<string, unknown>)[dedicated.hook];
        if (typeof fn === 'function') {
          const call = fn as (c: never, d: never) => Promise<boolean> | boolean;
          const r = await awaitHook(p.id, dedicated.hook, () =>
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
      await awaitHook(p.id, 'plugin_onevent', () => onevent(p.ctx, event));
    } catch (e) {
      log.error(`${p.id}: 处理事件抛错`, { error: (e as Error).message });
    }
  }
}
/** 卸载全部插件。 */
export async function unloadAll(plugins: LoadedPlugin[]): Promise<void> {
  for (const p of plugins) {
    const cleanup = p.hooks.plugin_cleanup;
    if (!cleanup) continue;
    try {
      // 卸载也不能无限等：一个卡住的插件不该拦住进程退出
      await awaitHook(p.id, 'plugin_cleanup', () => cleanup(p.ctx));
    } catch (e) {
      log.error(`${p.id}: plugin_cleanup 抛错`, { error: (e as Error).message });
    }
  }
}
