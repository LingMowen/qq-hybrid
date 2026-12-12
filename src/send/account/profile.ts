/**
 * profile 领域：getLoginInfo, getStatus, getVersionInfo, canSendImage 等。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  CanSendResult,
  FetchedMessage,
  FriendProfile,
  LoginInfo,
  ProfileLike,
  ProtocolStatus,
  RawFriend,
  RawProfileLike,
  RawRecentContact,
  RawStranger,
  RawUnidirectional,
  RecentContact,
  StrangerProfile,
  UnidirectionalFriend,
  VersionInfo
} from './types.ts';
import {
  decodeBase64,
  mapFriend,
  mapStranger
} from './mappers.ts';

export class ProfileApi extends AccountBase {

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
  async getLoginInfo(): Promise<LoginInfo | undefined> {
    const r = await this.call<{ user_id?: number; nickname?: string }>(
      'get_login_info',
      {},
      5_000,
      '取登录信息'
    );
    if (!r.ok || !r.data) return undefined;
    return {
      userId: String(r.data.user_id ?? ''),
      nickname: r.data.nickname ?? '',
    };
  }

  /**
   * 协议端运行状态。
   *
   * `online` 为 true 但 `good` 为 false 是真实存在的中间态——协议端连着、
   * 但它自己认为不正常。只看 online 会漏掉这类「半死不活」。
   * `uptimeSec` 可以用来发现「协议端刚重启过」，从而知道内存态全丢了。
   */


  /**
   * 协议端运行状态。
   *
   * `online` 为 true 但 `good` 为 false 是真实存在的中间态——协议端连着、
   * 但它自己认为不正常。只看 online 会漏掉这类「半死不活」。
   * `uptimeSec` 可以用来发现「协议端刚重启过」，从而知道内存态全丢了。
   */
  async getStatus(): Promise<ProtocolStatus | undefined> {
    const r = await this.call<{ online?: boolean; good?: boolean; time?: number }>(
      'get_status',
      {},
      5_000
    );
    if (!r.ok || !r.data) {
      log.account.warn('取协议端状态失败', { error: r.error });
      return undefined;
    }
    return {
      online: r.data.online === true,
      good: r.data.good === true,
      uptimeSec: typeof r.data.time === 'number' ? r.data.time : 0,
    };
  }

  /**
   * 协议端名称与版本。
   *
   * 排查「某个 action 在我这儿是 unknown」时，第一件事就是确认协议端版本——
   * 实测本机是 NapCat 2.4.2-node / protocol v11，action 支持面随版本变化明显。
   */


  /**
   * 协议端名称与版本。
   *
   * 排查「某个 action 在我这儿是 unknown」时，第一件事就是确认协议端版本——
   * 实测本机是 NapCat 2.4.2-node / protocol v11，action 支持面随版本变化明显。
   */
  async getVersionInfo(): Promise<VersionInfo | undefined> {
    const r = await this.call<{
      app_name?: string;
      app_version?: string;
      protocol_version?: string;
    }>('get_version_info', {}, 5_000);
    if (!r.ok || !r.data) {
      log.account.warn('取版本信息失败', { error: r.error });
      return undefined;
    }
    return {
      appName: r.data.app_name ?? '',
      appVersion: r.data.app_version ?? '',
      protocolVersion: r.data.protocol_version ?? '',
    };
  }

  /**
   * 协议端能不能发图片。
   *
   * 返回 `{ok:false}` 表示这次没问出来（连接断了等），**不等于不能发**。
   * 别把两者混为一谈——「问不到」和「明确不行」在重试策略上完全不同。
   */


  /**
   * 协议端能不能发图片。
   *
   * 返回 `{ok:false}` 表示这次没问出来（连接断了等），**不等于不能发**。
   * 别把两者混为一谈——「问不到」和「明确不行」在重试策略上完全不同。
   */
  async canSendImage(): Promise<CanSendResult> {
    const r = await this.call<{ yes?: boolean }>('can_send_image', {}, 5_000);
    if (!r.ok || !r.data) return { ok: false, error: r.error };
    return { ok: true, yes: r.data.yes === true };
  }

  /** 协议端能不能发语音。语义同 canSendImage。 */


  /** 协议端能不能发语音。语义同 canSendImage。 */
  async canSendRecord(): Promise<CanSendResult> {
    const r = await this.call<{ yes?: boolean }>('can_send_record', {}, 5_000);
    if (!r.ok || !r.data) return { ok: false, error: r.error };
    return { ok: true, yes: r.data.yes === true };
  }

  // ------------------------------------------------------------------
  // 社交资料
  // ------------------------------------------------------------------

  /**
   * 好友列表（22 键）。
   *
   * 展示名应该优先用 `remark`（用户自己起的备注），没有才退回 nickname。
   * 实测本号好友数不多，返回很快；好友上千时要考虑缓存。
   */


  // ------------------------------------------------------------------
  // 社交资料
  // ------------------------------------------------------------------

  /**
   * 好友列表（22 键）。
   *
   * 展示名应该优先用 `remark`（用户自己起的备注），没有才退回 nickname。
   * 实测本号好友数不多，返回很快；好友上千时要考虑缓存。
   */
  async getFriendList(): Promise<FriendProfile[]> {
    const r = await this.call<RawFriend[]>('get_friend_list', {}, 20_000);
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn('取好友列表失败', { error: r.error });
      return [];
    }
    return r.data.map(mapFriend);
  }

  /**
   * 查一个陌生人的详细资料（35 键，字段最全的用户接口）。
   *
   * `noCache` 传 true 强制走服务端拿实时值；默认 false 允许协议端用缓存
   * （快，但可能拿到旧的等级/昵称）。
   *
   * 慢接口：要在消息回调里对每条消息都调会很拖，别这么干。
   */


  /**
   * 查一个陌生人的详细资料（35 键，字段最全的用户接口）。
   *
   * `noCache` 传 true 强制走服务端拿实时值；默认 false 允许协议端用缓存
   * （快，但可能拿到旧的等级/昵称）。
   *
   * 慢接口：要在消息回调里对每条消息都调会很拖，别这么干。
   */
  async getStrangerInfo(userId: string, noCache = false): Promise<StrangerProfile | undefined> {
    const r = await this.call<RawStranger>(
      'get_stranger_info',
      { user_id: Number(userId), no_cache: noCache },
      15_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`取陌生人资料失败（${userId}）`, { error: r.error });
      return undefined;
    }
    return mapStranger(r.data, userId);
  }

  /**
   * 点赞资料：总赞数 + 最近点赞的人。
   *
   * `userId` 省略时查自己。实测某号 532 赞。
   */


  /**
   * 点赞资料：总赞数 + 最近点赞的人。
   *
   * `userId` 省略时查自己。实测某号 532 赞。
   */
  async getProfileLike(userId?: string): Promise<ProfileLike | undefined> {
    const params: Record<string, unknown> = {};
    if (userId) params.user_id = Number(userId);

    const r = await this.call<RawProfileLike>('get_profile_like', params, 15_000);
    if (!r.ok || !r.data) {
      log.account.warn('取点赞资料失败', { error: r.error });
      return undefined;
    }

    const users = Array.isArray(r.data.favoriteInfo?.userInfos)
      ? r.data.favoriteInfo.userInfos.map((u) => ({
          userId: String(u.uin ?? ''),
          nickname: u.nick,
          time: u.lastTime,
        }))
      : [];

    return { totalCount: r.data.favoriteInfo?.totalCount, users };
  }

  /**
   * 最近联系人。
   *
   * `count` 默认 10。裁剪到 [1, 100]——协议端对超大值不做保护，
   * 传 1e6 会让它自己卡住。
   */


  /**
   * 最近联系人。
   *
   * `count` 默认 10。裁剪到 [1, 100]——协议端对超大值不做保护，
   * 传 1e6 会让它自己卡住。
   */
  async getRecentContact(count = 10): Promise<RecentContact[]> {
    const n = Math.max(1, Math.min(100, Math.floor(Number(count) || 10)));
    const r = await this.call<RawRecentContact[]>(
      'get_recent_contact',
      { count: n },
      10_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn('取最近联系人失败', { error: r.error });
      return [];
    }
    return r.data.map((c) => ({
      chatType: c.chat_type === 1 ? ('group' as const) : ('private' as const),
      targetId: String(c.peerUin ?? c.senderUin ?? ''),
      targetName: c.remark || c.peerName,
      lastMessageTime: c.lastestMsgTime,
      lastMessageSeq: c.lastestMsgSeq,
    }));
  }

  /**
   * 单向好友（我在对方的列表里，但对方不在我的列表里）。
   *
   * **协议端给的昵称是 base64**（实测 `6b6ZIOS6lSDllrUg772eIO+9niDvvZ4=`），
   * 这里已经解好；解码失败保留原文而不是丢空，否则排查时看不到任何线索。
   */


  /**
   * 单向好友（我在对方的列表里，但对方不在我的列表里）。
   *
   * **协议端给的昵称是 base64**（实测 `6b6ZIOS6lSDllrUg772eIO+9niDvvZ4=`），
   * 这里已经解好；解码失败保留原文而不是丢空，否则排查时看不到任何线索。
   */
  async getUnidirectionalFriendList(): Promise<UnidirectionalFriend[]> {
    const r = await this.call<RawUnidirectional[]>(
      'get_unidirectional_friend_list',
      {},
      10_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn('取单向好友失败', { error: r.error });
      return [];
    }
    return r.data.map((u) => ({
      userId: String(u.uin ?? u.uint64_uin ?? ''),
      nickname: decodeBase64(u.bytes_nick) || String(u.nickname ?? ''),
      age: u.uint32_age,
      sex: u.uint32_sex === 1 ? 'male' : u.uint32_sex === 2 ? 'female' : undefined,
      source: u.bytes_source ? decodeBase64(u.bytes_source) : undefined,
    }));
  }

  /**
   * 可疑的好友申请（协议端判定为风险的）。
   *
   * 和 `getPendingRequests` 的区别：那些是明确待审的，这些是**被协议端拦下的**。
   * 想批量清理骚扰申请时看这个。
   */
}
