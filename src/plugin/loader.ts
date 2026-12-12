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
  const usable = ['plugin_init', 'plugin_onmessage', 'plugin_onevent', 'plugin_onrequest', 'plugin_onnotice', 'plugin_oninteraction', 'plugin_settings'].some(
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
    try {
      const handled = await p.hooks.plugin_onmessage(p.ctx, msg as never);
      if (handled === true) {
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
          const handled = await (fn as (c: never, d: never) => Promise<boolean> | boolean)(
            p.ctx as never,
            event.data as never
          );
          if (handled === true) {
            log.debug(`${p.id} 处理了${dedicated.label}`);
            return;
          }
          continue; // 有专用钩子就不再回落，避免同一个插件把同一件事处理两次
        }
        // 没有专用钩子 → 落到下面的 catch-all
      }

      if (!p.hooks.plugin_onevent) continue;
      await p.hooks.plugin_onevent(p.ctx, event);
    } catch (e) {
      log.error(`${p.id}: 处理事件抛错`, { error: (e as Error).message });
    }
  }
}
/** 卸载全部插件。 */
export async function unloadAll(plugins: LoadedPlugin[]): Promise<void> {
  for (const p of plugins) {
    try {
      await p.hooks.plugin_cleanup?.(p.ctx);
    } catch (e) {
      log.error(`${p.id}: plugin_cleanup 抛错`, { error: (e as Error).message });
    }
  }
}
