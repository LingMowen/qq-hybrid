/**
 * 框架级定时任务：插件声明 cron，框架负责「到点叫它」。
 *
 * 为什么要有这一层（而不是每个插件自己 setInterval）：
 *   ① 插件热重载会重跑模块顶层代码，模块级 interval 在旧实例里还没清，
 *      改几次代码就会叠出几个定时器——这里由框架统一持有，重载只换回调；
 *   ② 「每天 9 点」这种表达式自己算日期容易错一天，cron 是大家都认的写法；
 *   ③ 一处 tick、一处去重、一处兜异常，比 N 个插件各写一遍可靠。
 *
 * 精度故意只到分钟：秒级调度对群机器人没有意义，反而增加抖动。
 * 因此 tick 间隔（默认 15 秒）只影响「最多晚 15 秒触发」，不影响准点判定。
 */

import type { PluginContext } from './context.ts';
import { pluginAvailable, trackPluginWork, waitBounded, PLUGIN_HOOK_TIMEOUT_MS } from './loader.ts';
import { parseCron } from './cron.ts';

/** 插件声明的一条定时任务。 */
export interface PluginSchedule {
  /** 同一插件内唯一，用于去重与日志。 */
  name: string;
  /** 5 段 cron：分 时 日 月 周。 */
  cron: string;
  /** 到点要干的事；抛错会被框架吞掉并记日志，不影响其它任务。 */
  run: (ctx: PluginContext) => void | Promise<void>;
}

/**
 * 调度器需要的插件形状。
 *
 * 这里刻意用结构类型而不 import 插件的 LoadedPlugin：
 * 调度器只关心「有没有声明、能不能调」，多一个字段就该能接进来
 * （测试里造个假对象也比造一整个 LoadedPlugin 省事）。
 */
export interface ScheduleHost {
  id: string;
  enabled: boolean;
  ctx: PluginContext;
  hooks: {
    plugin_schedules?: (ctx: PluginContext) => PluginSchedule[] | undefined;
  };
}

export interface PluginSchedulerOptions {
  getHosts: () => ScheduleHost[];
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  /** tick 间隔，默认 15 秒。 */
  tickMs?: number;
}

const DEFAULT_TICK_MS = 15_000;

export class PluginScheduler {
  private readonly opts: PluginSchedulerOptions;
  private timer?: NodeJS.Timeout;
  private stopped = true;

  /** 「插件::任务」→ 已经触发过的分钟键，防止同一分钟重复跑。 */
  private readonly fired = new Map<string, string>();
  /** 正在跑的任务键：上一轮还没结束就不再叠一次。 */
  private readonly running = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  /** 已经报过的错，避免每分钟刷同一条日志。 */
  private readonly warned = new Set<string>();

  constructor(opts: PluginSchedulerOptions) {
    this.opts = opts;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tickMs = this.opts.tickMs ?? DEFAULT_TICK_MS;
    this.timer = setInterval(() => {
      void this.tick();
    }, tickMs);
    // unref：只剩定时器时进程能退出（关框架时不该被它拖住）
    this.timer.unref?.();
    this.opts.log.info(`定时任务调度已启动：每 ${Math.round(tickMs / 1000)} 秒对一次表`);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.stopped = true;
  }

  async drain(timeoutMs = PLUGIN_HOOK_TIMEOUT_MS): Promise<boolean> {
    return !(await waitBounded(Promise.allSettled([...this.pending]), timeoutMs)).timedOut;
  }

  /** 当前声明了多少条任务（诊断 / 测试用）。 */
  describe(): Array<{ plugin: string; name: string; cron: string }> {
    const out: Array<{ plugin: string; name: string; cron: string }> = [];
    for (const host of this.opts.getHosts()) {
      if (!pluginAvailable(host) || typeof host.hooks?.plugin_schedules !== 'function') continue;
      let list: PluginSchedule[] = [];
      try {
        list = host.hooks.plugin_schedules(host.ctx) ?? [];
      } catch {
        continue;
      }
      for (const s of list) out.push({ plugin: host.id, name: s.name, cron: s.cron });
    }
    return out;
  }

  /**
   * 对一次表。
   *
   * 传 `now` 是为了测试能喂任意时间进来；生产由 setInterval 调用。
   */
  async tick(now: Date = new Date()): Promise<void> {
    const minuteKey =
      `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ` +
      `${now.getHours()}:${now.getMinutes()}`;

    // fired 只保留当前这一分钟：过期的键永远不会再被读到，留着只是涨内存
    if (this.fired.size > 500) this.fired.clear();

    for (const host of this.opts.getHosts()) {
      if (!pluginAvailable(host)) continue;
      if (typeof host.hooks?.plugin_schedules !== 'function') continue;

      let list: PluginSchedule[] = [];
      try {
        list = host.hooks.plugin_schedules(host.ctx) ?? [];
      } catch (e) {
        this.warnOnce(
          `${host.id}:plugin_schedules`,
          `${host.id} 声明定时任务时抛错：${(e as Error)?.message ?? e}`
        );
        continue;
      }

      for (const s of list) {
        const name = String(s?.name ?? '');
        const cron = String(s?.cron ?? '');
        if (!name || typeof s?.run !== 'function') {
          this.warnOnce(
            `${host.id}:bad`,
            `${host.id} 的定时任务声明不完整（缺 name 或 run），已跳过`
          );
          continue;
        }

        const matcher = parseCron(cron);
        if (!matcher) {
          this.warnOnce(
            `${host.id}:${name}:cron`,
            `${host.id} 的定时任务「${name}」cron 不合法：${cron}`
          );
          continue;
        }
        if (!matcher(now)) continue;

        const key = `${host.id}::${name}`;
        if (this.fired.get(key) === minuteKey) continue;
        this.fired.set(key, minuteKey);

        if (this.running.has(key)) {
          this.opts.log.warn(`${host.id} 的「${name}」上一轮还没跑完，这次跳过`);
          continue;
        }

        const pending = this.runOne(host, s, key);
        this.pending.add(pending);
        void pending.finally(() => this.pending.delete(pending));
      }
    }
  }

  private async runOne(host: ScheduleHost, schedule: PluginSchedule, key: string): Promise<void> {
    this.running.add(key);
    const started = Date.now();
    try {
      const raw = trackPluginWork(host, () => pluginAvailable(host) ? schedule.run(host.ctx) : undefined);
      const result = await waitBounded(raw);
      if (result.timedOut) this.opts.log.warn(`${host.id} 的「${schedule.name}」执行超时，仍保留运行锁直到任务结束`);
      await raw;
      this.opts.log.info(`${host.id} 的「${schedule.name}」执行完成（${Date.now() - started}ms）`);
    } catch (e) {
      this.opts.log.error(
        `${host.id} 的定时任务「${schedule.name}」失败：${(e as Error)?.message ?? e}`
      );
    } finally {
      this.running.delete(key);
    }
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.opts.log.warn(message);
  }
}
