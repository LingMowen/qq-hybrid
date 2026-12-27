/**
 * 框架核心：把两路接收、映射、发送接起来。
 *
 * 数据流：
 *
 *   OneBot ──┐
 *            ├──▶ 归一化 ──▶ mapping.feed() 观测候选 ──▶ 人工 confirmMapping 落盘
 *   官方  ───┘                │
 *                             ▼
 *                        路由决策 ──▶ 发送（查 openid）
 *
 * 群映射须由操作人员核对并显式确认，消息观测只提供候选。
 */

import type {
  Config,
  UnifiedMessage,
  UnifiedNotice,
  UnifiedRequest,
  UnifiedInteraction,
} from '../types/index.ts';
import { log } from './log.ts';
import { writeJsonAtomic } from './atomic-json.ts';
import { TokenManager } from './token.ts';
import { MappingStore, type ConfirmGroupInput } from '../route/mapping.ts';
import { GroupAccess, guardGroupActions } from '../route/group-access.ts';
import { OneBotReceiver } from '../recv/onebot.ts';
import { OfficialReceiver } from '../recv/official.ts';
import { OfficialSender } from '../send/official.ts';
import { MessageDispatcher } from '../send/dispatch.ts';
import { OneBotAccount } from '../send/account.ts';
import { EchoSuppressor } from './echo.ts';
import { DualPathDedup } from './dedup.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  createContext,
  type PluginContext,
  type PluginConfigItem,
  type PluginRegistry,
  type SetPluginConfigResult,
} from '../plugin/context.ts';
import { createModeration } from '../plugin/moderation.ts';
import { PluginHotReloader } from '../plugin/hot-reload.ts';
import { PluginScheduler } from '../plugin/scheduler.ts';
import {
  discoverPluginDirs,
  dispatchEvent,
  dispatchMessage,
  loadPlugin,
  unloadAll,
  pausePlugin,
  pluginAvailable,
  pluginHookBlocksReload,
  runPluginHook,
  waitBounded,
  readPluginSettings,
  runPluginCommand,
  type LoadedPlugin,
} from '../plugin/loader.ts';

function configItemError(item: PluginConfigItem, value: unknown): string | undefined {
  if (value === null) return;
  switch (item.type) {
    case 'boolean':
    case 'string':
      if (typeof value !== item.type) return `类型必须为 ${item.type}`;
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return '必须是有限数字';
      if (item.min !== undefined && value < item.min) return `不能小于 ${item.min}`;
      if (item.max !== undefined && value > item.max) return `不能大于 ${item.max}`;
      return;
    case 'select':
    case 'multi-select': {
      if (item.type === 'multi-select' && !Array.isArray(value)) return '多选值必须为数组';
      const values = item.type === 'select' ? [value] : value as unknown[];
      if (values.some(v => (typeof v !== 'string' && (typeof v !== 'number' || !Number.isFinite(v)))
        || (item.options && !item.options.some(option => option.value === v)))) {
        return '含有无效选项';
      }
    }
  }
}

export class HybridCore {
  readonly tokens: TokenManager;
  readonly mapping: MappingStore;
  private readonly groupAccess: GroupAccess;
  readonly onebot: OneBotReceiver;
  readonly official: OfficialReceiver;
  readonly sender: OfficialSender;
  /**
   * 带自动回退的发送入口。
   *
   * 与 `sender` 的区别：官方通道发不出去（额度耗尽、无主动消息权限）时，
   * 会改用 QQ 号（OneBot）把消息发出去。插件里应该优先用这个。
   */
  readonly dispatcher: MessageDispatcher;
  /**
   * 账号操作端。
   *
   * 走的是接收端那条真实账号的连接——官方机器人没有审核、踢人、
   * 禁言这些接口，这些动作只能由登录中的 QQ 账号执行。
   */
  readonly account: OneBotAccount;
  /** 回声抑制：记住自己发出去的话，避免从接收端绕回来再触发一次。 */
  private readonly echo: EchoSuppressor;
  private readonly dedup: DualPathDedup;
  /**
   * 每个群最近一条**官方腿**群消息的 msg_id。
   *
   * 同一句 @ 两条腿各来一次：OneBot 副本先到就被插件处理了，官方副本随后
   * 被双路去重直接丢掉——可它身上的 msg_id 恰恰是唯一的被动回复锚点。
   * 锚点丢了，回复只能按主动消息发，在关掉主动发言的群里一律 40034105。
   */
  private readonly officialAnchor = new Map<string, { id: string; senderKey: string; at: number }>();

  private readonly cfg: Config;
  private started = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private stopRequested = false;
  private lifecycleGeneration = 0;
  /** 已加载的插件，分发按优先级，同级沿用加载顺序。 */
  private plugins: LoadedPlugin[] = [];

  /**
   * 被用户停用的插件 id。
   *
   * 与 `config.json` 的 `plugin.disabled` 同步，但运行中以这份为准：
   * 启停是即时生效的，每次判断都去读文件既慢又可能读到半截写入。
   */
  private pluginDisabled: string[] = [];

  /** 插件热重载器。只有开着才创建，关掉就是 undefined。 */
  private hotReload?: PluginHotReloader;
  /** 框架级定时任务：插件声明 cron，这里到点叫它。 */
  private scheduler?: PluginScheduler;

  /**
   * config.json 里 `plugin.config` 那份对象。
   *
   * **必须与热重载器拿到的是同一个引用**：改配置后重载插件，读的就是它。
   * 各存一份副本的话，界面上改了、插件重载后还是旧值，且没有任何报错。
   */
  private pluginUserConfig: Record<string, unknown> = {};
  private pluginOverrides: Record<string, Record<string, unknown>> = {};
  private pluginConfigWrites = new Map<string, Promise<SetPluginConfigResult>>();

  /** config.json 的绝对路径。改配置要写回这里，否则重启就丢。 */
  private readonly configPath = path.resolve('config.json');
  /**
   * 每个插件的用户覆盖存在这里，一个插件一个文件。
   *
   * 和 config.json 分开的理由：config.json 是随仓库走的「绿色设置」，
   * 手写的、能拿出来对比的；这些是群里点按钮点出来的，随时会变。
   * 混在一起就再也分不清哪行是自己配的、哪行是点出来的；
   * 分开存还白得一个好处——想还原某个插件，删它那一个文件就行。
   */
  private readonly pluginSettingsDir = path.resolve('data', 'plugin-settings');

  /** 收到消息后的回调，供上层挂业务逻辑。 */
  private handlers: Array<(msg: UnifiedMessage) => void> = [];

  constructor(cfg: Config) {
    this.cfg = cfg;

    this.tokens = new TokenManager(cfg.official.appId, cfg.official.clientSecret);

    this.echo = new EchoSuppressor({ windowMs: 10_000, limit: 200 });
    this.dedup = new DualPathDedup({ windowMs: 1200, limit: 500 });

    this.mapping = new MappingStore({
      file: cfg.mapping.file,
      windowMs: cfg.mapping.pairWindowMs,
      queueSize: cfg.mapping.queueSize,
    });

    this.groupAccess = new GroupAccess(this.mapping, async (openid) => {
      const state = await this.sender.getBotState(openid);
      return state ? Boolean(state.memberOpenid) : undefined;
    });

    this.onebot = new OneBotReceiver({
      url: cfg.onebot.url,
      token: cfg.onebot.token,
      selfId: cfg.onebot.selfId,
      onMessage: (m) => this.onMessage(m),
      // 申请与通知只有接收端这条线才有：官方机器人那边根本没有这些事件
      onRequest: (req) => this.onRequest(req),
      onNotice: (n) => this.onNotice(n),
      onStatus: (s, d) => log.onebot.debug(`状态 ${s}`, d ?? ''),
      // 账号级状态：连接活着但账号被顶下线时，onStatus 察觉不到，只有这条能反映。
      // 上线用 info（正常事件），下线用 warn（需要人来看）。
      onAccountState: (st) => {
        const text = `账号 ${st.state}（${st.reason}）`;
        if (st.state === 'offline') log.onebot.warn(text);
        else log.onebot.info(text);
      },
    });

    // 必须排在上面的 this.onebot 之后：账号操作端把接收端的连接
    // 当成 action 通道用（审核、踢人、禁言都得借这个真实账号发）。
    this.account = new OneBotAccount(guardGroupActions(this.onebot, this.groupAccess), {
      allowSend: cfg.onebot?.allowSend ?? false,
    });

    this.official = new OfficialReceiver({
      tokens: this.tokens,
      intents: cfg.official.intents,
      onMessage: (m) => this.onMessage(m),
      // 官方侧的 notice 是平台事件（type + 原始 data），和 OneBot 归一化后的
      // UnifiedNotice 不是同一个东西，所以两个回调分开命名，避免混在一个方法里。
      onNotice: (t, d) => this.onOfficialNotice(t, d),
      onInteraction: (i) => this.onInteraction(i),
      onRequest: (r) => this.onOfficialRequest(r),
      onStatus: (s, d) => log.official.debug(`状态 ${s}`, d ?? ''),
    });

    this.sender = new OfficialSender({
      groupAllowed: (key) => this.groupAccess.allows(key),
      tokens: this.tokens,
      mapping: this.mapping,
      // 发出去就记一笔，避免它从接收端绕回来又被当成新指令
      onSent: (groupId, text) => this.echo.remember(groupId, text),
    });

    this.dispatcher = new MessageDispatcher({
      groupAllowed: (key) => this.groupAccess.allows(key),
      sender: this.sender,
      onebot: this.onebot,
      mapping: this.mapping,
      fallbackEnabled: cfg.fallback?.enabled ?? false,
      fallbackThreshold: cfg.fallback?.threshold ?? 1,
    groupPerMinute: cfg.send?.groupPerMinute ?? 10,
      dedupeSeconds: cfg.send?.dedupeSeconds ?? 60,
    });
  }

  /** 注册业务处理器。 */
  onMessage_(fn: (msg: UnifiedMessage) => void): void {
    this.handlers.push(fn);
  }

  start(): Promise<void> {
    if (this.stopping) return this.stopping.then(() => this.start());
    if (this.starting) {
      // stop 已有界返回、旧 connect 尚在结束时，重启不能误用旧的 start Promise。
      if (this.stopRequested) return this.starting.catch(() => {}).then(() => this.start());
      return this.starting;
    }
    if (this.started) return Promise.resolve();
    this.stopRequested = false;
    const generation = this.lifecycleGeneration = (this.lifecycleGeneration ?? 0) + 1;
    const current = () => !this.stopRequested && generation === this.lifecycleGeneration;
    const task = (async () => {
      try {
        log.core.info('启动双路接收');
        log.core.info(`已有映射 ${this.mapping.all().length} 个群`);
        await this.loadPlugins();
        if (!current()) return;
        this.onebot.connect();
        await this.official.connect();
        if (current()) this.started = true;
        else { this.onebot.close(); this.official.close(); }
      } catch (e) {
        this.started = false;
        if (!this.stopRequested) await this.shutdown();
        throw e;
      }
    })();
    this.starting = task;
    void task.then(() => { if (this.starting === task) this.starting = undefined; }, () => { if (this.starting === task) this.starting = undefined; });
    return task;
  }

  /**
   * 加载 plugins/ 下的所有插件。
   *
   * 一个插件坏掉只跳过它自己，不影响链路——插件是第三方代码，
   * 崩一个不该把整个接收发送停摆。
   */
  async loadPlugins(): Promise<void> {
    const generation = this.lifecycleGeneration;
    const current = () => !this.stopRequested && generation === this.lifecycleGeneration;
    const dir = this.cfg.plugin?.dir ?? 'plugins';
    const ids = discoverPluginDirs(dir);

    if (ids.length === 0) {
      log.core.info(`没有插件（${dir}/ 为空），只做通道`);
      return;
    }

    // 热重载与 setPluginConfig 都靠这一个对象，别复制。
    // 但也不能直接拿 config.json 那层当容器：用户点出来的覆盖要落到
    // data/plugin-settings/，所以这里先合成一份新的，之后所有写都落在它上面。
    const userConfig = this.mergeUserConfig(
      (this.cfg.plugin?.config ?? {}) as Record<string, unknown>
    );

    this.pluginUserConfig = userConfig;

    // 停用名单只从 config.json 来，不合并 data/ 下的覆盖：它描述的是
    // 「这台机器上哪些插件不干活」，跟着仓库走的配置文件才是它的家。
    this.pluginDisabled = [...((this.cfg.plugin?.disabled as string[] | undefined) ?? [])];

    // 抽成独立函数是为了热重载能复用同一份——两处各写一遍的话，
    // 热重载后的插件拿到的 ctx 会和首次加载时不是一套，排查时极难受。
    //
    // 注意这里收到的 `config` 已经是最终值：loadPlugin 内部做过
    // `{...manifest.defaults, ...userConfig[id]}`，不要再合一遍。
    // 给插件一张「插件注册表」：设置中心靠它列出所有插件、读写它们的配置。
    // 放在 core 里实现，插件只看到三个方法，不需要知道 plugins 数组长什么样。
    const registry: PluginRegistry = {
      list: () =>
        this.plugins.map((p) => ({
          id: p.id,
          name: p.manifest.displayName ?? p.manifest.plugin ?? p.manifest.name ?? p.id,
          displayName: p.manifest.displayName,
          version: p.manifest.version,
          description: p.manifest.description,
          enabled: p.enabled,
          config: { ...(p.ctx.config ?? {}) },
          defaults: { ...(p.manifest.defaults ?? {}) },
          // 插件自己声明的配置项说明；没声明就是 undefined，设置中心退回原始键名
          schema: p.hooks.plugin_config_schema,
        })),
      get: (id) => {
        const p = this.plugins.find((x) => x.id === id);
        return p ? { ...(p.ctx.config ?? {}) } : undefined;
      },
      set: (id, patch) => current() ? this.applyPluginConfig(id, patch) : Promise.resolve({ok: false, error: '当前插件运行代已停止'}),
      setEnabled: (id, enabled) => current() ? this.setPluginEnabled(id, enabled) : Promise.resolve({ok: false, error: '当前插件运行代已停止'}),
      settings: async (id, groupId) => {
        if (!current()) return undefined;
        const p = this.plugins.find(x => x.id === id);
        return p ? readPluginSettings(p, groupId) : undefined;
      },
      run: async (id, msg) => {
        if (!current()) return false;
        if (msg.kind === 'group' && !(await this.groupAccess.allows(msg.groupId ?? msg.groupOpenid ?? ''))) return false;
        if (!current()) return false;
        const p = this.plugins.find(x => x.id === id);
        return p ? runPluginCommand(p, msg) : false;
      },
    };

    const makeCtx = (name: string, config: Record<string, unknown>) =>
      createContext({
        groupAllowed: (key) => this.groupAccess.allows(key),
        name,
        mapping: this.mapping,
        registry,
        sender: this.sender,
        // 带自动回退的发送入口（官方优先，额度/权限问题换 QQ 号）
        dispatcher: this.dispatcher,
        // 插件里的审核/踢人/禁言都靠它落到接收端那个真实账号上
        account: this.account,
        // 群管通道：撤回/禁言/踢人。真实账号优先，官方机器人兜底。
        // 断线判定用 this.onebot.connected，而不是「配置里有 OneBot」——
        // 端口没监听时那条腿就是不在，跳过它能省一次必然失败的超时。
        moderation: createModeration({
          groupAllowed: (key) => this.groupAccess.allows(key),
          account: this.account,
          sender: this.sender,
          openidOf: (groupId) => this.mapping.byGroupId(groupId)?.group_openid,
          onebotOnline: () => this.onebot.connected,
        }),
        config,
        // 全局配置：插件判断「机器人管理员」时要用 config.admin 名单，
        // 插件自己那份 config 只有它自己的 defaults，看不到全局。
        appConfig: this.cfg as unknown as Record<string, unknown>,
        // 官方腿最近一条消息的 msg_id：OneBot 副本先跑插件时靠它走被动回复。
        // 超过 30 秒的不要——平台对被动回复时效也有限制，太旧必然报错。
        officialAnchorOf: (groupId: string) => {
          const a = this.officialAnchor.get(groupId);
          if (!a) return undefined;
          return Date.now() - a.at > 30_000 ? undefined : a;
        },
      });

    for (const id of ids) {
      const p = await loadPlugin(
        dir,
        id,
        makeCtx,
        (userConfig[id] as Record<string, unknown> | undefined) ?? {},
        this.pluginDisabled,
        current
      );
      if (p) this.plugins.push(p);
    }

    // 停用的也在这个数组里（只是 enabled=false，不参与分发），
    // 只报总数会让人以为停用没生效，所以把两个数都写出来。
    const onCount = this.plugins.filter((p) => p.enabled).length;
    const offIds = this.plugins.filter((p) => !p.enabled).map((p) => p.id);
    log.core.info(
      `插件加载完成，共 ${this.plugins.length} 个（启用 ${onCount}、停用 ${offIds.length}${offIds.length ? `：${offIds.join('、')}` : ''}）`
    );

    if (!current()) return;
    this.startHotReload(dir, makeCtx, userConfig);
    this.startScheduler();
  }

  /**
   * 启动定时任务调度。
   *
   * 只在 loadPlugins 之后起一次：插件列表是同一个数组引用，
   * 热重载增删的插件下一分钟就会被扫到，不用再通知这里。
   */
  private startScheduler(): void {
    this.scheduler ??= new PluginScheduler({
      getHosts: () => this.plugins,
      log: log.core,
    });
    this.scheduler.start();

    const declared = this.scheduler.describe();
    if (declared.length) {
      log.core.info(
        `定时任务 ${declared.length} 条：${declared.map((d) => `${d.plugin}/${d.name}(${d.cron})`).join('、')}`
      );
    }
  }

  /**
   * 启动插件热重载。
   *
   * 默认开——改插件不该付「断两条腿连接」的代价。要关就在 config.json 的
   * `plugin.hotReload` 写 false（生产环境想彻底固定代码时用）。
   */
  private startHotReload(
    dir: string,
    makeCtx: (name: string, defaults: Record<string, unknown>) => PluginContext,
    userConfig: Record<string, unknown>
  ): void {
    if (this.cfg.plugin?.hotReload === false) {
      log.core.info('插件热重载已关闭（config.plugin.hotReload=false）');
      return;
    }

    this.hotReload = new PluginHotReloader({
      root: dir,
      // 传的是同一个数组引用：热重载原地增删，分发侧立刻看到
      plugins: this.plugins,
      makeCtx,
      userConfig,
      // 读函数而不是快照：停用名单会在运行中变，重载时要拿到最新那份
      disabled: () => this.pluginDisabled,
      debounceMs: this.cfg.plugin?.hotReloadDebounceMs,
    });
    this.hotReload.start();
  }

  /** 已加载的插件列表（诊断用）。 */
  pluginList(): Array<{ id: string; name: string; enabled: boolean }> {
    return this.plugins.map((p) => ({
      id: p.id,
      name: p.manifest.displayName ?? p.manifest.plugin ?? p.id,
      enabled: p.enabled,
    }));
  }

  /**
   * 把两类用户设置合成一份。
   *
   *   ① config.json 的 `plugin.config` —— 手写的、随仓库走的**绿色设置**
   *   ② data/plugin-settings/<插件>.json —— 群里点按钮点出来的覆盖
   *
   * 同一个键以 ② 为准。② 的目录不存在就是「谁也没改过」，直接返回 ①。
   * 返回的是新建的普通对象：它会被热重载器当引用长期持有，
   * 不能是 config 里那层的引用，否则写盘会顺手改到内存里的配置。
   */
  private mergeUserConfig(fromConfig: Record<string, unknown>): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    this.pluginOverrides = {};
    for (const [id, v] of Object.entries(fromConfig)) {
      merged[id] = { ...((v as Record<string, unknown> | undefined) ?? {}) };
    }

    let names: string[];
    try {
      names = fs.readdirSync(this.pluginSettingsDir);
    } catch {
      return merged;
    }

    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      try {
        const raw = fs.readFileSync(path.join(this.pluginSettingsDir, name), 'utf8');
        const data = JSON.parse(raw) as unknown;
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
        this.pluginOverrides[id] = {...data as Record<string, unknown>};
        merged[id] = {
          ...((merged[id] as Record<string, unknown>) ?? {}),
          ...(data as Record<string, unknown>),
        };
      } catch (e) {
        // 一个插件的设置文件写坏了，不该让整个框架起不来
        log.core.warn(`读 ${name} 失败，已忽略`, { error: (e as Error).message });
      }
    }
    return merged;
  }

  /** 同一插件的设置按提交顺序处理，钩子内的调用先检查是否会互等。 */
  private async applyPluginConfig(id: string, patch: Record<string, unknown>): Promise<SetPluginConfigResult> {
    const notSaved = (reason: string) => ({ ok: false, reloaded: false, error: `配置未保存：${reason}` });
    const generation = this.lifecycleGeneration;
    const find = () => this.plugins.find(p => p.id === id);
    const canReload = () => {
      const target = find();
      return target !== undefined && !pluginHookBlocksReload(target);
    };
    if (this.hotReload && find() && !canReload()) return notSaved('当前插件钩子不能等待此重载');

    const writes = this.pluginConfigWrites ??= new Map();
    const task = (writes.get(id) ?? Promise.resolve()).then(async () => {
      if (this.stopRequested || generation !== this.lifecycleGeneration) return notSaved('当前插件运行代已停止');
      const target = find();
      if (!target) return notSaved(`没有这个插件：${id}`);

      const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
      if (!entries.length) return { ok: true, reloaded: false };

      const schema = target.hooks.plugin_config_schema;
      const overrides = { ...this.pluginOverrides?.[id] };
      for (const [key, value] of entries) {
        const item = Array.isArray(schema) ? schema.find(item => item.key === key) : undefined;
        const error = item && configItemError(item, value);
        if (error) return notSaved(`${key} ${error}`);
        if (value === null) delete overrides[key];
        else overrides[key] = value;
      }
      const config = { ...(this.cfg.plugin?.config?.[id] as Record<string, unknown> | undefined), ...overrides };
      const commit = () => {
        const file = path.join(this.pluginSettingsDir, `${id}.json`);
        if (Object.keys(overrides).length) {
          fs.mkdirSync(this.pluginSettingsDir, { recursive: true });
          writeJsonAtomic(file, overrides);
        } else if (fs.existsSync(file)) {
          fs.unlinkSync(file);
        }
        (this.pluginOverrides ??= {})[id] = overrides;
        this.pluginUserConfig[id] = config;
      };
      if (!this.hotReload) {
        commit();
        return { ok: true, reloaded: false };
      }
      const result = await this.hotReload.reloadOne(id, { config, commit, canReload });
      if (result.status !== 'applied') return notSaved(result.error ?? result.status);
      return { ok: true, reloaded: true };
    }).catch(e => notSaved((e as Error).message));
    writes.set(id, task);
    try {
      return await task;
    } finally {
      if (writes.get(id) === task) writes.delete(id);
    }
  }
  /**
   * 启用 / 停用某个插件。立即生效，并写回 config.json。
   *
   * 为什么不重启了事：停用一个插件不该把其它插件的内存状态一起清掉
   * （冷却表、违规计数、定时器、健康缓存都在内存里）。这里只翻转
   * `enabled`，分发侧三处（消息 / 事件 / 定时任务）都会跳过它，而模块
   * 仍留在内存中——再启用时不用重新 import，之前的状态还在。
   *
   * 写盘只动 `plugin.disabled` 这一个键，其余配置原样带回去。
   */
  async setPluginEnabled(id: string, enabled: boolean): Promise<SetPluginConfigResult> {
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return { ok: false, error: `没有这个插件：${id}` };

    const before = p.enabled;
    const beforeList = [...this.pluginDisabled];

    p.enabled = enabled;
    const next = new Set(this.pluginDisabled);
    if (enabled) next.delete(id);
    else next.add(id);
    this.pluginDisabled = [...next];

    try {
      const raw = fs.existsSync(this.configPath) ? fs.readFileSync(this.configPath, 'utf8') : '{}';
      const cfg = JSON.parse(raw) as Record<string, unknown>;
      const plugin = (cfg.plugin ?? {}) as Record<string, unknown>;
      plugin.disabled = this.pluginDisabled;
      cfg.plugin = plugin;
      writeJsonAtomic(this.configPath, cfg);
    } catch (e) {
      // 写不进去就当没改过：内存里也不该留下一个重启后就消失的状态
      p.enabled = before;
      this.pluginDisabled = beforeList;
      return { ok: false, error: `写 config.json 失败：${(e as Error).message}` };
    }

    log.core.info(`已${enabled ? '启用' : '停用'}插件 ${id}`);
    return { ok: true, reloaded: false };
  }


  /**
   * 每条消息都喂给映射，尝试配对。
   *
   * 配对成功后打印一条醒目的日志——这是框架「学会」东西的时刻。
   */
  /**
   * 用映射表把官方侧的 openid 补成真实群号 / QQ 号。
   *
   * 为什么必须在插件之前补：
   * 插件只会写 `ctx.reply(msg, ...)`，而 reply 靠 `msg.groupId` 判断走群发；
   * 官方侧消息天生只有 group_openid，不补的话 groupId 是 undefined，
   * reply 会当成私聊处理，最后落到「不知道回给谁」直接失败。
   *
   * 只在缺字段时补，不覆盖已有值——OneBot 侧本来就带真实号，别动它。
   */
  /**
   * 按 config.admin 名单补一个管理员角色。
   *
   * **只在 QQ 号那条腿不在线时才用**：在线时真实角色查得到，名单是可能过期
   * 的猜测，不该盖过真值；而 NapCat 断了之后 `getGroupMemberInfo` 必然失败，
   * 不兜底的话连群主都进不了设置面板。
   */
  private fallbackAdminRole(openid?: string, userId?: string): 'admin' | undefined {
    // 可选链：单测里构造的 core 没有 OneBot 腿，直接读 .connected 会抛
    // 「Cannot read properties of undefined」。没有这条腿就等于离线，照常兜底。
    if (this.onebot?.connected) return undefined;
    // cfg 也可能没有：单测里 `Object.create(原型)` 造的实例只塞了 mapping。
    // 名单读不到就当没配，退回「不做兜底」，比抛异常合理。
    const qqs = Array.isArray(this.cfg?.admin?.qqs) ? this.cfg.admin.qqs.map(String) : [];
    const openids = Array.isArray(this.cfg?.admin?.openids)
      ? this.cfg.admin.openids.map(String)
      : [];
    if (openid && openids.includes(String(openid))) return 'admin';
    const qq = userId || (openid ? this.mapping.userByOpenid(String(openid))?.user_id : undefined);
    if (qq && qqs.includes(String(qq))) return 'admin';
    return undefined;
  }

  private resolveIdentifiers(msg: UnifiedMessage): void {
    if (!msg.groupId && msg.groupOpenid) {
      const link = this.mapping.byOpenid(msg.groupOpenid);
      if (link) msg.groupId = link.group_id;
    }
    if (!msg.userId && msg.userOpenid) {
      const u = this.mapping.userByOpenid(msg.userOpenid);
      if (u) msg.userId = u.user_id;
    }

    // 稳定标识：优先真实 QQ 号，拿不到就用 openid 顶着。
    //
    // OneBot 那条腿可能长时间不在线（被腾讯判验证失效下线），这期间官方腿
    // 只有 openid。插件若直接读 userId，黑名单/管理员判断/限流会全部落空，
    // 看起来像"配置没生效"。openid 是每人唯一且不变的独立标识，可以直接当
    // 标识用；等映射学会 openid ↔ QQ 号，senderKey 会自动变成真实 QQ 号。
    msg.senderKey = msg.userId ?? msg.userOpenid ?? '';
    msg.senderIsQq = Boolean(msg.userId);

    // 官方腿的事件不带群内角色；NapCat 不在线时用名单兜底，
    // 否则插件侧的管理员判断会全部落空，看起来像「配置没生效」。
    if (!msg.role) {
      const fallback = this.fallbackAdminRole(msg.userOpenid, msg.userId);
      if (fallback) msg.role = fallback;
    }
  }

  private onMessage(msg: UnifiedMessage): void {
    void this.processMessage(msg).catch((e) => log.core.error('消息处理失败', { error: (e as Error).message }));
  }

  private async processMessage(msg: UnifiedMessage): Promise<void> {
    if (this.stopRequested) return;
    if (msg.isSelf) return;
    const generation = this.lifecycleGeneration;
    if (msg.kind === 'group' && msg.origin === 'official' && msg.groupOpenid) {
      this.groupAccess.observe(msg.groupOpenid, true);
    }
    this.resolveIdentifiers(msg);

    // 官方副本先留个锚点：下面很可能被双路去重丢掉，但被动回复要它的 msg_id。
    if (msg.origin === 'official' && msg.kind === 'group' && msg.groupId && msg.id) {
      this.officialAnchor.set(msg.groupId, {
        id: msg.id,
        senderKey: String(msg.senderKey ?? ''),
        at: Date.now(),
      });
      if (this.officialAnchor.size > 500) {
        const first = this.officialAnchor.keys().next().value;
        if (first !== undefined) this.officialAnchor.delete(first);
      }
    }

    // 自己发出的回声不参与挑战观测。真人消息的跨通道去重留在 feed 之后。
    if (msg.origin === 'onebot' && this.echo.consume(msg.groupId, msg.text)) {
      log.core.debug(`〔回声〕忽略发送端刚发出的：${msg.text.slice(0, 30)}`);
      return;
    }

    this.mapping.feed(msg);
    {
      // 没配上对时也要留痕，否则看起来像「什么都没发生」。
      const p = this.mapping.pendingStat();

      // 官方事件可能仅有 openid，在群检查通过后仍可交给支持该标识的插件。
      if (msg.kind === 'group' && !msg.groupId) {
        log.core.info(
          `群 ${msg.groupOpenid ?? '?'} 还没有映射，依赖群号的功能不可用` +
            `（签发挑战、核对候选后需人工确认，当前观测 ${p.count} 条）：${msg.text.slice(0, 30)}`
        );
      } else {
        log.core.debug(
          `${msg.origin}${msg.isSelf ? '(自己)' : ''} ${msg.groupId ?? msg.groupOpenid ?? msg.userId ?? '?'}: ${msg.text.slice(0, 30)}` +
            ` | 待配对 ${p.count} 条`
        );
      }
    }

    // 按已确认映射补齐消息；业务门禁在去重之前，防止暂停群的副本吞掉官方指令。
    this.resolveIdentifiers(msg);
    if (msg.kind === 'group' && !(await this.groupAccess.allows(msg.groupId ?? msg.groupOpenid ?? ''))) return;
    if (this.stopRequested || generation !== this.lifecycleGeneration) return;

    // 双路去重：同一个人的一句话，两条通道各看到一次，插件只需处理一次。
    //
    // 这一步必须放在 feed() 之后：配对恰恰需要两条通道都看到同一条消息，
    // 提前去重会把配对证据删掉一半。
    if (
      this.dedup.isDuplicate(msg.origin, {
        // groupId 缺失时（官方侧这个群还没配对）用群 openid 兜底：
        // 两边指向的是同一个群，键值形状不同也不影响相互判重。
        groupId: msg.groupId ?? msg.groupOpenid,
        senderId: msg.userId ?? msg.userOpenid,
        text: msg.text,
      })
    ) {
      log.core.debug(`〔重复〕这条另一条通道已处理：${msg.text.slice(0, 30)}`);
      return;
    }

    // 先交给插件。某个插件返回 true 表示「这条我处理了」，后面的不再看。
    if (this.stopRequested) return;
    void dispatchMessage(this.plugins, msg).catch((e) =>
      log.core.error('插件分发失败', { error: (e as Error).message })
    );

    for (const fn of this.handlers) {
      try {
        fn(msg);
      } catch (e) {
        log.core.error('业务处理器抛错', { error: (e as Error).message });
      }
    }
  }

  /**
   * 官方侧的入群申请。
   *
   * 只有两件事要做：补上能反查的 QQ 号（如果这个 openid 已经配过对），
   * 然后原样交给插件。审批动作由插件决定——框架不该自己定规则。
   *
   * 注意：申请人是 openid，**很多群友从没发过言，映射里查不到**，
   * 所以 `userId` 常常是 undefined。这不是 bug。
   */
  private onOfficialRequest(req: UnifiedRequest): void {
    if (this.stopRequested) return;
    if (req.groupOpenid) this.groupAccess.observe(req.groupOpenid, true);
    if (req.memberOpenid) {
      const linked = this.mapping.userByOpenid(req.memberOpenid);
      if (linked) req.userId = String(linked.user_id);
    }
    if (req.groupOpenid) {
      const g = this.mapping.byOpenid(req.groupOpenid);
      if (g) req.groupId = String(g.group_id);
    }

    if (this.stopRequested) return;
    void dispatchEvent(this.plugins, { type: 'request', data: req }).catch((e) =>
      log.core.error('入群申请分发失败', { error: (e as Error).message })
    );
  }

  /**
   * 按钮点击。
   *
   * 顺序不能换：**先回执，再分发**。
   * 官方只给 3 秒，插件里有网络请求或者人工确认就一定超时；
   * 先 ack 掉，用户那边按钮立刻变正常，之后慢慢处理。
   */
  private onInteraction(it: UnifiedInteraction): void {
    if (this.stopRequested) return;
    // 只有按钮(11)和快捷菜单(12)需要回执。以前是无条件 PUT，
    // 消息反馈、授权这些事件也被回执了——平台会当成无效请求。
    if (it.needsAck) {
      void this.sender
        .ackInteraction(it.interactionId)
        .then((r) => {
          if (!r.ok) log.core.warn(`互动回执失败（type=${it.type}）：${r.error}`);
        })
        .catch((e) => log.core.warn(`互动回执异常：${(e as Error).message}`));
    }

    log.core.info(
      `互动 type=${it.type}` +
        (it.resolved.buttonData ? ` data=${it.resolved.buttonData}` : '') +
        (it.resolved.feedbackOpt ? ` feedback=${it.resolved.feedbackOpt}` : '') +
        (it.groupOpenid ? ` 群=${it.groupOpenid.slice(0, 8)}…` : '') +
        (it.needsAck ? '' : '（无需回执）')
    );

    // 回执照常发送；旧按钮不能让已退群的群重新开业务。
    void this.processInteraction(it).catch((e) => log.core.error('互动处理失败', { error: (e as Error).message }));
  }

  private async processInteraction(it: UnifiedInteraction): Promise<void> {
    if (this.stopRequested) return;
    const generation = this.lifecycleGeneration;
    if (it.groupOpenid && !(await this.groupAccess.allows(it.groupOpenid))) return;
    // 互动事件同理：官方只给 openid，NapCat 不在线时按名单补角色，
    // 插件（设置中心）才认得出点按钮的人是不是管理员。
    if (!it.role) {
      const fallback = this.fallbackAdminRole(it.groupMemberOpenid ?? it.userOpenid);
      if (fallback) it.role = fallback;
      else if (!this.onebot.connected) {
        // 打出完整 openid：要把它抄进 config.admin.openids 就靠这一行，
        // 别再让人去翻 debug 日志。
        log.core.info(
          `互动来源未在管理员名单里：openid=${it.groupMemberOpenid ?? it.userOpenid ?? '无'}（NapCat 不在线，无法查群内角色）`
        );
      }
    }

    // 谁点的：以前只记到「哪个群点了哪个按钮」，事后完全查不出是谁点的。
    // openid 能对上 QQ 号就显示号码和昵称；对不上就露前 8 位，至少能进 config.admin。
    // 放在这里而不是上面：role 刚刚才补齐，早打就只有 openid 没有角色。
    const who = it.groupMemberOpenid ?? it.userOpenid;
    if (who) {
      const mapped = this.mapping.userByOpenid(who);
      const label = mapped
        ? `${mapped.user_id}${mapped.nickname ? `(${mapped.nickname})` : ''}`
        : `${who.slice(0, 8)}…`;
      log.core.info(
        `互动点击者 ${label} 角色=${it.role ?? '未知'}` +
          (it.resolved.buttonData ? ` 按钮=${it.resolved.buttonData}` : '') +
          (it.groupOpenid ? ` 群=${it.groupOpenid.slice(0, 8)}…` : '')
      );
    }

    // 回执发出后立刻把事件交给插件，不 await
    if (this.stopRequested || generation !== this.lifecycleGeneration) return;
    void dispatchEvent(this.plugins, {
      type: 'interaction',
      data: it,
    }).catch((e) => log.core.error('互动事件分发失败', { error: (e as Error).message }));
  }

  /**
   * 收到一条申请（入群邀请 / 入群申请 / 好友申请）。
   *
   * 不 await：这些事件的来源是 OneBot 的推送，处理里往往要调 action
   * （同意申请还要再发一次请求），同步等下去会把接收链堵住。
   * 失败只记日志——一条申请处理失败不该影响后面的事件。
   */
  private onRequest(req: UnifiedRequest): void {
    if (req.groupId && req.flag) this.groupAccess.rememberRequest(req.flag, req.groupId);
    void this.processRequest(req).catch((e) => log.core.error('申请处理失败', { error: (e as Error).message }));
  }

  private async processRequest(req: UnifiedRequest): Promise<void> {
    if (this.stopRequested) return;
    const generation = this.lifecycleGeneration;
    if (req.kind !== 'friend' && !(await this.groupAccess.allows(req.groupId ?? req.groupOpenid ?? ''))) return;
    log.core.info(`收到申请 ${req.kind} 群=${req.groupId ?? '-'} 用户=${req.userId ?? '-'} 附言=${req.comment ?? ''}`);
    if (this.stopRequested || generation !== this.lifecycleGeneration) return;
    void dispatchEvent(this.plugins, { type: 'request', data: req }).catch((e) =>
      log.core.error('申请事件分发失败', { error: (e as Error).message })
    );
  }

  /**
   * 收到一条通知（进群、退群、禁言、撤回等）。
   *
   * 用 debug：通知的数量远多于申请，进出群高峰时 info 会把日志刷满。
   */
  private onNotice(n: UnifiedNotice): void {
    void this.processNotice(n).catch((e) => log.core.error('通知处理失败', { error: (e as Error).message }));
  }

  private async processNotice(n: UnifiedNotice): Promise<void> {
    if (this.stopRequested) return;
    const generation = this.lifecycleGeneration;
    if (n.groupId && !(await this.groupAccess.allows(n.groupId))) return;
    log.core.debug(`通知 ${n.kind}${n.subType ? '/' + n.subType : ''} 群=${n.groupId ?? '-'}`);
    if (this.stopRequested || generation !== this.lifecycleGeneration) return;
    void dispatchEvent(this.plugins, { type: 'notice', data: n }).catch((e) =>
      log.core.error('通知事件分发失败', { error: (e as Error).message })
    );
  }

  /**
   * 官方侧的平台通知（目前只关心机器人被拉进群）。
   *
   * 名字带 Official 是为了跟 OneBot 侧的 onNotice 区分：那个收的是归一化后的
   * UnifiedNotice，这个收的是官方事件类型 + 原始数据，两者不能共用一个方法。
   */
  private onOfficialNotice(type: string, data: unknown): void {
    const event = data as { group_openid?: string } | null;
    const openid = event?.group_openid;
    if (openid && (type === 'GROUP_ADD_ROBOT' || type === 'GROUP_MSG_RECEIVE')) {
      this.groupAccess.observe(openid, true);
    } else if (openid && type === 'GROUP_DEL_ROBOT') {
      this.groupAccess.observe(openid, false);
      log.core.info('机器人已退群，暂停该群全部业务', { group_openid: openid });
    }
    // GROUP_ADD_ROBOT 只给 openid 不给群号，光靠它建不了映射。
    // 但可以记下来作为线索：说明这个 openid 对应的群确实装了机器人。
    if (type === 'GROUP_ADD_ROBOT') {
      const d = data as { group_openid?: string; op_member_openid?: string; timestamp?: number };
      log.core.info('机器人被加入群（只知道 openid，群号映射需人工确认）', {
        group_openid: d.group_openid,
        by: d.op_member_openid,
      });
      const known = d.group_openid ? this.mapping.byOpenid(d.group_openid) : undefined;
      if (known) {
        log.core.info(`该 openid 已有映射：群 ${known.group_id}`);
      } else {
        log.core.warn(`该 openid 尚无已确认映射，请签发挑战并人工核对候选后确认`);
      }
    }
  }

  /** 只签发探针，由操作人员自行发到目标群；此方法不发送消息。 */
  issueMappingChallenge(groupId: string, ttlMs?: number) {
    return this.mapping.issueChallenge(groupId, ttlMs);
  }

  /** 候选只供操作人员核对，不能据此自动写入映射。 */
  pendingMappingChallenges() {
    return this.mapping.pendingChallenges();
  }

  /** 受信任的宿主/运维入口，调用者须先完成人工核对。 */
  confirmMapping(input: ConfirmGroupInput, options: { force?: boolean } = {}) {
    return this.mapping.confirmMapping(input, options);
  }

  /** 诊断：当前状态。 */
  status() {
    return {
      onebot: this.onebot.connected ? 'connected' : 'disconnected',
      official: this.official.ready ? 'ready' : 'not-ready',
      token: this.tokens.peek(),
      groups: this.mapping.all().map((g) => ({
        群号: g.group_id,
        openid: g.group_openid,
        档位: g.capability,
        来源: g.source,
      })),
      pending: this.mapping.pendingStat(),
      echo: this.echo.stat(),
      dedup: this.dedup.stat(),
    };
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopRequested = true;
    this.lifecycleGeneration = (this.lifecycleGeneration ?? 0) + 1;
    this.scheduler?.stop();
    this.hotReload?.stop();
    for (const p of this.plugins ?? []) pausePlugin(p);
    const task = (async () => {
      // start 的插件加载本身有截止时间；协议连接也只作有界等待。
      if (this.starting) await waitBounded(this.starting.catch(() => {}));
      const failed = await this.shutdown();
      if (failed.length) throw new Error(`插件清理未完成：${failed.join('、')}`);
    })();
    this.stopping = task;
    void task.then(() => { if (this.stopping === task) this.stopping = undefined; }, () => { if (this.stopping === task) this.stopping = undefined; });
    return task;
  }

  private async shutdown(): Promise<string[]> {
    this.scheduler?.stop();
    const reloader = this.hotReload;
    reloader?.stop();
    this.hotReload = undefined;
    for (const p of this.plugins ?? []) pausePlugin(p);
    await Promise.all([this.scheduler?.drain?.(), reloader?.drain?.()]);
    // 通道保留到插件收尾完成或等待截止；迟到代码仍保持隔离。
    const failed = await unloadAll(this.plugins ?? []);
    if (this.plugins) this.plugins.length = 0;
    log.core.info('关闭双路接收');
    this.onebot.close();
    this.official.close();
    this.started = false;
    return failed;
  }
}
