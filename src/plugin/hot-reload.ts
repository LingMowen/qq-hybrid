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
 * 3. **加载成功才替换，且必须原子**。替换点只有一个 `splice`，中间不给任何
 *    消息分发插进来的机会——否则可能出现「旧的已 cleanup、新的还没进数组」的
 *    空窗，那段时间的消息会没有任何插件处理。
 *
 * 依赖一个已存在的事实：`loadPlugin()` 用 `?t=Date.now()` 加载入口，
 * ESM 模块缓存不会挡住新代码（见 loader.ts 的注释）。
 *
 * 只在 Windows / macOS 用 `recursive: true`；其它平台退化成逐目录监听。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { logger } from '../core/log.ts';
import { loadPlugin, type LoadedPlugin } from './loader.ts';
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

export class PluginHotReloader {
  private readonly opts: HotReloadOptions;
  private readonly debounceMs: number;

  /** 顶层 watcher + 逐目录 fallback 的 watcher。 */
  private watchers: fs.FSWatcher[] = [];

  /** 每个插件一个防抖定时器。 */
  private timers = new Map<string, NodeJS.Timeout>();

  /** 正在重载的插件。同一时刻只允许一个重载跑，避免 cleanup/load 交错。 */
  private reloading = new Set<string>();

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

  /**
   * 立刻重载一个插件。
   *
   * 给「改了配置马上生效」用：配置写在 config.json，插件目录一个字节都没变，
   * 走文件监听那条路会被指纹比对直接跳过，所以必须有一个显式入口。
   */
  async reloadOne(id: string): Promise<void> {
    await this.reload(id);
  }

  /** 重载一个插件。整个过程串行，重入靠 dirty 标记补跑。 */
  private async reload(id: string): Promise<void> {
    if (this.stopped) return;

    if (this.reloading.has(id)) {
      // 上一次还没跑完，记下待补
      this.dirty.add(id);
      return;
    }
    this.reloading.add(id);

    try {
      await this.doReload(id);
    } catch (e) {
      // doReload 内部已逐段兜底，能到这里说明有意料之外的情况
      log.error(`${id}: 热重载出现未预期错误`, { error: (e as Error).message });
    } finally {
      this.reloading.delete(id);
      if (this.dirty.delete(id) && !this.stopped) {
        // 重载期间又改了：补一次，让最终状态是磁盘上的最新代码
        this.schedule(id);
      }
    }
  }

  private async doReload(id: string): Promise<void> {
    const { root, plugins } = this.opts;
    const dir = path.join(root, id);
    const idx = plugins.findIndex((p) => p.id === id);
    const existing = idx >= 0 ? plugins[idx] : undefined;

    // ① 目录被删了 → 卸载
    if (!fs.existsSync(dir)) {
      if (!existing) return;
      await this.cleanupOne(existing);
      plugins.splice(idx, 1);
      log.info(`${id}: 目录已删除，插件已卸载`);
      return;
    }

    // ② 先卸旧的，再加载新的。
    //
    // 顺序绝对不能反。插件把定时器/连接挂在 globalThis 或同一个 key 上是常态
    // （version-monitor 就是 globalThis[TIMER_KEY]），新旧实例共用同一个槽位：
    // 如果先 load 新的，新 init 把定时器写进槽位，紧接着旧 cleanup 读同一个槽位
    // 拿到的就是**新定时器**，clearInterval 把它杀掉——重载后插件彻底不工作了，
    // 而日志里「启动」和「已停止」紧挨着，看着还挺正常。
    //
    // 代价是这里有一段「旧的已停、新的还没上」的空窗。为了不让它变成「功能消失」，
    // 加载失败时把旧插件重新 init 回来——ESM 模块一旦 import 过就留在内存里，
    // 磁盘上的文件被覆盖不影响已加载的模块对象，所以旧插件随时可以复活。
    if (existing) await this.cleanupOne(existing);

    const next = await loadPlugin(
      root,
      id,
      this.opts.makeCtx,
      // userConfig 是 Record<string, unknown>，索引出来是 unknown，
      // `unknown ?? {}` 会被归约成 `{} | Record<...>`，只给右半边加断言没用，
      // 必须整条表达式一起断言。
      (this.opts.userConfig[id] ?? {}) as Record<string, unknown>
    );

    if (!next) {
      // 加载失败：loadPlugin 已经把原因打进日志了
      if (existing) {
        await this.reviveOne(existing);
      } else {
        log.error(`${id}: 加载失败，这个插件暂时不可用`);
      }
      return;
    }

    // ③ 新版本可用 → 原子替换（旧版已在 ② 之前卸掉了）
    const nowIdx = plugins.findIndex((p) => p.id === id);
    if (nowIdx >= 0) {
      plugins.splice(nowIdx, 1, next);
    } else {
      // cleanup 期间数组可能被别处改过，重新定位
      plugins.push(next);
    }

    log.info(`${id}: 已热重载`);
  }

  /** 调 plugin_cleanup，异常吞掉但记日志——卸载失败不该阻止替换。 */
  private async cleanupOne(p: LoadedPlugin): Promise<void> {
    try {
      await p.hooks.plugin_cleanup?.(p.ctx);
    } catch (e) {
      log.error(`${p.id}: plugin_cleanup 抛错（继续替换）`, {
        error: (e as Error).message,
      });
    }
  }

  /**
   * 把已经 cleanup 过的旧插件重新 init 起来。
   *
   * 只在「新版本加载失败」时用。此时旧插件的模块对象还在内存里（ESM 缓存），
   * 磁盘文件被覆盖不影响它，所以重新调一次 plugin_init 就能恢复工作。
   *
   * 前提是 plugin_init 可重入——version-monitor 做到了（init 里先 clearInterval
   * 再 setInterval，重入只会留下一个定时器）。这是本框架对插件的约定。
   */
  private async reviveOne(p: LoadedPlugin): Promise<void> {
    try {
      await p.hooks.plugin_init?.(p.ctx);
      log.error(`${p.id}: 新版本加载失败，已恢复旧版本继续运行`);
    } catch (e) {
      log.error(`${p.id}: 新版本加载失败，且旧版本恢复失败——插件现在不可用`, {
        error: (e as Error).message,
      });
    }
  }
}
