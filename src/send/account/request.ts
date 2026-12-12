/**
 * request 领域：handleRequest, kickMember, banMember, leaveGroup 等。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import type {
  ApproveResult,
  RequestKind
} from '../../types/index.ts';
import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  DoubtFriendRequest,
  IgnoredAddRequest,
  PendingRequest,
  PendingRequestsResult,
  RawDoubtFriend,
  RawIgnored,
  RawSystemMsg
} from './types.ts';

export class RequestApi extends AccountBase {

  /**
   * 处理一条申请。
   *
   * 一个方法覆盖三种：加群邀请、入群申请、好友申请。
   * flag 必须原样带回——它是 OneBot 侧那次申请的凭证，过期就失效。
   *
   * @param kind  UnifiedRequest.kind
   * @param flag  申请凭证
   * @param approve true 同意 / false 拒绝
   * @param reason 拒绝理由（同意时可省略）
   */
  async handleRequest(
    kind: RequestKind,
    flag: string,
    approve: boolean,
    reason = ''
  ): Promise<ApproveResult> {
    const action = kind === 'friend' ? 'set_friend_add_request' : 'set_group_add_request';

    const params: Record<string, unknown> =
      kind === 'friend'
        ? { flag, approve, remark: approve ? reason || undefined : undefined }
        : {
            flag,
            // group-invite 的 sub_type 是 invite，group-apply 是 add
            sub_type: kind === 'group-invite' ? 'invite' : 'add',
            approve,
            reason: approve ? undefined : reason || '不符合入群条件',
          };

    const r = await this.call(action, params);

    const label =
      kind === 'friend' ? '好友申请' : kind === 'group-invite' ? '入群邀请' : '入群申请';
    if (r.ok) {
      log.account.info(`${label} 已${approve ? '同意' : '拒绝'}`);
      return { ok: true };
    }

    log.account.error(`${label} 处理失败`, { error: r.error });
    return { ok: false, error: r.error };
  }

  /** 踢出群成员。 */


  /** 踢出群成员。 */
  async kickMember(groupId: string, userId: string, rejectAddRequest = false): Promise<ApproveResult> {
    const r = await this.call('set_group_kick', {
      group_id: Number(groupId),
      user_id: Number(userId),
      reject_add_request: rejectAddRequest,
    });
    if (r.ok) log.account.info(`已踢出 ${userId}（群 ${groupId}）`);
    else log.account.error('踢人失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /**
   * 禁言。durationSec 传 0 表示解除禁言。
   * 不传 userId 则禁言全群。
   */


  /**
   * 禁言。durationSec 传 0 表示解除禁言。
   * 不传 userId 则禁言全群。
   */
  async banMember(groupId: string, userId: string | undefined, durationSec: number): Promise<ApproveResult> {
    const gid = Number(groupId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };

    // duration 必须是有限数：NaN 会变成 JSON null，而 OneBot 把「没有 duration」
    // 当 0 处理——正好是「解除禁言」，和调用方想要的完全相反。
    const dur = Number(durationSec);
    if (!Number.isFinite(dur)) {
      return { ok: false, error: `禁言时长非法：${durationSec}` };
    }

    const params: Record<string, unknown> = {
      group_id: gid,
      duration: Math.max(0, Math.floor(dur)),
    };

    // 这里是全项目最危险的一处类型漏洞：
    //   if (userId) params.user_id = Number(userId)
    // `if (userId)` 判的是**字符串真值**，所以 'abc' 会通过；而
    // Number('abc') === NaN，JSON.stringify({user_id: NaN}) === '{"user_id":null}'。
    // OneBot 约定「不传 user_id」= 全群禁言，多数实现对 null 同样理解。
    // 于是「禁言某人 600 秒」会变成「全群禁言 600 秒」——不可撤销的体感事故，
    // 而且返回 ok:true、日志还打印「已禁言 123456 600s」，事后完全看不出来。
    //
    // 所以：有值但不合法 → 直接拒绝，绝不降级成全群。
    if (userId !== undefined && userId !== null && String(userId).trim() !== '') {
      const uid = Number(String(userId).trim());
      if (!Number.isSafeInteger(uid) || uid <= 0) {
        return { ok: false, error: `QQ 号非法：${userId}` };
      }
      params.user_id = uid;
    }

    const r = await this.call('set_group_ban', params);
    if (r.ok) {
      const who = params.user_id === undefined ? '全群' : String(params.user_id);
      log.account.info(
        params.duration === 0 ? `已解除 ${who} 禁言` : `已禁言 ${who} ${params.duration}s`
      );
    } else {
      log.account.error('禁言失败', { error: r.error });
    }
    return { ok: r.ok, error: r.error };
  }

  /** 退群。dismiss 为 true 时是解散（仅群主可用）。 */


  /** 退群。dismiss 为 true 时是解散（仅群主可用）。 */
  async leaveGroup(groupId: string, dismiss = false): Promise<ApproveResult> {
    const r = await this.call('set_group_leave', {
      group_id: Number(groupId),
      is_dismiss: dismiss,
    });
    if (r.ok) log.account.info(`已退出群 ${groupId}`);
    else log.account.error('退群失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /** 设置群名片。 */


  /** 设置群名片。 */
  async setGroupCard(groupId: string, userId: string, card: string): Promise<ApproveResult> {
    const r = await this.call('set_group_card', {
      group_id: Number(groupId),
      user_id: Number(userId),
      card,
    });
    return { ok: r.ok, error: r.error };
  }

  /**
   * 查群列表（用于确认机器人到底在哪些群）。
   *
   * 协议端返回 10 个键，这里全部保留——`member_count` / `max_member_count` 是
   * 「群满没满」的判断依据，`group_all_shut` 决定能不能发言，`group_memo` 是群公告全文。
   * 返回驼峰，和其他接口一致（历史上这里只留 group_id/group_name 且是 snake_case，
   * 导致插件要自己再映射一遍，且拿不到任何群状态）。
   */


  /**
   * 查待处理的入群申请 / 邀请。
   *
   * 为什么要单独查：`request` 事件只在**事件发生的那一刻**推一次。
   * 框架重启、或者人不在线时进来的申请，那一波事件就永远收不到了。
   * 而真实场景里"机器人重启期间有人申请"非常常见，光靠事件会把申请
   * 漏在队列里没人处理。这个接口把队列里积压的一次性捞出来补上。
   *
   * 返回值故意用 `{ok, error}` 而不是「失败就返回空数组」：
   * 空数组有歧义——可能是"真的没人申请"，也可能是"这次查询失败了"。
   * 自动审核如果分不清这两者，会在网络抖动时误判成"队列已清空"。
   *
   * `checked` 字段别当成"已处理"：实测 29 条里 23 条 `checked:true`
   * 但仍在队列里（那是"已被人看过"而非"已同意"）。
   * 真正可直接执行的是 `flag`，格式 `slreq:1:<request_id>:<group_id>:<1加群/2邀请>:0`。
   */
  async getPendingRequests(): Promise<PendingRequestsResult> {
    const r = await this.call<RawSystemMsg[]>(
      'get_group_system_msg',
      {},
      10_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn('取待处理申请失败', { error: r.error });
      return { ok: false, error: r.error ?? '返回数据不是数组' };
    }
    // —— 这里曾经是 .filter((it) => it.checked === false)，是个会造成「永久漏审」的 bug。
    //
    // `checked` 的语义是「有没有人看过这条」，**不是**「有没有处理过」。
    // 实测 29 条申请里 23 条 checked:true 但全都还在队列里等处理。
    // 用 checked === false 过滤等于凭空丢掉 79% 的真实申请；而且 `checked` 缺失
    // （undefined）时 `undefined !== false` 同样被丢。
    //
    // 更糟的是这个错误是**静默**的：request 事件在重启期间已经推过、不会重放，
    // 被过滤掉的申请从此不会再出现，而日志只会打印「待处理申请 6 条」，看起来正常。
    //
    // 正确的判据是 `flag` 是否存在：flag 是服务端签发的处理凭证，有 flag 就能处理，
    // 没有 flag 的（如 getIgnoredAddRequests 那批）才是真的处理不了。
    // checked 仍然返回给调用方，让插件自己决定要不要二次确认，但不再用来过滤。
    const list: PendingRequest[] = r.data.map((it) => {
      const parts = String(it.flag ?? '').split(':');
      return {
        request: String(it.request_id ?? ''),
        subType: parts[4] === '2' ? 'invite' : 'add',
        groupId: it.group_id === undefined ? undefined : String(it.group_id),
        groupName: it.group_name,
        userId: it.requester_uin === undefined ? undefined : String(it.requester_uin),
        nickname: it.requester_nick || undefined,
        comment: it.message || undefined,
        flag: it.flag,
        checked: it.checked,
        // 能处理 = 有 flag。插件应该只看这个字段决定要不要调 setGroupAddRequest。
        actionable: Boolean(it.flag),
      } satisfies PendingRequest;
    });

    const actionable = list.filter((it) => it.actionable).length;
    log.account.info(`待处理申请 ${list.length} 条（可处理 ${actionable} 条）`);
    return { ok: true, list };
  }

  /**
   * 处理一条入群申请。
   *
   * `flag` 必须原样回传——它由服务端签发，自己拼会失败。
   * `subType` 要和 flag 里的第 5 段（1 加群 / 2 邀请）一致，
   * 不一致时服务端会直接拒绝这个调用。
   */


  /**
   * 处理一条入群申请。
   *
   * `flag` 必须原样回传——它由服务端签发，自己拼会失败。
   * `subType` 要和 flag 里的第 5 段（1 加群 / 2 邀请）一致，
   * 不一致时服务端会直接拒绝这个调用。
   */
  async setGroupAddRequest(
    flag: string,
    subType: 'add' | 'invite',
    approve: boolean,
    reason?: string
  ): Promise<{ ok: boolean; error?: string }> {
    const r = await this.call(
      'set_group_add_request',
      { flag, sub_type: subType, approve, reason: reason ?? '' }
    );
    if (!r.ok) {
      log.account.warn(`处理申请失败（${approve ? '同意' : '拒绝'}）`, { error: r.error });
      return { ok: false, error: r.error };
    }
    return { ok: true };
  }

  /**
   * 取群公告。
   *
   * 两个坑：
   * 1. 接口名带下划线（`_get_group_notice`），不是 `get_group_notice`。
   *    不带下划线的那个回 `unknown action`。
   * 2. 返回的 `message` **不是字符串，是 `{text: "..."}` 对象**。
   *    直接插值拼接会得到 `[object Object]`；拿到 text 之后还要解 HTML 实体，
   *    里面混着 `&nbsp;` 和 `&#10;`，不解码就是一堆乱字符。
   */


  /**
   * 查「被忽略」的入群申请。
   *
   * 这些是管理员在 QQ 客户端点了「忽略」的申请——**不在待审队列里，也不能直接批准**。
   * 想捞回来只能让申请人重新申请。这个接口的用途是「知道有哪些人被忽略了」，
   * 而不是「把它们批了」。所以故意不返回 `flag`：没有 flag 就调不了审批接口，
   * 从类型上就堵住误用的可能。
   *
   * 实测 117ms，返回 9 条。
   */
  async getIgnoredAddRequests(): Promise<IgnoredAddRequest[]> {
    const r = await this.call<RawIgnored[]>(
      'get_group_ignore_add_request',
      {},
      15_000
    );
    if (!r.ok || !r.data) {
      log.account.warn('查被忽略的申请失败', { error: r.error });
      return [];
    }
    return r.data.map((d) => ({
      requestId: String(d.request_id ?? ''),
      invitorUin: d.invitor_uin === undefined ? undefined : String(d.invitor_uin),
      invitorNick: d.invitor_nick,
      groupId: String(d.group_id ?? ''),
      groupName: d.group_name,
      message: d.message,
      requesterNick: d.requester_nick,
      checked: d.checked,
    }));
  }

  /**
   * 群详情扩展。
   *
   * 比 `getGroupInfo()`（只给 group_id/group_name/member_count/max_member_count）
   * 多出**建群时间、群等级、群简介、群备忘录、是否全员禁言**。
   *
   * `groupMemo` 可能是很长的整段公告（实测某群 200+ 字），不要直接往群消息里贴。
   * 实测 1ms——和 getGroupInfo 一样是本地缓存。
   */


  /**
   * 可疑的好友申请（协议端判定为风险的）。
   *
   * 和 `getPendingRequests` 的区别：那些是明确待审的，这些是**被协议端拦下的**。
   * 想批量清理骚扰申请时看这个。
   */
  async getDoubtFriendsAddRequest(): Promise<DoubtFriendRequest[]> {
    const r = await this.call<RawDoubtFriend[]>(
      'get_doubt_friends_add_request',
      {},
      10_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn('取可疑好友申请失败', { error: r.error });
      return [];
    }
    return r.data.map((d) => ({
      requestId: String(d.request_id ?? ''),
      requesterUin: String(d.requester_uin ?? ''),
      requesterNick: d.requester_nick,
      source: d.source,
      time: d.time,
    }));
  }

  // ------------------------------------------------------------------
  // 消息操作
  //
  // 注意：这一组**直接走 OneBot 腿**（真实账号发）。官方腿是另一套
  // （src/send/official.ts，要 group_openid）。两条腿并存正是本框架的意义：
  // 官方腿没映射/鉴权挂了，插件仍能从这条腿把话发出去。
  // ------------------------------------------------------------------

  /**
   * 用真实账号发群消息。
   *
   * 这是双路里「稳的那条腿」：不需要 group_openid、不需要映射、不受官方
   * 发送配额限制。代价是它以**普通群成员**身份发言（不是机器人标识）。
   *
   * @param message 字符串，或 OneBot 消息段数组
   */
}
