/**
 * 框架核心：把两路接收、映射、发送接起来。
 *
 * 数据流：
 *
 *   OneBot ──┐
 *            ├──▶ 归一化 ──▶ mapping.feed() ──▶ 配对成功就落盘
 *   官方  ───┘                │
 *                             ▼
 *                        路由决策 ──▶ 发送（查 openid）
 *
 * 当前阶段只做「学习映射」这一件事，不做业务转发——
 * 先确保映射能自动建立，这是后面所有功能的前提。
 */

import type {
  Config,
  UnifiedMessage,
  UnifiedNotice,
  UnifiedRequest,
  UnifiedInteraction,
} from '../types/index.ts';
import { log } from './log.ts';
import { TokenManager } from './token.ts';
import { MappingStore } from '../route/mapping.ts';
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
  type PluginRegistry,
  type SetPluginConfigResult,
} from '../plugin/context.ts';
import { PluginHotReloader } from '../plugin/hot-reload.ts';
import { PluginScheduler } from '../plugin/scheduler.ts';
import {
  discoverPluginDirs,
  dispatchEvent,
  dispatchMessage,
  loadPlugin,
  unloadAll,
  type LoadedPlugin,
} from '../plugin/loader.ts';

export class HybridCore {
  readonly tokens: TokenManager;
  readonly mapping: MappingStore;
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

  private readonly cfg: Config;
  private started = false;
  /** 已加载的插件，按加载顺序分发给消息。 */
  private plugins: LoadedPlugin[] = [];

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

  /** config.json 的绝对路径。改配置要写回这里，否则重启就丢。 */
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
    this.account = new OneBotAccount(this.onebot);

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
      tokens: this.tokens,
      mapping: this.mapping,
      // 发出去就记一笔，避免它从接收端绕回来又被当成新指令
      onSent: (groupId, text) => this.echo.remember(groupId, text),
    });

    this.dispatcher = new MessageDispatcher({
      sender: this.sender,
      onebot: this.onebot,
      mapping: this.mapping,
      fallbackEnabled: cfg.fallback?.enabled ?? true,
      fallbackThreshold: cfg.fallback?.threshold ?? 1,
    });
  }

  /** 注册业务处理器。 */
  onMessage_(fn: (msg: UnifiedMessage) => void): void {
    this.handlers.push(fn);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    log.core.info('启动双路接收');
    log.core.info(`已有映射 ${this.mapping.all().length} 个群`);

    await this.loadPlugins();

    this.onebot.connect();
    await this.official.connect();
  }

  /**
   * 加载 plugins/ 下的所有插件。
   *
   * 一个插件坏掉只跳过它自己，不影响链路——插件是第三方代码，
   * 崩一个不该把整个接收发送停摆。
   */
  async loadPlugins(): Promise<void> {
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
      set: (id, patch) => this.applyPluginConfig(id, patch),
      settings: async (id, groupId) => {
        const p = this.plugins.find((x) => x.id === id);
        const fn = p?.hooks.plugin_settings;
        if (!p || !fn) return undefined;
        try {
          return (await fn(p.ctx, groupId)) ?? undefined;
        } catch (e) {
          // 一个插件的面板画不出来，不该拖累整个设置中心
          log.core.error(`${id}: plugin_settings 抛错`, { error: (e as Error).message });
          return undefined;
        }
      },
      run: async (id, msg) => {
        const p = this.plugins.find((x) => x.id === id);
        const fn = p?.hooks.plugin_onmessage;
        if (!p || !fn) return false;
        return (await fn(p.ctx, msg)) === true;
      },
    };

    const makeCtx = (name: string, config: Record<string, unknown>) =>
      createContext({
        name,
        mapping: this.mapping,
        registry,
        sender: this.sender,
        // 带自动回退的发送入口（官方优先，额度/权限问题换 QQ 号）
        dispatcher: this.dispatcher,
        // 插件里的审核/踢人/禁言都靠它落到接收端那个真实账号上
        account: this.account,
        config,
      });

    for (const id of ids) {
      const p = await loadPlugin(
        dir,
        id,
        makeCtx,
        (userConfig[id] as Record<string, unknown> | undefined) ?? {}
      );
      if (p) this.plugins.push(p);
    }

    log.core.info(`插件加载完成，共 ${this.plugins.length} 个`);

    this.pluginUserConfig = userConfig;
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
    if (this.scheduler) return;
    this.scheduler = new PluginScheduler({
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

  /**
   * 改某个插件的配置并让它立刻生效。
   *
   * 三件事按顺序做，任何一步失败都如实返回，不做「部分成功也报 ok」：
   *   ① 写 data/plugin-settings/<id>.json（只放这个插件被改过的键）
   *   ② 同步内存里那份 `pluginUserConfig[id]`——热重载读的是内存，不是磁盘
   *   ③ 只重载这一个插件
   *
   * **不写 config.json**：那份是随仓库走的绿色设置，被点按钮改过之后就再也
   * 分不清「我配的」和「点出来的」了。
   *
   * patch 里值为 `null` 表示删掉这一项（交回绿色设置 / plugin.json 的默认值）。
   */
  private async applyPluginConfig(
    id: string,
    patch: Record<string, unknown>
  ): Promise<SetPluginConfigResult> {
    const target = this.plugins.find((p) => p.id === id);
    if (!target) return { ok: false, error: `没有这个插件：${id}` };

    // undefined 不算指令（免得把「没传」当成「设成 undefined」写进盘）
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) clean[k] = v;
    }
    if (Object.keys(clean).length === 0) return { ok: true, reloaded: false };

    const mem = { ...((this.pluginUserConfig[id] as Record<string, unknown> | undefined) ?? {}) };
    for (const [k, v] of Object.entries(clean)) {
      if (v === null) delete mem[k];
      else mem[k] = v;
    }

    try {
      fs.mkdirSync(this.pluginSettingsDir, { recursive: true });
      const file = path.join(this.pluginSettingsDir, `${id}.json`);
      if (Object.keys(mem).length === 0) {
        // 改回默认就该把文件删掉：留一份 `{}` 会让人以为这里定过什么
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } else {
        fs.writeFileSync(file, JSON.stringify(mem, null, 2) + '\n', 'utf8');
      }
    } catch (e) {
      return { ok: false, error: `写设置文件失败：${(e as Error).message}` };
    }

    this.pluginUserConfig[id] = mem;

    if (!this.hotReload) return { ok: true, reloaded: false };

    try {
      await this.hotReload.reloadOne(id);
      return { ok: true, reloaded: true };
    } catch (e) {
      return {
        ok: true,
        reloaded: false,
        error: `配置已保存，但重载失败：${(e as Error).message}`,
      };
    }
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
  }

  private onMessage(msg: UnifiedMessage): void {
    this.resolveIdentifiers(msg);

    // 回声必须在配对之前挡掉。
    //
    // 官方机器人在群里发一句话之后，OneBot 那条腿会把同一句话再看一遍。
    // 如果这份副本进了配对池，它同时满足配对的两个条件——「和某条待配对
    // 消息内容相同」+「来自不同侧」+「时间差在窗口内」——于是会建出一条
    // 错误的映射（拿发送端机器人的动作去对应某个真实群），而且没人会发现，
    // 因为映射建成功时只会打一条「★ 新映射」。
    //
    // 注意和下面 dedup 的区别：dedup 是「同一个真人两条通道各看到一次」，
    // 那个必须留在 feed() 之后，否则会把配对证据删掉一半。回声不是证据，
    // 它是我们自己制造的噪音。
    if (msg.origin === 'onebot' && this.echo.consume(msg.groupId, msg.text)) {
      log.core.debug(`〔回声〕忽略发送端刚发出的：${msg.text.slice(0, 30)}`);
      return;
    }

    const learned = this.mapping.feed(msg);
    if (learned) {
      log.core.info('★ 新映射', {
        群号: learned.group_id,
        开openid: learned.group_openid,
        档位: learned.capability,
        证据: learned.evidence,
      });
    } else {
      // 没配上对时也要留痕，否则看起来像「什么都没发生」。
      const p = this.mapping.pendingStat();

      // 群消息却没有 groupId：说明这个群还没有映射，官方腿只给了 openid。
      // 这种情况下所有插件第一行 `if (!msg.groupId) return false` 就会跳过，
      // 用户看到的只是「发指令毫无反应」，而 info 级别查不到任何线索。
      // 所以这一种必须打 info：它是「指令没反应」最常见的真实原因。
      if (msg.kind === 'group' && !msg.groupId) {
        log.core.info(
          `群 ${msg.groupOpenid ?? '?'} 还没有映射，本条不会进插件` +
            `（让两条通道同时看到一句话即可自动配对，当前待配对 ${p.count} 条）：${msg.text.slice(0, 30)}`
        );
      } else {
        log.core.debug(
          `${msg.origin}${msg.isSelf ? '(自己)' : ''} ${msg.groupId ?? msg.groupOpenid ?? msg.userId ?? '?'}: ${msg.text.slice(0, 30)}` +
            ` | 待配对 ${p.count} 条`
        );
      }
    }

    // 双路去重：同一个人的一句话，两条通道各看到一次，插件只需处理一次。
    //
    // 这一步必须放在 feed() 之后：配对恰恰需要两条通道都看到同一条消息，
    // 提前去重会把配对证据删掉一半。
    if (
      this.dedup.isDuplicate(msg.origin, {
        groupId: msg.groupId,
        senderId: msg.userId ?? msg.userOpenid,
        text: msg.text,
      })
    ) {
      log.core.debug(`〔重复〕这条另一条通道已处理：${msg.text.slice(0, 30)}`);
      return;
    }

    // 先交给插件。某个插件返回 true 表示「这条我处理了」，后面的不再看。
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
    if (req.memberOpenid) {
      const linked = this.mapping.userByOpenid(req.memberOpenid);
      if (linked) req.userId = String(linked.user_id);
    }
    if (req.groupOpenid) {
      const g = this.mapping.byOpenid(req.groupOpenid);
      if (g) req.groupId = String(g.group_id);
    }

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

    // 回执发出后立刻把事件交给插件，不 await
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
    log.core.info(`收到申请 ${req.kind} 群=${req.groupId ?? '-'} 用户=${req.userId ?? '-'} 附言=${req.comment ?? ''}`);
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
    log.core.debug(`通知 ${n.kind}${n.subType ? '/' + n.subType : ''} 群=${n.groupId ?? '-'}`);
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
    // GROUP_ADD_ROBOT 只给 openid 不给群号，光靠它建不了映射。
    // 但可以记下来作为线索：说明这个 openid 对应的群确实装了机器人。
    if (type === 'GROUP_ADD_ROBOT') {
      const d = data as { group_openid?: string; op_member_openid?: string; timestamp?: number };
      log.core.info('机器人被加入群（只知道 openid，等群消息来配对）', {
        group_openid: d.group_openid,
        by: d.op_member_openid,
      });
      const known = d.group_openid ? this.mapping.byOpenid(d.group_openid) : undefined;
      if (known) {
        log.core.info(`该 openid 已有映射：群 ${known.group_id}`);
      } else {
        log.core.warn(`该 openid 尚未配对，等群里有人说一句话就能自动学会`);
      }
    }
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

  async stop(): Promise<void> {
    this.scheduler?.stop();
    // 先停热重载，再卸插件。顺序不能反：卸载过程中若有文件变动事件，
    // 热重载会把刚卸掉的插件重新装回来，进程就退不干净了。
    this.hotReload?.stop();
    this.hotReload = undefined;

    log.core.info('关闭双路接收');
    this.onebot.close();
    this.official.close();

    // 先让插件收尾再断开：有些插件要在 exit 之前把状态落盘，
    // 等通道关了再调，它们想发个「我要下线了」都发不出去。
    if (this.plugins.length > 0) {
      log.core.info(`卸载插件 ${this.plugins.length} 个`);
      await unloadAll(this.plugins);
      this.plugins.length = 0;
    }

    this.started = false;
  }
}
