/**
 * 群管动作的统一入口：撤回 / 禁言 / 踢人。
 *
 * 为什么需要这一层：
 * 这三件事两条腿都能做，但用的是两套互不相通的标识——
 * OneBot 认 QQ 号，官方机器人认 openid。插件手里是一条 UnifiedMessage，
 * 里面两套标识都有，不该由每个插件自己判断该走哪条腿、失败了怎么补。
 *
 * 路由策略（按用户定的规则）：
 *   接收端那个真实账号是管理员时，默认走真实账号（OneBot）；
 *   它不在线或失败，才用官方机器人兜底。
 * 反过来不行——官方机器人动手会以机器人身份出现在群日志里，
 * 而且它的能力受群主在管理端的开关限制（移除群成员要单独开权限）。
 *
 * 一个例外：**撤回无法跨腿降级**。消息 id 是各腿自己的 id，
 * 官方消息的 id 在 OneBot 侧根本不存在，反之亦然。
 * 所以撤回只能沿着消息自己的来源腿走，这条写死在 recall() 里。
 */

import { GROUP_INACTIVE } from '../route/group-access.ts';
import type { OfficialSender } from '../send/official.ts';
import type { UnifiedMessage } from '../types/index.ts';

/** 一次群管动作要作用在谁身上。字段都是可选的，能拿到多少填多少。 */
export interface ModerationTarget {
  /** 群号（OneBot 侧标识） */
  groupId?: string;
  /** 群 openid（官方侧标识） */
  groupOpenid?: string;
  /** 目标成员的 QQ 号 */
  userId?: string;
  /** 目标成员的 openid */
  userOpenid?: string;
  /** 要撤回的消息 id，属于哪条腿由 origin 决定 */
  messageId?: string;
  /** 这条消息是从哪条腿来的。撤回必须同源，所以这个字段是必需的 */
  origin?: 'official' | 'onebot';
}

export interface ModerationResult {
  ok: boolean;
  /** 实际生效的通道；都没走通是 none */
  via: 'onebot' | 'official' | 'none';
  error?: string;
  /** 成功但有话要说，例如「官方腿不受理，已用真实账号完成」 */
  note?: string;
}

export interface ModerationDeps {
  groupAllowed?: (groupIdOrOpenid: string) => Promise<boolean>;
  /** 真实账号那条腿 */
  account: {
    deleteMsg(messageId: string | number): Promise<{ ok: boolean; error?: string }>;
    banMember(
      groupId: string,
      userId: string | undefined,
      durationSec: number
    ): Promise<{ ok: boolean; error?: string }>;
    /** 兼容只提供逐人动作的旧适配器；缺失时全群动作明确失败。 */
    setGroupWholeBan?(groupId: string, enable: boolean): Promise<{ ok: boolean; error?: string }>;
    kickMember(
      groupId: string,
      userId: string,
      rejectAddRequest?: boolean
    ): Promise<{ ok: boolean; error?: string }>;
  };
  /** 官方机器人那条腿；没配就是 undefined */
  sender?: OfficialSender;
  /** 群号 → 群 openid。拿不到说明这个群还没配对，官方腿无路可走 */
  openidOf: (groupId: string) => string | undefined;
  /** OneBot 通道当前是否真的连着。断线时直接跳过它，省一次必然失败的超时 */
  onebotOnline: () => boolean;
}

export interface Moderation {
  /** 从一条消息里抽出目标，插件就不用自己拼字段了 */
  targetOf(msg: UnifiedMessage): ModerationTarget;
  /** 撤回。只沿消息来源腿走，不跨腿（id 不通用） */
  recall(target: ModerationTarget): Promise<ModerationResult>;
  /** 禁言。0 秒是解除 */
  mute(target: ModerationTarget, seconds: number): Promise<ModerationResult>;
  /** 踢人。rejectAdd=true 表示踢出并拒绝再次加入（只有 OneBot 能做） */
  kick(target: ModerationTarget, rejectAdd?: boolean): Promise<ModerationResult>;
}

/** 把错误对象抖成一句人话，两条腿的返回格式不一样。 */
function why(e: unknown): string {
  if (e && typeof e === 'object' && 'error' in e) {
    const err = (e as { error?: unknown }).error;
    if (typeof err === 'string' && err) return err;
  }
  if (e instanceof Error) return e.message;
  return String(e ?? '未知错误');
}

export function createModeration(deps: ModerationDeps): Moderation {
  const targetOf = (msg: UnifiedMessage): ModerationTarget => ({
    groupId: msg.groupId,
    groupOpenid: msg.groupOpenid,
    userId: msg.userId,
    userOpenid: msg.userOpenid,
    // 消息 id 在 UnifiedMessage 上就叫 id（不是 messageId），撤回时要原样带去
    messageId: msg.id === undefined ? undefined : String(msg.id),
    origin: msg.origin,
  });

  /**
   * 撤回。
   *
   * 不降级的理由见文件头：消息 id 是各腿自己的 id。拿着官方消息 id
   * 去找 OneBot 撤，最好的情况是「消息不存在」，最坏的情况是——
   * 万一某个实现里 id 空间撞上了，撤掉的是别人的另一条消息。
   */
  const recall = async (target: ModerationTarget): Promise<ModerationResult> => {
    if (target.origin !== 'official' && target.origin !== 'onebot') {
      return { ok: false, via: 'none', error: '消息来源不明，无法撤回' };
    }
    const groupKey = target.groupId ?? target.groupOpenid;
    if (groupKey && deps.groupAllowed && !(await deps.groupAllowed(groupKey))) {
      return { ok: false, via: 'none', error: GROUP_INACTIVE };
    }
    if (!target.messageId) {
      return { ok: false, via: 'none', error: '没有消息 id，撤不了' };
    }

    if (target.origin === 'official') {
      if (!deps.sender) {
        return { ok: false, via: 'none', error: '这条消息来自官方通道，但没有配置官方机器人' };
      }
      const openid = target.groupOpenid ?? (target.groupId ? deps.openidOf(target.groupId) : undefined);
      if (!openid) {
        return {
          ok: false,
          via: 'none',
          error: '拿不到这个群的 openid，官方通道撤不了',
        };
      }
      try {
        const r = await deps.sender.recallGroupMsg(openid, target.messageId);
        if (r.ok) return { ok: true, via: 'official' };
        return { ok: false, via: 'official', error: why(r) };
      } catch (e) {
        return { ok: false, via: 'official', error: why(e) };
      }
    }

    // 已确认来自 OneBot。真实账号撤自己的消息不需要任何权限，
    // 撤别人的要群管理——那是协议端自己会拒的事，不用我们预判。
    try {
      const r = await deps.account.deleteMsg(target.messageId);
      if (r.ok) return { ok: true, via: 'onebot' };
      return { ok: false, via: 'onebot', error: why(r) };
    } catch (e) {
      return { ok: false, via: 'onebot', error: why(e) };
    }
  };

  /**
   * 禁言。可以跨腿降级：两条腿都不看消息 id，只看「群 + 这个人」。
   *
   * 目标没有 QQ 号（比如官方侧的群友）时真实账号那条腿直接跳过——
   * 拿 openid 当 QQ 号传过去，会禁到一个八竿子打不着的人。
   */
  const mute = async (target: ModerationTarget, seconds: number): Promise<ModerationResult> => {
    if (!Number.isFinite(seconds)) return { ok: false, via: 'none', error: '禁言时长非法' };
    if ([target.userId, target.userOpenid].some(id => id !== undefined && (typeof id !== 'string' || !id.trim()))) {
      return { ok: false, via: 'none', error: '成员标识非法' };
    }
    if (deps.groupAllowed && !(await deps.groupAllowed(target.groupId ?? target.groupOpenid ?? ''))) {
      return { ok: false, via: 'none', error: GROUP_INACTIVE };
    }
    const sec = Math.max(0, Math.floor(seconds));
    const notes: string[] = [];

    // 没有任何成员标识才表示全群；只有 openid 的成员仍走官方逐人禁言。
    if (target.userId === undefined && target.userOpenid === undefined) {
      if (!target.groupId || !deps.onebotOnline()) {
        return { ok: false, via: 'none', error: '全群禁言需要群号和在线的真实账号' };
      }
      if (!deps.account.setGroupWholeBan) {
        return { ok: false, via: 'none', error: '账号通道没有接全群禁言接口' };
      }
      try {
        const r = await deps.account.setGroupWholeBan(target.groupId, sec > 0);
        return r.ok ? { ok: true, via: 'onebot' } : { ok: false, via: 'onebot', error: why(r) };
      } catch (e) {
        return { ok: false, via: 'onebot', error: why(e) };
      }
    }

    if (deps.onebotOnline() && target.groupId && target.userId) {
      try {
        const r = await deps.account.banMember(target.groupId, target.userId, sec);
        if (r.ok) return { ok: true, via: 'onebot' };
        notes.push(`真实账号失败：${why(r)}`);
      } catch (e) {
        notes.push(`真实账号异常：${why(e)}`);
      }
    } else if (!deps.onebotOnline()) {
      notes.push('真实账号没连上');
    } else {
      notes.push('没有 QQ 号，真实账号那条腿用不了');
    }

    if (deps.sender && target.userOpenid) {
      const openid = target.groupOpenid ?? (target.groupId ? deps.openidOf(target.groupId) : undefined);
      if (!openid) {
        notes.push('拿不到群 openid，官方通道也用不了');
      } else {
        try {
          const r = await deps.sender.muteMember(openid, target.userOpenid, sec);
          if (r.ok) return { ok: true, via: 'official', note: notes.join('；') || undefined };
          notes.push(`官方通道失败：${why(r)}`);
        } catch (e) {
          notes.push(`官方通道异常：${why(e)}`);
        }
      }
    } else if (!target.userOpenid) {
      notes.push('没有 member_openid，官方通道用不了');
    }

    return { ok: false, via: 'none', error: notes.join('；') || '两条腿都没法禁言' };
  };

  /**
   * 踢人。同样可以跨腿降级。
   *
   * rejectAddRequest 只有 OneBot 认识（它带「拒绝再次加入」的语义）。
   * 官方腿踢完不会自动拉黑，需要另外调群黑名单接口——这里不替插件做，
   * 只把「拉黑没生效」写进 note，让插件决定要不要写审批插件的黑名单。
   */
  const kick = async (target: ModerationTarget, rejectAdd = false): Promise<ModerationResult> => {
    if (deps.groupAllowed && !(await deps.groupAllowed(target.groupId ?? target.groupOpenid ?? ''))) {
      return { ok: false, via: 'none', error: GROUP_INACTIVE };
    }
    const notes: string[] = [];

    if (deps.onebotOnline() && target.groupId && target.userId) {
      try {
        const r = await deps.account.kickMember(target.groupId, target.userId, rejectAdd);
        if (r.ok) return { ok: true, via: 'onebot' };
        notes.push(`真实账号失败：${why(r)}`);
      } catch (e) {
        notes.push(`真实账号异常：${why(e)}`);
      }
    } else if (!deps.onebotOnline()) {
      notes.push('真实账号没连上');
    } else {
      notes.push('没有 QQ 号，真实账号那条腿用不了');
    }

    if (deps.sender && target.userOpenid) {
      const openid = target.groupOpenid ?? (target.groupId ? deps.openidOf(target.groupId) : undefined);
      if (!openid) {
        notes.push('拿不到群 openid，官方通道也用不了');
      } else {
        try {
          const r = await deps.sender.removeMembers(openid, [target.userOpenid]);
          if (r.ok) {
            if (rejectAdd) notes.push('官方通道踢人不会顺带拉黑，拉黑要另外写黑名单');
            return { ok: true, via: 'official', note: notes.join('；') || undefined };
          }
          notes.push(`官方通道失败：${why(r)}`);
        } catch (e) {
          notes.push(`官方通道异常：${why(e)}`);
        }
      }
    } else if (!target.userOpenid) {
      notes.push('没有 member_openid，官方通道用不了');
    }

    return { ok: false, via: 'none', error: notes.join('；') || '两条腿都没法踢人' };
  };

  return { targetOf, recall, mute, kick };
}
