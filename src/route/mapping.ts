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
 * ── 配对原理（2026-12-13 收紧）──
 *
 * 旧做法是「两路收到同一段文本、时间差在窗口内 → 认定同一个群」。它有一个
 * 无法靠调参解决的漏洞：**不同群也可以在同一秒发出同一句话**（「1」「签到」
 * 「？」这类尤其常见）。那时两条候选都是真的，只是分属两个群；谁先到就绑谁，
 * 等于在猜。猜错的代价是消息进别人的群，收不回来。
 *
 * 所以现在：**纯文本相同只记为「候选」，不再建立绑定**。首次绑定必须满足
 * 下面之一——
 *
 *   1. 随机挑战（`issueChallenge` → 操作者把 nonce 发进目标群 →
 *      官方侧收到同一串 nonce）。nonce 是一次性随机串，只有发进那个群才会
 *      从那个群的官方通道回来，两个群撞上同一串的概率可以忽略。
 *   2. 显式确认（`confirmGroup`，人工标注/运维工具调用），记为 manual 档。
 *
 * 文本候选仍然保留，但只用于诊断：同文冲突时打一条 warn，提示运维改用挑战。
 *
 * ── 安全底线 ──
 *
 * 绝不猜。映射缺失时拒绝发送并告警。
 * 发错群比发不出去严重得多——消息进了别人的群，收不回来。
 *
 * ── 唯一性 ──
 *
 * 群号和 openid 是 1:1；QQ 号和 user_openid 也是 1:1。两个方向都做冲突拒绝，
 * 不允许「同一个 openid 挂两个群/两个人」。冲突时按来源优先级
 * manual > pair/at-msg 判决，低优先级一律拒绝覆盖。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type {
  Confidence,
  GroupLink,
  MappingEvidence,
  MappingSource,
  MappingTable,
  UnifiedMessage,
  UserLink,
  Capability,
} from '../types/index.ts';
import { log } from '../core/log.ts';
import { writeJsonAtomic } from '../core/atomic-json.ts';

/** 来源优先级，数字越大越可信。 */
const SOURCE_RANK: Record<MappingSource, number> = {
  manual: 3,
  pair: 2,
  'at-msg': 2,
};

/**
 * 判定「同文冲突」的时间容差（毫秒）。
 *
 * 两条候选的时间差小于这个值，就认为「快慢」只是巧合。
 * 注意：这个值现在只用于**诊断日志**（提示运维有撞文风险），不再用于选谁。
 * 取值依据：两条通道的正常时间差在几十毫秒量级，抖动也就一两百毫秒。
 */
const AMBIGUOUS_GAP_MS = 200;

/** 挑战默认有效期。够操作者复制一条消息发进群，又不至于长期挂着一个可用 nonce。 */
const CHALLENGE_TTL_MS = 120_000;
/**
 * 候选被官方侧认领后，还要留多久。
 *
 * 候选本身不改路由，但要让运维有时间去看、去确认，所以比挑战的存活时间放长。
 * 30 分钟：够一个人处理完手头的事再回来点确认，又不至于让过期的候选长期误导。
 */
const CANDIDATE_HOLD_MS = 30 * 60_000;

/** 同时挂着的挑战上限。防止反复调用 issueChallenge 撑爆内存。 */
const MAX_CHALLENGES = 32;

const CAPABILITIES: readonly Capability[] = ['L1', 'L2', 'L3'];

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

/** 待配对的一条记录。现在只用于诊断，不再用于建立绑定。 */
interface Pending {
  origin: 'onebot' | 'official';
  /** 该侧已知的标识：OneBot 是 groupId，官方是 groupOpenid。 */
  key: string;
  hash: string;
  at: number;
  /** 发送者信息，便于排查。 */
  userId?: string;
  userOpenid?: string;
  nickname?: string;
  /**
   * 这条消息是不是因为被 @ 才收到的（只有官方侧能判断）。
   *
   * 它是判定群档位的唯一凭据：收到 `GROUP_MESSAGE_CREATE` 说明这个群推全量；
   * 收到 `GROUP_AT_MESSAGE_CREATE` 说明只有被 @ 时才给。挑战配对时靠它定 capability。
   */
  atOnly?: boolean;
}

/**
 * 官方侧对某个挑战串的认领。
 *
 * 这**不是**映射，只是一份待确认的提案：它说明「这串 nonce 在 openid 为 X 的群里
 * 被官方侧收到了」。nonce 是一段普通文本，任何人都能复制到别的群，所以
 * 「X 就是目标群号对应的那个群」这件事始终需要人拍板 —— 由 `confirmMapping()` 落定。
 */
export interface ChallengeCandidate {
  nonce: string;
  /** 挑战指定的目标群号（运维自己填的，尚未证实）。 */
  group_id: string;
  /** 官方侧实际上报的 group_openid（官方给的真值，但不知属于哪个群号）。 */
  group_openid: string;
  /** 由官方侧 atOnly 推出：不是 @ 才给 → L1；只有 @ 才给 → L2。 */
  capability: Capability;
  /** 官方侧认领的时刻。 */
  at: number;
  /** 认领时 OneBot 侧是否已在目标群看到过这串（是 → 证据更强）。 */
  seen_onebot: boolean;
  /**
   * 认领时是否已有反证：这串在**别的群**被 OneBot 侧看到过。
   *
   * 有值就说明这串文本被转发过，候选极可能是错的，人看的时候要先怀疑它。
   */
  seen_other_group?: string;
}

/** 一条挂着的挑战。 */
interface Challenge {
  groupId: string;
  expiresAt: number;
  /**
   * OneBot 侧是否已经在**目标群**里看到过这串 nonce。
   *
   * 只作证据记录，不再作为"可以自动建绑"的许可：官方侧给不出「这个 openid 是哪个
   * 群号」，OneBot 侧的观察也只能证明"这段文本曾出现在目标群"，不能排除它同时
   * 出现在别处。
   */
  seenOneBot?: boolean;
  /** OneBot 侧在非目标群看到过这串（转发/发错群的直接证据）。 */
  seenElsewhere?: string;
  /** 官方侧的认领。有值也只是候选，绝不据此改路由。 */
  candidate?: ChallengeCandidate;
}

/** 一次写入的结果。冲突时 reason 说明跟谁撞了，方便运维直接处理。 */
export interface WriteResult {
  ok: boolean;
  reason?: string;
}

type WriteFailure = { ok: false; reason: string };

/** 显式确认的入参。缺省字段按 manual/高置信度补齐。 */
export interface ConfirmGroupInput {
  group_id: string;
  group_openid: string;
  capability?: Capability;
  confidence?: Confidence;
  evidence?: MappingEvidence;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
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
  /** 待配对候选（仅诊断）。 */
  private pending: Pending[] = [];
  /** 挂着的挑战：nonce → 目标群。 */
  private challenges = new Map<string, Challenge>();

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
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      // 读不出来时绝不能直接从空表接着跑。
      //
      // 原因：空表一旦被后续任何一次显式写入，就会把空表写回原路径，
      // 一次读取故障（磁盘抖动、文件正在被别的进程写、手改过格式）就能把
      // 全部群映射永久清空——而映射重建需要两条通道同时抓到同一条消息，
      // 等于这些群从此发不出消息。
      //
      // 所以先把原文件改名保留证据，再以空表启动。数据没丢，人还能救回来。
      this.quarantineFile('corrupt', (e as Error).message);
      return { version: 1, groups: {}, users: {} };
    }

    // 合法 JSON 也可能结构损坏（手改过、旧版本写过、别进程 truncate 过）。
    // 逐条校验，好的留下，坏的隔离——不能让一条 null 记录把整个查表炸掉。
    const { table, dropped, repaired } = this.sanitize(raw);

    if (dropped.length || repaired.length) {
      log.mapping.error(`映射表存在结构损坏记录，已隔离坏项并保留好项`, {
        dropped: dropped.length,
        repaired: repaired.length,
        detail: [...dropped, ...repaired].slice(0, 10),
      });
      this.quarantineFile('invalid', `dropped=${dropped.length}`, raw);
      this.table = table;
      // 把清干净的表写回，避免下次启动再踩同一批坏记录。
      if (!this.readOnly) {
        try {
          this.persist();
        } catch (e) {
          log.mapping.warn(`保存修复后的映射失败：${(e as Error).message}`);
        }
      }
      return table;
    }

    this.table = table;
    return table;
  }

  /**
   * 把当前文件留一份证据再往下走。
   *
   * 除非标 `rename` 语义：读取失败时直接改名（原路径空出来，我们写新表），
   * 结构损坏时**复制**一份备份（原文件要立刻被清干净的表覆盖）。
   */
  private quarantineFile(tag: string, why: string, parsed?: unknown): void {
    const keep = `${this.file}.${tag}-${Date.now()}`;
    try {
      if (parsed === undefined) {
        fs.renameSync(this.file, keep);
      } else {
        fs.copyFileSync(this.file, keep);
      }
      log.mapping.error(`映射文件已备份，从清理后的表继续`, { tag, why, preserved: keep });
      if (parsed !== undefined) {
        // 备份成功，允许后续写回干净的表。
        this.readOnly = false;
      }
    } catch (re) {
      // 连备份都失败（文件被占用等），此时宁可只读不写，也不覆盖。
      this.readOnly = true;
      log.mapping.error(`映射文件无法备份，本次运行禁止写盘`, {
        tag,
        why,
        renameError: (re as Error).message,
      });
    }
  }

  /** 逐条校验并清洗。返回清洗后的表 + 被丢弃/被修正的记录说明。 */
  private sanitize(raw: unknown): { table: MappingTable; dropped: string[]; repaired: string[] } {
    const dropped: string[] = [];
    const repaired: string[] = [];
    const empty: MappingTable = { version: 1, groups: {}, users: {} };

    if (!isObject(raw)) {
      dropped.push('顶层不是对象');
      return { table: empty, dropped, repaired };
    }
    if (raw.version !== 1) {
      log.mapping.warn(`映射表版本不是 1，按 1 处理`, { version: raw.version });
    }

    const groups: Record<string, GroupLink> = {};
    const openidOwner = new Map<string, string>();

    const rawGroups = raw.groups;
    if (!isObject(rawGroups)) {
      if (rawGroups !== undefined) dropped.push('groups 不是对象');
    } else {
      for (const [key, value] of Object.entries(rawGroups)) {
        if (!isObject(value)) {
          dropped.push(`groups.${key}: 不是对象`);
          continue;
        }
        const groupId = nonEmptyString(value.group_id) ? value.group_id : nonEmptyString(key) ? key : '';
        const openid = value.group_openid;
        if (!groupId || !nonEmptyString(openid)) {
          dropped.push(`groups.${key}: 缺少 group_id/group_openid`);
          continue;
        }
        let capability = value.capability;
        if (!CAPABILITIES.includes(capability as Capability)) {
          // 档位缺失不影响这条映射「能用」，只是发送策略要保守：按 L1 处理并记录。
          repaired.push(`groups.${key}: capability=${String(capability)} → L1`);
          capability = 'L1';
        }
        const source = SOURCE_RANK[value.source as MappingSource] ? (value.source as MappingSource) : 'manual';
        if (source !== value.source) repaired.push(`groups.${key}: source=${String(value.source)} → manual`);

        // 双向唯一：openid 已经属于另一个群 → 按优先级留一个，另一个隔离。
        const holder = openidOwner.get(openid);
        if (holder && holder !== groupId) {
          const holderRank = SOURCE_RANK[groups[holder]!.source];
          const thisRank = SOURCE_RANK[source];
          if (thisRank > holderRank) {
            dropped.push(`groups.${holder}: openid 与 groups.${groupId} 冲突，按优先级让位`);
            delete groups[holder];
            openidOwner.set(openid, groupId);
          } else {
            dropped.push(`groups.${key}: openid 已被 groups.${holder} 占用`);
            continue;
          }
        } else {
          openidOwner.set(openid, groupId);
        }

        const createdAt = Number.isFinite(value.createdAt) ? Number(value.createdAt) : Date.now();
        const updatedAt = Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : createdAt;
        const confidence = (['high', 'medium', 'low', 'manual'] as Confidence[]).includes(
          value.confidence as Confidence
        )
          ? (value.confidence as Confidence)
          : source === 'manual'
            ? 'manual'
            : 'medium';

        groups[groupId] = {
          group_id: groupId,
          group_openid: openid,
          capability: capability as Capability,
          source,
          confidence,
          createdAt,
          updatedAt,
          ...(isObject(value.evidence) ? { evidence: value.evidence as MappingEvidence } : {}),
        };
      }
    }

    const users: Record<string, UserLink> = {};
    const userOpenidOwner = new Map<string, string>();
    const rawUsers = raw.users;
    if (!isObject(rawUsers)) {
      if (rawUsers !== undefined) dropped.push('users 不是对象');
    } else {
      for (const [key, value] of Object.entries(rawUsers)) {
        if (!isObject(value)) {
          dropped.push(`users.${key}: 不是对象`);
          continue;
        }
        const userId = nonEmptyString(value.user_id) ? value.user_id : nonEmptyString(key) ? key : '';
        const openid = value.user_openid;
        if (!userId || !nonEmptyString(openid)) {
          dropped.push(`users.${key}: 缺少 user_id/user_openid`);
          continue;
        }
        const holder = userOpenidOwner.get(openid);
        if (holder && holder !== userId) {
          dropped.push(`users.${key}: user_openid 已被 users.${holder} 占用`);
          continue;
        }
        userOpenidOwner.set(openid, userId);
        const source = SOURCE_RANK[value.source as MappingSource] ? (value.source as MappingSource) : 'manual';
        if (source !== value.source) repaired.push(`users.${key}: source=${String(value.source)} → manual`);
        users[userId] = {
          user_id: userId,
          user_openid: openid,
          ...(typeof value.nickname === 'string' ? { nickname: value.nickname } : {}),
          source,
          updatedAt: Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : Date.now(),
        };
      }
    }

    return { table: { version: 1, groups, users }, dropped, repaired };
  }

  /** 最外层批次负责落盘，失败时一并恢复映射和待确认挑战。 */
  private batchLogs?: Array<() => void>;

  private batch<T>(fn: () => T): T | WriteFailure {
    if (this.batchLogs) return fn();
    if (this.readOnly) {
      const reason = '映射存储处于只读模式';
      log.mapping.warn(`拒绝写入映射：${reason}`);
      return { ok: false, reason };
    }

    const before = this.table;
    const challenges = new Map(this.challenges);
    this.table = { ...before, groups: { ...before.groups }, users: { ...before.users } };
    const logs: Array<() => void> = [];
    this.batchLogs = logs;
    let result: T;
    try {
      result = fn();
      if (logs.length) this.persist();
    } catch (e) {
      this.table = before;
      this.challenges = challenges;
      const reason = `保存映射失败：${(e as Error).message}`;
      log.mapping.warn(reason);
      return { ok: false, reason };
    } finally {
      this.batchLogs = undefined;
    }
    for (const report of logs) report();
    return result;
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, this.table);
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
      if (isObject(link) && link.group_openid === openid) return link;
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
      if (isObject(u) && u.user_openid === openid) return u;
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
   * 两道闸：
   * 1. 低优先级来源不能覆盖高优先级：手工标注过的群，自动配对改不动它。
   * 2. 同一个 openid 不能同时挂在两个群号上（1:1）。
   *
   * @returns 是否真的写入并保存了。冲突、只读、写盘失败都是 false，原因见日志。
   */
  upsert(link: GroupLink): boolean {
    return true === this.batch(() => {
      const result = this.writeGroup(link, { force: false });
      if (!result.ok && result.reason) log.mapping.warn(`拒绝写入群映射：${result.reason}`);
      return result.ok;
    });
  }

  /** `upsert` 的实体。force 只给运维显式操作留口子，自动路径永远 false。 */
  private writeGroup(link: GroupLink, opts: { force: boolean }): WriteResult {
    const groupId = link.group_id;
    const openid = link.group_openid;
    if (!nonEmptyString(groupId) || !nonEmptyString(openid)) {
      return { ok: false, reason: 'group_id/group_openid 不能为空' };
    }

    // ① openid 唯一：已经属于别的群时按优先级判决
    const holder = this.byOpenid(openid);
    if (holder && holder.group_id !== groupId) {
      const holderRank = SOURCE_RANK[holder.source];
      const newRank = SOURCE_RANK[link.source];
      if (!opts.force && newRank <= holderRank) {
        return {
          ok: false,
          reason: `openid ${openid} 已属于群 ${holder.group_id}（${holder.source}），本次 ${link.source} 不覆盖`,
        };
      }
      // 高优先级接管：旧群号那条映射必须一并消失，否则反查会出现一对多。
      log.mapping.warn(`openid ${openid} 从群 ${holder.group_id} 改挂到群 ${groupId}`, {
        from: holder.source,
        to: link.source,
      });
    }

    // ② 同群号已有映射：低优先级不得覆盖
    const existing = this.table.groups[groupId];
    if (existing) {
      const newRank = SOURCE_RANK[link.source];
      const oldRank = SOURCE_RANK[existing.source];
      if (!opts.force && newRank < oldRank) {
        return {
          ok: false,
          reason: `群 ${groupId} 已有 ${existing.source} 映射，${link.source} 优先级更低`,
        };
      }
      if (existing.group_openid !== openid) {
        log.mapping.warn(`群 ${groupId} 的 openid 变更`, {
          from: existing.group_openid,
          to: openid,
          source: `${existing.source} → ${link.source}`,
        });
      }
    }

    // 两道检查都过了才移除旧群。
    if (holder && holder.group_id !== groupId) delete this.table.groups[holder.group_id];
    this.table.groups[groupId] = { ...link, updatedAt: Date.now() };
    this.batchLogs!.push(() => log.mapping.info(`映射写入 群 ${groupId} ↔ ${openid}`, {
      source: link.source,
      capability: link.capability,
    }));
    return { ok: true };
  }

  /** 记录群能力档位，不改 openid。 */
  setCapability(groupId: string, capability: Capability): boolean {
    return true === this.batch(() => {
      const link = this.table.groups[groupId];
      if (!link || link.capability === capability) return false;
      this.table.groups[groupId] = { ...link, capability, updatedAt: Date.now() };
      this.batchLogs!.push(() => log.mapping.info(`群 ${groupId} 能力档位 → ${capability}`));
      return true;
    });
  }

  /**
   * 显式确认一条群映射 —— 现在这是**唯一**能在运行时建立群映射的入口。
   *
   * 调用者身份必须是可信操作者（管理指令、运维工具、人工标注）。`feed()` 永远不会
   * 调它，挑战串也不会自动调它：nonce 只是一段可被复制的文本，不能证明群身份。
   *
   * 来源固定写 manual；与已有映射/已有 openid 冲突时默认拒绝，reason 里带冲突对象；
   * force 只应来自人的明确意志。
   */
  confirmMapping(input: ConfirmGroupInput, opts: { force?: boolean } = {}): WriteResult {
    const now = Date.now();
    const link: GroupLink = {
      group_id: input.group_id,
      group_openid: input.group_openid,
      capability: input.capability ?? 'L1',
      source: 'manual',
      confidence: input.confidence ?? 'manual',
      createdAt: now,
      updatedAt: now,
      ...(input.evidence ? { evidence: input.evidence } : {}),
    };
    const existing = this.table.groups[link.group_id];
    if (existing) link.createdAt = existing.createdAt;
    return this.batch(() => {
      const result = this.writeGroup(link, { force: opts.force === true });
      if (!result.ok && result.reason) log.mapping.warn(`显式确认被拒绝：${result.reason}`);
      if (result.ok) {
        // 这条群映射已经由人拍板，对应的候选没有再留着的意义。
        for (const [nonce, ch] of this.challenges) {
          if (ch.groupId !== link.group_id) continue;
          if (ch.candidate && ch.candidate.group_openid !== link.group_openid) continue;
          this.challenges.delete(nonce);
        }
      }
      return result;
    });
  }

  /**
   * 旧名字，等价于 `confirmMapping()`。
   *
   * 保留只为兼容在途调用方；新代码请用 `confirmMapping`。
   */
  confirmGroup(input: ConfirmGroupInput, opts: { force?: boolean } = {}): WriteResult {
    return this.confirmMapping(input, opts);
  }

  /**
   * 写用户映射。
   *
   * QQ 号与 user_openid 都是 1:1：任一方向已被别人占着时，
   * 只有**更高**来源优先级才允许接管，且接管时必须把旧记录清掉，
   * 否则 `userByOpenid` 会返回一条过期结果。保存失败时返回 false。
   */
  upsertUser(u: { user_id: string; user_openid: string; nickname?: string; source: MappingSource }): boolean {
    return true === this.batch(() => {
      if (!nonEmptyString(u.user_id) || !nonEmptyString(u.user_openid)) {
        log.mapping.warn(`拒绝写入用户映射：user_id/user_openid 不能为空`);
        return false;
      }
      const rank = SOURCE_RANK[u.source];

      // ① openid 已被别人占用
      const holder = this.userByOpenid(u.user_openid);
      if (holder && holder.user_id !== u.user_id) {
        if (rank <= SOURCE_RANK[holder.source]) {
          log.mapping.warn(
            `拒绝写入用户映射：openid ${u.user_openid} 已属于 QQ ${holder.user_id}（${holder.source}）`
          );
          return false;
        }
      }

      // ② 这个 QQ 已经绑了别的 openid
      const existing = this.table.users[u.user_id];
      if (existing) {
        if (existing.user_openid !== u.user_openid) {
          if (rank <= SOURCE_RANK[existing.source]) {
            log.mapping.warn(
              `拒绝写入用户映射：QQ ${u.user_id} 已绑定 ${existing.user_openid}（${existing.source}），本次 ${u.source} 不覆盖`
            );
            return false;
          }
          log.mapping.warn(`QQ ${u.user_id} 的 user_openid 变更`, {
            from: existing.user_openid,
            to: u.user_openid,
            source: `${existing.source} → ${u.source}`,
          });
        }
      }

      // 两个方向都校验通过后再接管，避免拒绝时误删原持有者。
      if (holder && holder.user_id !== u.user_id) {
        log.mapping.warn(`openid ${u.user_openid} 从 QQ ${holder.user_id} 改挂到 QQ ${u.user_id}`, {
          from: holder.source,
          to: u.source,
        });
        delete this.table.users[holder.user_id];
      }
      this.table.users[u.user_id] = { ...u, updatedAt: Date.now() };
      this.batchLogs!.push(() => log.mapping.info(`用户映射 ${u.user_id} ↔ ${u.user_openid}`));
      return true;
    });
  }

  // ──────────── 挑战 ────────────

  /**
   * 为一个群签发一次性挑战串。
   *
   * 用法：把返回的 nonce 原样发进目标群，然后等 `pendingChallenges()` 出现候选，
   * 由人核对后调 `confirmMapping()` 落定。**签发挑战本身不会改变任何路由。**
   */
  issueChallenge(groupId: string, ttlMs: number = CHALLENGE_TTL_MS): { nonce: string; expiresAt: number } {
    this.sweepChallenges();
    if (this.challenges.size >= MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (oldest !== undefined) this.challenges.delete(oldest);
    }
    const nonce = `__hb_${randomBytes(6).toString('hex')}__`;
    const expiresAt = Date.now() + Math.max(0, ttlMs);
    this.challenges.set(nonce, { groupId, expiresAt });
    log.mapping.info(`签发配对挑战`, { groupId, nonce, expiresAt });
    return { nonce, expiresAt };
  }

  /** 清掉过期挑战。 */
  private sweepChallenges(): void {
    const now = Date.now();
    for (const [nonce, ch] of this.challenges) {
      if (ch.expiresAt <= now) this.challenges.delete(nonce);
    }
  }

  /** 当前挂着的挑战数，供诊断。 */
  get challengeCount(): number {
    this.sweepChallenges();
    return this.challenges.size;
  }

  /**
   * 待确认候选：官方侧已经认领、但还没被人工落定的配对提案。
   *
   * **只读**。这里出现的任何一条都还没有改变路由——想让它生效必须自己调
   * `confirmMapping()`。管理面要把这个列表原样呈现给运维，让他们核对
   * 「我确实把探针发进了这个群」之后才确认。
   */
  pendingChallenges(): ChallengeCandidate[] {
    this.sweepChallenges();
    const out: ChallengeCandidate[] = [];
    for (const ch of this.challenges.values()) {
      if (ch.candidate) out.push({ ...ch.candidate });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  // ──────────── 配对 ────────────

  /**
   * 喂一条消息进来。
   *
   * **永不建立任何映射**（群映射和用户映射都不建）。它只做三件事：
   * 1. 文本里含挂着的 nonce → 记录证据（OneBot 侧看到 / 官方侧认领为候选）。
   * 2. 其他纯文本 → 入诊断候选队列，顺带做跨群同文告警。
   * 3. 什么都不写。映射只有两条入口：`confirmMapping()`（群）与
   *    `upsertUser()`（用户），都必须有人显式调用。
   *
   * 返回值恒为 undefined，保留签名只为兼容在途调用方（下个大版本改成 void）。
   * 首次绑定请走 `confirmMapping()`。
   */
  feed(msg: UnifiedMessage): GroupLink | undefined {
    const key = msg.origin === 'onebot' ? msg.groupId : msg.groupOpenid;
    if (!key) return undefined;

    const normalized = normalizeText(msg.text);
    if (!normalized) return undefined; // 空消息（纯图片/表情）不参与任何判断

    // ── ① 挑战路径：只记录证据 / 认领候选，绝不写路由 ──
    if (this.observeChallenge(normalized, msg)) return undefined;

    // ── ② 纯文本：只记候选 + 撞文诊断，不建绑 ──
    const hash = contentHash(msg.text);
    if (!hash) return undefined;

    const now = msg.receivedAt;
    const peerOrigin: 'onebot' | 'official' = msg.origin === 'onebot' ? 'official' : 'onebot';

    // 清理过期
    this.pending = this.pending.filter((p) => now - p.at <= this.windowMs);

    // 两侧的 key 分别是群号与 openid。只对同文且时间接近的候选按群号正查。
    const rivals = this.pending.filter(
      (p) => p.origin === peerOrigin && p.hash === hash && Math.abs(p.at - now) < AMBIGUOUS_GAP_MS &&
        (msg.origin === 'onebot'
          ? this.byGroupId(key)?.group_openid !== p.key
          : this.byGroupId(p.key)?.group_openid !== key)
    );
    if (rivals.length > 0) {
      log.mapping.warn(`检测到跨群同文候选：文本配对已停用，建群映射请走 issueChallenge + confirmMapping`, {
        hash,
        candidates: rivals.length,
        example: rivals[0]!.key,
      });
    }

    this.enqueue({
      origin: msg.origin,
      key,
      hash,
      at: now,
      userId: msg.userId,
      userOpenid: msg.userOpenid,
      nickname: msg.nickname,
      atOnly: msg.atOnly,
    });

    // ── ③ 到此为止：不写任何映射 ──
    // 用户映射也**不在这里补**。同上一个人的两条同文消息落在同一个已确认群里，
    // 仍然只证明「有人说了这句话」，不证明「发这句话的人就是那个 QQ 号」——
    // 谁都能复制一句话再发一遍。用户映射只由显式 `upsertUser()` 写入。
    return undefined;
  }

  /**
   * 挑战观测：只记录证据，**不建立任何映射**。
   *
   * - OneBot 侧看到 nonce：记下「探针确实进过目标群」；若进的是别的群，说明发错群
   *   或被转发，该挑战作废（连候选一起作废），免得靠一条错误探针产出候选。
   * - 官方侧看到 nonce：登记一条**待确认候选**。官方侧给不出「这个 openid 是哪个
   *   群号」，nonce 本身又只是一段可被复制的文本，所以它永远不能等同于群身份，
   *   只能等人核对后调 `confirmMapping()` 落定。
   *
   * 返回 true 表示这条消息已被挑战机制消费（不再当普通文本候选）。
   */
  private observeChallenge(normalized: string, msg: UnifiedMessage): boolean {
    this.sweepChallenges();
    if (this.challenges.size === 0) return false;
    const key = msg.origin === 'onebot' ? msg.groupId : msg.groupOpenid;
    if (!key) return false;

    for (const [nonce, ch] of this.challenges) {
      if (!normalized.includes(nonce)) continue;

      if (msg.origin === 'onebot') {
        if (msg.groupId !== ch.groupId) {
          // 探针出现在了**非目标群**：要么运维发错了群，要么这串被转发出去过。
          // 不改路由（本来就没写过），但整条挑战连同候选一起作废，不给人工
          // 递一条已经有反证的候选上去。
          log.mapping.warn(`配对探针出现在非目标群，该挑战作废（不会绑定任何映射）`, {
            expect: ch.groupId,
            actual: msg.groupId,
            nonce,
            hadCandidate: !!ch.candidate,
          });
          this.challenges.delete(nonce);
          return true;
        }
        if (!ch.seenOneBot) {
          ch.seenOneBot = true;
          log.mapping.info(`配对探针已在目标群被 OneBot 侧看到，等待官方侧认领`, {
            groupId: ch.groupId,
            nonce,
          });
        }
        return true;
      }

      // ── 官方侧认领：只登记候选，等人工确认，绝不改路由 ──
      const now = msg.receivedAt || Date.now();
      const capability: Capability = msg.atOnly ? 'L2' : 'L1';

      if (!ch.candidate) {
        ch.candidate = {
          nonce,
          group_id: ch.groupId,
          group_openid: key,
          capability,
          at: now,
          seen_onebot: !!ch.seenOneBot,
          ...(ch.seenElsewhere ? { seen_other_group: ch.seenElsewhere } : {}),
        };
        // 候选要留够时间给人处理，比挑战本身的 TTL 长得多。
        ch.expiresAt = Math.max(ch.expiresAt, now + CANDIDATE_HOLD_MS);
        log.mapping.info(`官方侧认领配对候选，人工确认后才会生效`, {
          groupId: ch.groupId,
          groupOpenid: key,
          capability,
          seenOneBot: !!ch.seenOneBot,
          ...(ch.seenElsewhere ? { seenElsewhere: ch.seenElsewhere } : {}),
        });
      } else if (ch.candidate.group_openid !== key) {
        // 同一串 nonce 被两个不同的 openid 认领：只能说明这串被转发过。
        // 保留第一条，但把矛盾记进日志——这是有人拿探针去试别的群的直接证据。
        log.mapping.warn(`同一挑战串被多个 openid 认领，疑被转发；候选保持第一条不变`, {
          groupId: ch.groupId,
          nonce,
          kept: ch.candidate.group_openid,
          rejected: key,
        });
      } else {
        // 同一个 openid 再次认领：刷新证据即可。
        ch.candidate.seen_onebot = !!ch.seenOneBot;
        ch.candidate.at = now;
      }
      return true;
    }

    return false;
  }

  private enqueue(p: Pending): void {
    this.pending.push(p);
    if (this.pending.length > this.queueSize) {
      this.pending.splice(0, this.pending.length - this.queueSize);
    }
  }

  /**
   * 生成 @ 探针用的 nonce（保留旧接口）。
   *
   * 注意：这个静态方法只产出随机串，不登记挑战，配对时不会被认可。
   * 需要真正建立绑定请用 `issueChallenge()`。
   */
  static makeNonce(): string {
    return `__hb_${randomBytes(3).toString('hex')}__`;
  }

  /** 诊断：当前待配对队列的状态。 */
  pendingStat(): { count: number; oldestMs: number } {
    if (!this.pending.length) return { count: 0, oldestMs: 0 };
    const oldest = Math.min(...this.pending.map((p) => p.at));
    return { count: this.pending.length, oldestMs: Date.now() - oldest };
  }
}
