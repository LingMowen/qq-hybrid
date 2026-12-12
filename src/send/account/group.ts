/**
 * group 领域：listGroups, getGroupInfo, getGroupInfoEx, getGroupNotice 等。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import type { ApproveResult } from '../../types/index.ts';
import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  AtAllRemain,
  FetchedMessage,
  GroupInfoEx,
  GroupNotice,
  RawGroupInfoEx,
  RawNotice
} from './types.ts';
import {
  decodeHtmlEntities,
  mapGroupInfo
} from './mappers.ts';

export class GroupApi extends AccountBase {

  /**
   * 查群列表（用于确认机器人到底在哪些群）。
   *
   * 协议端返回 10 个键，这里全部保留——`member_count` / `max_member_count` 是
   * 「群满没满」的判断依据，`group_all_shut` 决定能不能发言，`group_memo` 是群公告全文。
   * 返回驼峰，和其他接口一致（历史上这里只留 group_id/group_name 且是 snake_case，
   * 导致插件要自己再映射一遍，且拿不到任何群状态）。
   */
  async listGroups(): Promise<GroupInfoEx[]> {
    const r = await this.call<RawGroupInfoEx[]>('get_group_list', {});
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn('取群列表失败', { error: r.error });
      return [];
    }
    return r.data.map(mapGroupInfo);
  }

  /**
   * 查群信息。
   *
   * 主要是为了 group_info.member_count —— 自动审核判断「群是不是满了」要用它。
   * 之前插件上下文没有这个方法，插件只能瞎猜，上限形同虚设。
   */


  /**
   * 查群信息。
   *
   * 主要是为了 group_info.member_count —— 自动审核判断「群是不是满了」要用它。
   * 之前插件上下文没有这个方法，插件只能瞎猜，上限形同虚设。
   */
  async getGroupInfo(groupId: string): Promise<GroupInfoEx | undefined> {
    const r = await this.call<RawGroupInfoEx>('get_group_info', {
      group_id: Number(groupId),
    });

    if (!r.ok || !r.data) {
      log.account.warn(`取群信息失败（群 ${groupId}）`, { error: r.error });
      return undefined;
    }

    // 实测 get_group_info / get_group_list / get_group_detail_info / get_group_info_ex
    // 四个接口返回完全同构的 10 个键，所以统一走 mapGroupInfo，不再各自收窄。
    return mapGroupInfo(r.data);
  }

  /**
   * 查群成员全量列表。
   *
   * 这是「openid ↔ 真实 QQ 号」唯一能拿全的一条路：
   * 官方成员接口还在内邀接入中、一次最多 30 条、而且给的是 member_openid；
   * OneBot 这边一次返回全量真实 QQ 号（实测 1763 人的群也是单次返回）。
   *
   * 大群要留意返回体大小：一个成员约 200 字节，两千人的群就是 400KB 上下，
   * 所以超时给到 15 秒，比默认值宽。
   *
   * **这个接口返回的字段是不全的**（协议端为了速度没查详情）：
   * `qqLevel` / `qage` 实测 1487 人里只有个位数有值，`online` 则一个都没有。
   * 这不是 bug，也不打算在这里自动补——补齐全量要上千次单查，会把 372ms 拖成几秒。
   * 需要这些字段就用 `getGroupMemberInfo()` 对具体的人单查（那里 100% 有）。
   */
  /**
   * 发一条私聊消息。
   *
   * 用真实 QQ 号直发，不需要 openid、也不需要对方先开口，
   * 所以是通知类消息最稳的通道（官方那条要求对方先跟机器人说过话）。
   */


  /**
   * 群详情扩展。
   *
   * 比 `getGroupInfo()`（只给 group_id/group_name/member_count/max_member_count）
   * 多出**建群时间、群等级、群简介、群备忘录、是否全员禁言**。
   *
   * `groupMemo` 可能是很长的整段公告（实测某群 200+ 字），不要直接往群消息里贴。
   * 实测 1ms——和 getGroupInfo 一样是本地缓存。
   */
  async getGroupInfoEx(groupId: string): Promise<GroupInfoEx | undefined> {
    const r = await this.call<RawGroupInfoEx>(
      'get_group_info_ex',
      { group_id: groupId },
      10_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`查群详情扩展失败（group=${groupId}）`, { error: r.error });
      return undefined;
    }
    const d = r.data;
    return {
      groupId: String(d.group_id ?? groupId),
      groupName: d.group_name ?? '',
      groupRemark: d.group_remark,
      memberCount: d.member_count,
      maxMemberCount: d.max_member_count,
      groupCreateTime: d.group_create_time,
      groupLevel: d.group_level,
      groupMemo: d.group_memo,
      groupDescription: d.group_description,
      groupAllShut: d.group_all_shut,
    };
  }

  /** 把一条原始消息映射成 FetchedMessage。getMsg 和 getGroupMsgHistory 共用，避免两份分叉。 */
  // ------------------------------------------------------------------
  // 元信息与自我认知
  //
  // 这几个是「框架知不知道自己是谁、还发不发得出消息」的基础。
  // 全部 0–3ms，都是本地缓存，插件在消息回调里直接调不会拖慢链路。
  // ------------------------------------------------------------------

  /**
   * 机器人自己的 QQ 号和昵称。
   *
   * 用途比看上去多：判断「这条消息是不是我自己发的」不能靠配置里的 selfId
   * （那个字段可以是空的），拿到 userId 才能做可靠的自激检测；
   * 日志里也能标出是哪个账号在说话（同机多开时才分得清）。
   */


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
  async getGroupNotice(groupId: string): Promise<GroupNotice[]> {
    const r = await this.call<RawNotice[]>(
      '_get_group_notice',
      { group_id: Number(groupId) },
      15_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn(`取群公告失败（群 ${groupId}）`, { error: r.error });
      return [];
    }
    return r.data.map((n) => ({
      noticeId: n.notice_id,
      senderId: n.sender_id === undefined ? undefined : String(n.sender_id),
      publishTime: n.publish_time,
      text: decodeHtmlEntities(typeof n.message === 'string' ? n.message : (n.message?.text ?? '')),
      pinned: n.pinned,
      /** 是否推送给新入群的人（用来判断这是不是置顶的入群须知）。 */
      sendToNewMembers: n.send_to_new_members,
      readNum: n.read_num,
    }));
  }

  /**
   * 查单个群成员。
   *
   * 比「拉全量再 find」快一个量级，但要传 no_cache:false 才拿实时数据——
   * 否则有些实现会回缓存，踢完人再查身份会拿到旧值。
   */


  /** 改群名。同样只有管理员/群主能调。 */
  async setGroupName(groupId: string, name: string): Promise<ApproveResult> {
    const gid = Number(groupId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };
    const trimmed = name.trim();
    if (!trimmed) return { ok: false, error: '群名不能为空' };

    const r = await this.call(
      'set_group_name',
      { group_id: gid, group_name: trimmed },
      10_000
    );
    if (r.ok) log.account.info(`群 ${groupId} 已改名「${trimmed}」`);
    else log.account.error('改群名失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /**
   * 给成员设专属头衔（群聊里名字旁边那个）。
   *
   * `durationSec` 传 -1 表示永久。空 title 则是取消头衔。
   * 只有群主能给别人设；管理员只能给自己设。
   */


  // ------------------------------------------------------------------
  // 群管理（补充）
  // ------------------------------------------------------------------

  /**
   * 全员禁言开关。
   *
   * 管理员/群主才能调。`enable:true` 后普通成员全部不能发言，
   * 管理员和群主通常不受影响（取决于协议端实现）。
   */
  async setGroupWholeBan(groupId: string, enable: boolean): Promise<ApproveResult> {
    const gid = Number(groupId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };

    const r = await this.call(
      'set_group_whole_ban',
      { group_id: gid, enable },
      10_000
    );
    if (r.ok) log.account.info(`群 ${groupId} 全员禁言已${enable ? '开启' : '关闭'}`);
    else log.account.error('全员禁言设置失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /** 设置/取消群管理员。 */


  /** 设置/取消群管理员。 */
  async setGroupAdmin(
    groupId: string,
    userId: string,
    enable: boolean
  ): Promise<ApproveResult> {
    const gid = Number(groupId);
    const uid = Number(userId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };
    if (!Number.isFinite(uid)) return { ok: false, error: `QQ 号非法：${userId}` };

    const r = await this.call(
      'set_group_admin',
      { group_id: gid, user_id: uid, enable },
      10_000
    );
    if (r.ok) log.account.info(`群 ${groupId} ${userId} 管理员已${enable ? '设置' : '取消'}`);
    else log.account.error('设置管理员失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /** 群匿名聊天开关。 */


  /** 群匿名聊天开关。 */
  async setGroupAnonymous(groupId: string, enable: boolean): Promise<ApproveResult> {
    const gid = Number(groupId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };

    const r = await this.call(
      'set_group_anonymous',
      { group_id: gid, enable },
      10_000
    );
    if (r.ok) log.account.info(`群 ${groupId} 匿名聊天已${enable ? '开启' : '关闭'}`);
    else log.account.error('匿名开关设置失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /**
   * 禁言一个**匿名**发言者。
   *
   * 匿名消息的 `user_id` 统一是占位号（`80000000`），拿它禁言打不动任何人。
   * 必须用消息里的 `anonymous.flag`——这也是本方法存在的原因。
   *
   * `flag` 从 `msg.raw` 的 `anonymous.flag` 取。
   */


  /**
   * 禁言一个**匿名**发言者。
   *
   * 匿名消息的 `user_id` 统一是占位号（`80000000`），拿它禁言打不动任何人。
   * 必须用消息里的 `anonymous.flag`——这也是本方法存在的原因。
   *
   * `flag` 从 `msg.raw` 的 `anonymous.flag` 取。
   */
  async setGroupAnonymousBan(
    groupId: string,
    anonymousFlag: string,
    durationSec: number
  ): Promise<ApproveResult> {
    const gid = Number(groupId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };
    if (!anonymousFlag) return { ok: false, error: '缺少匿名 flag，无法禁言匿名成员' };

    const r = await this.call(
      'set_group_anonymous_ban',
      {
        group_id: gid,
        anonymous_flag: anonymousFlag,
        duration: Math.max(0, Math.floor(Number(durationSec) || 0)),
      },
      10_000
    );
    if (r.ok) log.account.info(`群 ${groupId} 匿名成员已禁言 ${durationSec}s`);
    else log.account.error('匿名禁言失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /** 改群名。同样只有管理员/群主能调。 */


  /**
   * 给成员设专属头衔（群聊里名字旁边那个）。
   *
   * `durationSec` 传 -1 表示永久。空 title 则是取消头衔。
   * 只有群主能给别人设；管理员只能给自己设。
   */
  async setGroupSpecialTitle(
    groupId: string,
    userId: string,
    title: string,
    durationSec = -1
  ): Promise<ApproveResult> {
    const gid = Number(groupId);
    const uid = Number(userId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };
    if (!Number.isFinite(uid)) return { ok: false, error: `QQ 号非法：${userId}` };

    const r = await this.call(
      'set_group_special_title',
      {
        group_id: gid,
        user_id: uid,
        special_title: title,
        duration: Math.floor(Number(durationSec) || -1),
      },
      10_000
    );
    if (r.ok) log.account.info(`群 ${groupId} ${userId} 头衔已设为「${title}」`);
    else log.account.error('设置专属头衔失败', { error: r.error });
    return { ok: r.ok, error: r.error };
  }

  /**
   * 群荣誉信息。
   *
   * 小群（实测 3 人）**全部为空**：`currentTalkative` 是 null，各 list 是 `[]`。
   * 这不是出错——荣誉需要足够的活跃成员才会产生。
   */


  /**
   * @全体 剩余次数。
   *
   * 想 @全体前先查这个，否则盲目调用会被平台拒绝（每群每天有硬上限）。
   * 实测返回值：群 20 次 / 自己 10 次。
   */
  async getGroupAtAllRemain(groupId: string): Promise<AtAllRemain | undefined> {
    const r = await this.call<{
      can_at_all?: boolean;
      remain_at_all_count_for_group?: number;
      remain_at_all_count_for_uin?: number;
    }>('get_group_at_all_remain', { group_id: Number(groupId) }, 10_000);
    if (!r.ok || !r.data) {
      log.account.warn(`取 @全体 剩余次数失败（群 ${groupId}）`, { error: r.error });
      return undefined;
    }
    return {
      canAtAll: r.data.can_at_all === true,
      remainForGroup: r.data.remain_at_all_count_for_group ?? 0,
      remainForSelf: r.data.remain_at_all_count_for_uin ?? 0,
    };
  }

  /** 当前被禁言的成员列表。全员没被禁言时返回空数组（实测 1ms）。 */
}
