/**
 * 插件热重载。
 *
 * 解决的问题：改一行插件要重启整个框架，而重启会断掉两条腿的连接、
 * 清空待配对队列——改个文案的代价太大，于是要么懒得改，要么频繁重启。
 *
 * 三条不变量（顺序和取舍都是刻意的）：
 *
 * 1. **先 cleanup 旧的，再 load 新的**。反过来的话，version-monitor 这种带
 *    定时器的插件会留下一个永远不停的旧定时器，重载十次就十个定时器一起跑。
 *
 * 2. **新代码加载失败时保留旧插件**。编辑器保存到一半、语法错误、显式 throw ——
 *    这些都不该让线上功能消失。旧插件继续跑，日志报错，等下次保存再试。
 *
 * 3. **清理前暂停旧实例，加载成功才替换**。替换点只有一个 splice；
 *    排空和加载期间该插件暂停接收，避免使用正在清理的资源。
 *
 * 依赖一个已存在的事实：`loadPlugin()` 用 `?t=Date.now()` 加载入口，
 * ESM 模块缓存不会挡住新代码（见 loader.ts 的注释）。
 *
 * 4. **插件自己的 `data/` 既不参与指纹，也不触发重载**。那里放的是运行状态
 *    （面板计数、缓存、游标），不是代码。把它算进指纹，就会出现「面板计数 +1
 *    被当成代码改动」——实测 command-panel 因此每隔几秒原地重载一次，
 *    日志里几小时攒了几百次 [hot]。状态写入不是保存代码，这条判据必须是硬的。
 *
 * 只在 Windows / macOS 用 `recursive: true`；其它平台退化成逐目录监听。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { logger } from '../core/log.ts';
import { loadPlugin, cleanupPlugin, revivePlugin, pausePlugin, pluginLoadPending, waitBounded, type LoadedPlugin } from './loader.ts';
import type { PluginContext } from './context.ts';

const log = logger('hot');

/** 事件合并窗口。编辑器一次保存常触发多个事件（write + rename + chmod）。 */
const DEFAULT_DEBOUNCE_MS = 300;

/** 只对这些后缀触发重载。其它文件（日志、截图、临时文件）不该碰插件。 */
const WATCHED_EXT = new Set(['.mjs', '.js', '.cjs', '.json']);

/**
 * 超过这个大小的文件不读内容，退回 `size:mtime` 判断。
 *
 * 插件目录里只该有 `.mjs` / `.json`，都是几十 KB。有超大文件的场合，
 * 多半是把资源误放进来了 —— 不该让每次保存都去读它一遍。
 */
const LARGE_FILE_BYTES = 2 * 1024 * 1024;

/** 编辑器写盘的中间产物，出现即忽略。 */
const IGNORED_SUFFIX = /(~|\.swp|\.swx|\.tmp|\.bak|\.orig)$/i;

export interface HotReloadOptions {
  /** 插件根目录（通常是 `plugins`）。 */
  root: string;
  /** 框架持有的那个数组——**必须是同一个引用**，原地增删才能被分发看到。 */
  plugins: LoadedPlugin[];
  /** 造 ctx 的工厂，与 `HybridCore.loadPlugins()` 里那份保持一致。 */
  makeCtx: (name: string, defaults: Record<string, unknown>) => PluginContext;
  /**
   * 当前被停用的插件 id。
   *
   * 热重载会重新 loadPlugin，而 loadPlugin 的 enabled 是算出来的——
   * 不把停用名单一起传进去，重载一次停用的插件就自己复活了。
   * 传函数而不是数组：名单会在运行中变（启停操作），要读到最新那份。
   */
  disabled?: () => readonly string[];
  /** 每个插件的用户配置，key 是插件目录名。 */
  userConfig: Record<string, unknown>;
  /** 合并窗口，默认 300ms。 */
  debounceMs?: number;
}

/**
 * 算一个插件目录的内容指纹。
 *
 * 判据必须是「内容本身」，不能用「字节数 + mtime」代替 —— 这是被测试抓到的问题：
 * 连续两次写入如果**长度相同**（`a = 1` 改成 `a = 2`）且落在同一毫秒，
 * mtime 和 size 双双不变，指纹就一模一样，改动被吞掉。
 * 所以默认对文件内容取 SHA-1 前 16 位。
 *
 * 插件目录里只有 `.mjs` / `.json`，通常几十 KB，读一遍远比漏一次改动的代价小。
 * 只有单文件超过 2MB 时才退回 `size:mtime`（那种多半是误放进来的资源文件，
 * 不该让每次保存都去读它）。
 *
 * 导出是为了能单独测：指纹必须对「没有改动」稳定、对「任何改动」敏感。
 */
export function computeDirSig(root: string, id: string): string {
  const dir = path.join(root, id);
  const parts: string[] = [];
  const walk = (d: string, prefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return; // 目录刚被删掉：指纹为空字符串，交给 doReload 走卸载分支
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        // 插件根下的 data/ 是运行状态目录，不进指纹（见文件头第 4 条不变量）。
        if (prefix === '' && e.name === 'data') continue;
        walk(path.join(d, e.name), rel);
        continue;
      }
      const full = path.join(d, e.name);
      try {
        const st = fs.statSync(full);
        if (st.size > LARGE_FILE_BYTES) {
          parts.push(`${rel}:big:${st.size}:${st.mtimeMs}`);
          continue;
        }
        const digest = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex').slice(0, 16);
        parts.push(`${rel}:${digest}`);
      } catch {
        /* 文件正在被写、刚被删，跳过即可 */
      }
    }
  };
  walk(dir, '');
  parts.sort();
  return parts.join('|');
}

export interface ReloadResult { status: 'applied' | 'restored' | 'removed' | 'failed' | 'stopped'; error?: string; }

interface ConfigChange {
  config: Record<string, unknown>;
  commit: () => void;
  canReload: () => boolean;
}

export class PluginHotReloader {
  private readonly opts: HotReloadOptions;
  private readonly debounceMs: number;

  /** 顶层 watcher + 逐目录 fallback 的 watcher。 */
  private watchers: fs.FSWatcher[] = [];

  /** 每个插件一个防抖定时器。 */
  private timers = new Map<string, NodeJS.Timeout>();

  /** 正在重载的插件。同一时刻只允许一个重载跑，避免 cleanup/load 交错。 */
  private reloading = new Map<string, Promise<ReloadResult>>();
  private generation = 0;

  /** 重载期间又收到改动的插件，跑完再补一次。 */
  private dirty = new Set<string>();

  /**
   * 每个插件目录最后一次**真正重载时**的内容指纹。
   *
   * 为什么需要它：`fs.watch` 的事件不等于「文件内容变了」。Windows 上杀软扫描、
   * 属性更新、编辑器保存但内容未改，都会产生 `change` 事件；recursive 模式下一次
   * 保存还可能上报多次。只靠 300ms 防抖不够 —— 实测出现过「没有任何文件 mtime
   * 变化，却在 30 秒内连续热重载 4 次」：每次重载都会重置插件自己的定时器
   * （比如 version-monitor 的 30 分钟轮询），自激时插件永远走不到真正干活那一步。
   *
   * 所以重载前先比对目录指纹，没变就跳过 —— 这是确定性判据，不依赖事件语义。
   */
  private lastSig = new Map<string, string>();

  private stopped = false;

  constructor(opts: HotReloadOptions) {
    this.opts = opts;
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  /** 开始监听。重复调用无副作用。 */
  start(): void {
    if (this.watchers.length > 0 || this.stopped) return;
    if (!fs.existsSync(this.opts.root)) {
      log.warn(`插件目录不存在，热重载不启用：${this.opts.root}`);
      return;
    }

    // 建基线：启动时把这些插件当前的内容指纹记下来。之后只有指纹真的变了才重载，
    // 这样开机后第一批杂散事件（杀软扫描刚读过的文件等）不会触发无谓的重新加载。
    for (const p of this.opts.plugins) {
      this.lastSig.set(p.id, computeDirSig(this.opts.root, p.id));
    }

    try {
      // recursive 在 Windows / macOS 上原生支持，一次就够
      const w = fs.watch(this.opts.root, { recursive: true }, (ev, file) =>
        this.onFsEvent(file, String(ev))
      );
      w.on('error', (e) => log.error('目录监听出错', { error: (e as Error).message }));
      this.watchers.push(w);
      log.info(`已开启，监听 ${this.opts.root}/（合并 ${this.debounceMs}ms）`);
      return;
    } catch (e) {
      // Linux 的 recursive 会抛 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，退化成逐目录
      log.debug('recursive 监听不可用，改为逐目录监听', { error: (e as Error).message });
    }

    this.watchEachDir();
  }

  /** 停止监听并清掉所有待跑的重载。 */
  stop(): void {
    this.stopped = true;
    this.generation++;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        /* 已经关了就算了 */
      }
    }
    this.watchers = [];
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  /** 非 recursive 平台的兜底：根目录 + 每个插件目录各挂一个监听。 */
  private watchEachDir(): void {
    const attach = (dir: string, id: string | null) => {
      try {
        const w = fs.watch(dir, (ev, file) => {
          // 根目录的事件能看出是哪个插件；子目录的事件自带 id
          this.onFsEvent(
            id ? path.join(id, String(file ?? '')) : file,
            String(ev)
          );
        });
        w.on('error', () => {});
        this.watchers.push(w);
      } catch (e) {
        log.debug(`监听失败，跳过：${dir}`, { error: (e as Error).message });
      }
    };

    attach(this.opts.root, null);
    for (const d of fs.readdirSync(this.opts.root, { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith('.')) {
        attach(path.join(this.opts.root, d.name), d.name);
      }
    }
    log.info(`已开启（逐目录模式），${this.watchers.length} 个监听点`);
  }

  /** 把一次文件系统事件翻译成「哪个插件要重载」。 */
  private onFsEvent(file: string | Buffer | null, ev?: string): void {
    if (this.stopped || !file) return;
    const rel = String(file).replace(/\\/g, '/');

    // 忽略：点开头的隐藏目录（.git 等）、node_modules、编辑器中间产物
    if (rel.split('/').some((seg) => seg.startsWith('.'))) return;
    if (rel.includes('node_modules')) return;
    if (IGNORED_SUFFIX.test(rel)) return;
    if (!WATCHED_EXT.has(path.extname(rel).toLowerCase())) return;

    // 第一段就是插件目录名；顶层散文件不属于任何插件
    const [id, ...rest] = rel.split('/');
    if (!id || rest.length === 0) return;
    if (id.startsWith('_')) return; // 以下划线开头的目录 loader 本来就跳过

    // 插件自己的 data/ 是运行状态，写入它不该引起重载（见文件头第 4 条不变量）。
    if (rest[0] === 'data') return;

    this.schedule(id);
  }

  /** 防抖：同一插件在窗口内的连续事件只跑一次。 */
  private schedule(id: string): void {
    const old = this.timers.get(id);
    if (old) clearTimeout(old);
    const t = setTimeout(() => {
      this.timers.delete(id);

      // 防抖窗口到点后做最后一道确认：这一批事件到底改没改文件。
      // 指纹没变说明只是杂散事件（杀软扫描 / 属性更新 / 保存但内容相同），
      // 直接跳过 —— 否则会反复重载，把插件自己的定时器一直重置。
      const sig = computeDirSig(this.opts.root, id);
      if (this.lastSig.get(id) === sig) {
        log.debug(`${id}: 内容未变，跳过重载`);
        return;
      }
      this.lastSig.set(id, sig);
      void this.reload(id);
    }, this.debounceMs);
    // 定时器不该拖住进程退出
    if (typeof t.unref === 'function') t.unref();
    this.timers.set(id, t);
  }

  /** 配置试载等现有重载结束，避免把未提交的设置交给文件监听。 */
  async reloadOne(id: string, change?: ConfigChange): Promise<ReloadResult> {
    if (change) {
      while (this.reloading.has(id)) await this.reloading.get(id);
      if (!change.canReload()) return {status: 'failed', error: '当前插件钩子不能等待此重载'};
    }
    return this.reload(id, change);
  }

  async drain(timeoutMs?: number): Promise<boolean> {
    return !(await waitBounded(Promise.allSettled([...this.reloading.values()]), timeoutMs)).timedOut;
  }

  private reload(id: string, change?: ConfigChange): Promise<ReloadResult> {
    if (this.stopped) return Promise.resolve({status: 'stopped', error: '热重载已停止'});
    const previous = this.reloading.get(id);
    if (previous) {
      this.dirty.add(id);
      return previous;
    }
    const generation = this.generation;
    const current = () => !this.stopped && generation === this.generation;
    const task = (async (): Promise<ReloadResult> => {
      let result: ReloadResult;
      do {
        this.dirty.delete(id);
        result = await this.doReload(id, current, change);
      } while (!change && this.dirty.delete(id) && current() && result.status !== 'failed');
      return result;
    })().catch((e): ReloadResult => {
      log.error(`${id}: 热重载失败`, {error: String(e)});
      return {status: 'failed', error: String(e)};
    });
    this.reloading.set(id, task);
    void task.then(() => {
      this.reloading.delete(id);
      if (change && this.dirty.delete(id) && current()) void this.reload(id);
    });
    return task;
  }

  private async doReload(id: string, current: () => boolean, change?: ConfigChange): Promise<ReloadResult> {
    const {root, plugins} = this.opts;
    const existing = plugins.find(p => p.id === id);
    // 停止新消息、事件和框架任务；cleanup 内先等待真实在途 Promise。
    if (existing) {
      pausePlugin(existing);
      if (!(await cleanupPlugin(existing))) return {status: 'failed', error: '旧实例排空或清理未完成，保持隔离'};
    }
    if (!current()) return {status: 'stopped', error: '热重载已停止'};
    if (!fs.existsSync(path.join(root, id))) {
      const idx = plugins.findIndex(p => p.id === id);
      if (idx >= 0) plugins.splice(idx, 1);
      return {status: 'removed', error: '插件目录已删除'};
    }
    // 迟到 init 尚未结束时，不能恢复旧 init 或再启动新 init。
    if (pluginLoadPending(root, id)) return {status: 'failed', error: '初始化仍在运行，目录保持隔离'};
    const config = change?.config ?? (this.opts.userConfig[id] ?? {}) as Record<string, unknown>;
    const next = await loadPlugin(root, id, this.opts.makeCtx, config, this.opts.disabled?.() ?? [], current);
    if (!current()) {
      if (next) await cleanupPlugin(next);
      return {status: 'stopped', error: '热重载已停止'};
    }
    let error: string | undefined;
    if (next) {
      try {
        change?.commit();
      } catch (e) {
        error = `写设置文件失败：${(e as Error).message}`;
        if (!(await cleanupPlugin(next))) return {status: 'failed', error: error + '，新实例清理未完成'};
      }
    }
    if (!next || error) {
      error ??= '新版本加载失败';
      if (pluginLoadPending(root, id)) return {status: 'failed', error: '初始化超时，目录保持隔离'};
      if (existing && await revivePlugin(existing, current)) {
        log.error(`${id}: ${error}，已恢复旧版本继续运行`);
        return {status: 'restored', error: error + '，已恢复旧版本'};
      }
      return {status: 'failed', error: error + '，旧实例未恢复'};
    }
    // 初始化可能跨过一次启停操作，替换前再读最新名单。
    next.enabled = !(this.opts.disabled?.() ?? []).includes(id);
    const idx = plugins.findIndex(p => p.id === id);
    if (idx >= 0) plugins.splice(idx, 1, next);
    else plugins.push(next);
    log.info(`${id}: 已热重载`);
    return {status: 'applied'};
  }
}
