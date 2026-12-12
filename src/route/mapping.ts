/**
 * 群号 ↔ group_openid 映射。
 *
 * ── 为什么需要这个东西 ──
 *
 * 官方接口所有消息路径都是 POST /v2/groups/{group_openid}/messages，
 * 只认 openid。但 OneBot 侧只知道群号。而平台**没有**「群号换 openid」的接口，
 * GROUP_ADD_ROBOT 事件也只给 openid 不给群号。
 *
 * 两条路各只有半个答案，所以只能同时观察两条流，靠「同一条消息」把两半拼起来。
 *
 * ── 配对原理 ──
 *
 * 同一个人在同一个群里发一句话，OneBot 和官方机器人会在几乎同一时刻各收到一份。
 * 内容和时间都对得上，就能确定「这个群号」和「那个 openid」是同一个群。
 *
 * ── 安全底线 ──
 *
 * 绝不猜。映射缺失时拒绝发送并告警。
 * 发错群比发不出去严重得多——消息进了别人的群，收不回来。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type {
  GroupLink,
  MappingEvidence,
  MappingTable,
  MappingSource,
  UnifiedMessage,
  Capability,
} from '../types/index.ts';
import { log } from '../core/log.ts';

/** 来源优先级，数字越大越可信。 */
const SOURCE_RANK: Record<MappingSource, number> = {
  manual: 3,
  pair: 2,
  'at-msg': 2,
};

/**
 * 判定配对歧义的时间容差（毫秒）。
 *
 * 两条候选的时间差小于这个值，就认为「快慢」只是巧合，无法据此选一个。
 * 取值依据：两条通道的正常时间差在几十毫秒量级，抖动也就一两百毫秒，
 * 所以 200ms 之内的差距不足以区分谁更像真的对端。
 */
const AMBIGUOUS_GAP_MS = 200;

/**
 * 内容归一化。
 *
 * 两侧拿到的文本不完全一样：
 * - OneBot 可能带 CQ 码或 @ 前缀
 * - 官方侧可能把 emoji 转成 [表情] 之类的占位
 *
 * 归一化要足够宽松以容忍这些差异，但也不能宽松到把不同消息认成同一条。
 */
export function normalizeText(input: string): string {
  let s = input;
  // CQ 码整个去掉
  s = s.replace(/\[CQ:[^\]]+\]/g, '');
  // @某人 前缀
  s = s.replace(/^@\S+\s+/, '');
  // 表情占位
  s = s.replace(/\[[^\]]{1,10}\]/g, '');
  // 全角转半角空白
  s = s.replace(/[\u3000\u00a0]/g, ' ');
  // 空白全删。
  //
  // 这里刻意不折叠成单空格：两侧对空白的处理本来就不一致
  // （官方会清理首尾与连续空白，OneBot 原样透传），
  // 只有全部删掉才能吸收这种差异。
  // 代价是纯英文短语会粘连，但配对还有「不同侧 + 时间窗口」两道闸，
  // 误配概率可以接受。
  s = s.replace(/\s+/g, '');
  return s.trim();
}

/** 内容指纹。归一化后取 SHA-1 前 16 位，够用且短。 */
export function contentHash(text: string): string {
  const normalized = normalizeText(text);
  // 归一化后为空 → 返回空串表示「没有可比对的文本」。
  //
  // 这一步是必需的：normalizeText 会把 [图片]/[表情] 这类占位符整个删掉，
  // 于是一条纯图片消息会归一化成空串。若照常算 sha1，空串的指纹是固定值
  // da39a3ee5e6b4b0d，所有纯图片/纯表情消息就共享同一个指纹，配对时会被
  // 互相认成同一条，把不相干的两个群绑到一起。发错群收不回来，所以宁可
  // 让这类消息不参与配对。
  if (!normalized) return '';
  return createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}

/** 待配对的一条记录。 */
interface Pending {
  origin: 'onebot' | 'official';
  /** 该侧已知的标识：OneBot 是 groupId，官方是 groupOpenid。 */
  key: string;
  hash: string;
  at: number;
  /** 发送者信息，用来做二次校验。 */
  userId?: string;
  userOpenid?: string;
  nickname?: string;
  /**
   * 这条消息是不是因为被 @ 才收到的（只有官方侧能判断）。
   *
   * 它是判定群档位的唯一凭据：收到 `GROUP_MESSAGE_CREATE` 说明这个群推全量；
   * 收到 `GROUP_AT_MESSAGE_CREATE` 说明只有被 @ 时才给。配对时靠它定 capability。
   */
  atOnly?: boolean;
}

export class MappingStore {
  private table: MappingTable;
  private readonly file: string;
  private readonly windowMs: number;
  private readonly queueSize: number;
  /**
   * 只读模式。
   *
   * 映射文件读不出来、又没能把原文件备份走时置为 true。
   * 此时任何写盘都可能覆盖掉我们读不到的真实数据，所以整轮运行都不写。
   * 内存里的映射照常可用（只是重启就没了），比静默毁掉数据强。
   */
  private readOnly = false;
  /** 只读模式的提示是否已经打过，避免刷屏。 */
  private readOnlyWarned = false;
  /** 两条独立队列，各自保持插入顺序。 */
  private pending: Pending[] = [];

  constructor(opts: { file: string; windowMs: number; queueSize: number }) {
    this.file = path.resolve(opts.file);
    this.windowMs = opts.windowMs;
    this.queueSize = opts.queueSize;
    this.table = this.read();
  }

  // ──────────── 持久化 ────────────

  private read(): MappingTable {
    if (!fs.existsSync(this.file)) {
      return { version: 1, groups: {}, users: {} };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as MappingTable;
      if (raw.version !== 1) {
        log.mapping.warn(`映射表版本不是 1，按 1 处理`, { version: raw.version });
      }
      return { version: 1, groups: raw.groups ?? {}, users: raw.users ?? {} };
    } catch (e) {
      // 读不出来时绝不能直接从空表接着跑。
      //
      // 原因：空表一旦被后续任何一次 upsert 触发 flush()，就会把空表写回原路径，
      // 一次读取故障（磁盘抖动、文件正在被别的进程写、手改过格式）就能把
      // 全部群映射永久清空——而映射重建需要两条通道同时抓到同一条消息，
      // 等于这些群从此发不出消息。
      //
      // 所以先把原文件改名保留证据，再以空表启动。数据没丢，人还能救回来。
      const keep = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, keep);
        log.mapping.error(`映射表读取失败，原文件已保留，从空表启动`, {
          error: (e as Error).message,
          preserved: keep,
        });
      } catch (re) {
        // 连改名都失败（文件被占用等），此时宁可只读不写，也不覆盖。
        this.readOnly = true;
        log.mapping.error(`映射表读取失败且无法备份原文件，本次运行禁止写盘`, {
          error: (e as Error).message,
          renameError: (re as Error).message,
        });
      }
      return { version: 1, groups: {}, users: {} };
    }
  }

  /**
   * 批量操作期间只标记脏，结束时统一写一次盘。
   *
   * 为什么需要：配对成功一次会同时写群映射和用户映射，两个 upsert 各自
   * 调 flush()，就是两次 writeFileSync + 两次 renameSync。消息是热路径，
   * 每条都写两次盘没必要——而且两次写盘之间崩了会留下只写了一半的状态。
   */
  private batchDepth = 0;
  private batchDirty = false;

  /** 把一组写入合并成一次落盘。嵌套调用安全。 */
  private batch<T>(fn: () => T): T {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.flush();
      }
    }
  }

  private flush(): void {
    // 批量期间只记账，等最外层结束时一次写清
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    if (this.readOnly) {
      // 读不到又备份不了的情况：宁可这次运行不持久化，也不覆盖真实数据。
      // 只提示一次，避免每条消息刷屏。
      if (!this.readOnlyWarned) {
        this.readOnlyWarned = true;
        log.mapping.warn(`只读模式下不写映射文件，本次运行的建议重启后重试`);
      }
      return;
    }
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    // 先写临时文件再改名，避免写一半崩了把表损坏
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.table, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  /** 当前是否因读取故障处于只读模式。 */
  get isReadOnly(): boolean {
    return this.readOnly;
  }

  // ──────────── 查询 ────────────

  /** 群号 → 映射。没有就是 undefined。 */
  byGroupId(groupId: string): GroupLink | undefined {
    return this.table.groups[groupId];
  }

  /** group_openid → 映射。这是反查，用于官方侧收到消息时找出群号。 */
  byOpenid(openid: string): GroupLink | undefined {
    for (const link of Object.values(this.table.groups)) {
      if (link.group_openid === openid) return link;
    }
    return undefined;
  }

  /** QQ 号 → 用户映射。 */
  userByQq(userId: string) {
    return this.table.users[userId];
  }

  /** user_openid → 用户映射。 */
  userByOpenid(openid: string) {
    for (const u of Object.values(this.table.users)) {
      if (u.user_openid === openid) return u;
    }
    return undefined;
  }

  /** 全部群映射，供诊断用。 */
  all(): GroupLink[] {
    return Object.values(this.table.groups);
  }

  // ──────────── 写入 ────────────

  /**
   * 写一条映射。
   *
   * 低优先级来源不能覆盖高优先级：手工标注过的群，自动配对改不动它。
   *
   * @returns 是否真的写入了（被拒绝时返回 false）
   */
  upsert(link: GroupLink): boolean {
    const existing = this.table.groups[link.group_id];

    if (existing) {
      const newRank = SOURCE_RANK[link.source];
      const oldRank = SOURCE_RANK[existing.source];
      if (newRank < oldRank) {
        log.mapping.warn(
          `拒绝覆盖：群 ${link.group_id} 已有 ${existing.source} 映射，${link.source} 优先级更低`
        );
        return false;
      }
      // 同优先级或更高，但也可能是 openid 变了（群被重建），按新的来
      if (existing.group_openid !== link.group_openid) {
        log.mapping.warn(`群 ${link.group_id} 的 openid 变更`, {
          from: existing.group_openid,
          to: link.group_openid,
        });
      }
    }

    this.table.groups[link.group_id] = { ...link, updatedAt: Date.now() };
    this.flush();
    log.mapping.info(`映射写入 群 ${link.group_id} ↔ ${link.group_openid}`, {
      source: link.source,
      capability: link.capability,
    });
    return true;
  }

  /** 记录群能力档位，不改 openid。 */
  setCapability(groupId: string, capability: Capability): boolean {
    const link = this.table.groups[groupId];
    if (!link) return false;
    if (link.capability === capability) return false;
    link.capability = capability;
    link.updatedAt = Date.now();
    this.flush();
    log.mapping.info(`群 ${groupId} 能力档位 → ${capability}`);
    return true;
  }

  /** 写用户映射。 */
  upsertUser(u: { user_id: string; user_openid: string; nickname?: string; source: MappingSource }): void {
    this.table.users[u.user_id] = { ...u, updatedAt: Date.now() };
    this.flush();
    log.mapping.info(`用户映射 ${u.user_id} ↔ ${u.user_openid}`);
  }

  // ──────────── 配对 ────────────

  /**
   * 喂一条消息进来，尝试配对。
   *
   * 两侧各自调用。命中时返回新建立的映射（首次配对才会有返回值）。
   *
   * 配对条件（全部满足）：
   * 1. 内容指纹相同
   * 2. 时间差在窗口内（默认 5 秒）
   * 3. 来自不同侧
   *
   * 对用户映射额外要求昵称不冲突——同一个人在不同群的昵称可能不同，
   * 但 QQ 号应该稳定，所以有昵称时用来加分，不作为硬条件。
   */
  feed(msg: UnifiedMessage): GroupLink | undefined {
    // 一次配对会同时写群映射与用户映射，包在 batch 里合并成一次落盘。
    return this.batch(() => this.feedInner(msg));
  }

  private feedInner(msg: UnifiedMessage): GroupLink | undefined {
    const hash = contentHash(msg.text);
    if (!hash) return undefined; // 空消息不参与配对

    const key = msg.origin === 'onebot' ? msg.groupId : msg.groupOpenid;
    if (!key) return undefined;

    const now = msg.receivedAt;
    const peerOrigin: 'onebot' | 'official' = msg.origin === 'onebot' ? 'official' : 'onebot';

    // 清理过期
    this.pending = this.pending.filter((p) => now - p.at <= this.windowMs);

    // 找对面那条。
    //
    // 不能简单地取「时间差最小」那一条：如果两条候选的到达时间几乎一样近，
    // 「最小」只是数组顺序带来的假象，等于在猜。而猜错的代价是把两个不相干
    // 的群绑在一起，之后发往 A 群的消息全进了 B 群——收不回来。
    //
    // 所以要先把候选都收齐，再判断最佳是否「足够独特」。
    const candidates: Array<{ p: Pending; delta: number }> = [];
    for (const p of this.pending) {
      if (p.origin !== peerOrigin) continue;
      if (p.hash !== hash) continue;
      const delta = Math.abs(p.at - now);
      if (delta > this.windowMs) continue;
      candidates.push({ p, delta });
    }
    candidates.sort((a, b) => a.delta - b.delta);

    let best: Pending | undefined;
    let bestDelta = Infinity;

    if (candidates.length > 0) {
      const top = candidates[0]!;

      // 只在「另一个候选属于**不同**的群/用户，而时间差又和最佳几乎一样近」
      // 时才算歧义。同一个 key 的重复候选（同侧重发）选谁都一样，不算歧义。
      const rival = candidates.find(
        (c) => c.p.key !== top.p.key && c.delta - top.delta < AMBIGUOUS_GAP_MS
      );

      if (rival) {
        // 有歧义就不配。这一条入队等下一次机会，同时留下证据。
        // 宁可这次不建映射，也不能绑错群。
        log.mapping.warn(`配对存在歧义，本次不建立映射`, {
          hash,
          best: { key: top.p.key, deltaMs: Math.round(top.delta) },
          rival: { key: rival.p.key, deltaMs: Math.round(rival.delta) },
          候选数: candidates.length,
        });
        this.enqueue({ origin: msg.origin, key, hash, at: now, userId: msg.userId, userOpenid: msg.userOpenid, nickname: msg.nickname, atOnly: msg.atOnly });
        return undefined;
      }

      best = top.p;
      bestDelta = top.delta;
    }

    if (!best) {
      // 没配上，自己入队等对面
      this.enqueue({ origin: msg.origin, key, hash, at: now, userId: msg.userId, userOpenid: msg.userOpenid, nickname: msg.nickname, atOnly: msg.atOnly });
      // 顺手学一下用户映射（单侧也能学，因为同一事件里 QQ 号和 openid 都在）
      return undefined;
    }

    // 配上了，从队列移除
    this.pending = this.pending.filter((p) => p !== best);

    const onebotSide = msg.origin === 'onebot' ? { key, userId: msg.userId, nickname: msg.nickname } : { key: best.key, userId: best.userId, nickname: best.nickname };
    const officialSide = msg.origin === 'official' ? { key, userOpenid: msg.userOpenid, nickname: msg.nickname } : { key: best.key, userOpenid: best.userOpenid, nickname: best.nickname };

    // 用户映射：两侧都可能是空的（如果对面那条是别的用户的消息，这里不做用户配对）
    if (onebotSide.userId && officialSide.userOpenid) {
      this.upsertUser({
        user_id: onebotSide.userId,
        user_openid: officialSide.userOpenid,
        nickname: officialSide.nickname ?? onebotSide.nickname,
        source: 'pair',
      });
    }

    // 群映射
    const groupId = msg.origin === 'onebot' ? key : best.key;
    const groupOpenid = msg.origin === 'official' ? key : best.key;

    // 档位只能由官方侧那条消息判定：它就是 @ 触发的话说明这个群只在被 @ 时
    // 推消息（L2），否则是推全量（L1）。这条消息本身是官方侧就直接读它，
    // 否则读配上的那条。原来这里写死 'L1'，@ 触发的群会被错标成全量档。
    const officialAtOnly = msg.origin === 'official' ? msg.atOnly : best.atOnly;
    const capability: Capability = officialAtOnly ? 'L2' : 'L1';

    // 已经有可靠映射就不覆盖，只更新证据
    const existing = this.table.groups[groupId];
    if (existing && existing.group_openid === groupOpenid && SOURCE_RANK[existing.source] >= SOURCE_RANK.pair) {
      existing.updatedAt = now;
      existing.evidence = { contentHash: hash, deltaMs: Math.round(bestDelta) };
      // 顺带修正档位。只升不降：收到全量消息是确凿证据，说明这个群确实推全量；
      // 而「没收到全量消息」可能只是当时没人说话，不能据此降档。
      if (capability === 'L1' && existing.capability === 'L2') {
        log.mapping.info(`群 ${groupId} 档位修正 L2 → L1（收到全量消息）`);
        existing.capability = 'L1';
      }
      this.flush();
      return undefined;
    }

    const evidence: MappingEvidence = { contentHash: hash, deltaMs: Math.round(bestDelta) };
    const link: GroupLink = {
      group_id: groupId,
      group_openid: groupOpenid,
      capability,
      source: 'pair',
      confidence: bestDelta < 1000 ? 'high' : 'medium',
      createdAt: now,
      updatedAt: now,
      evidence,
    };

    if (this.upsert(link)) return link;
    return undefined;
  }

  private enqueue(p: Pending): void {
    this.pending.push(p);
    if (this.pending.length > this.queueSize) {
      this.pending.splice(0, this.pending.length - this.queueSize);
    }
  }

  /**
   * 生成 @ 探针用的 nonce。
   *
   * 为什么需要：L2 群只推 @ 消息，发普通消息探测不到。所以要在群里
   * @ 机器人一次并带一个随机串，官方侧收到含同一串的消息就能配对。
   */
  static makeNonce(): string {
    const r = Math.random().toString(36).slice(2, 8);
    return `__hb_${r}__`;
  }

  /** 诊断：当前待配对队列的状态。 */
  pendingStat(): { count: number; oldestMs: number } {
    if (!this.pending.length) return { count: 0, oldestMs: 0 };
    const oldest = Math.min(...this.pending.map((p) => p.at));
    return { count: this.pending.length, oldestMs: Date.now() - oldest };
  }
}
