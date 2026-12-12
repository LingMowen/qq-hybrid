/**
 * member 领域：getGroupMemberList, getGroupMemberInfo, getGroupHonorInfo, getGroupShutList。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import type { GroupMember } from '../../types/index.ts';
import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  GroupFile,
  GroupFolder,
  GroupHonorInfo,
  GroupShutMember,
  RawHonor,
  RawHonorUser,
  RawMember,
  RawShutMember
} from './types.ts';
import {
  normalizeMember
} from './mappers.ts';

export class MemberApi extends AccountBase {

  async getGroupMemberList(groupId: string): Promise<GroupMember[]> {
    const r = await this.call<RawMember[]>(
      'get_group_member_list',
      { group_id: Number(groupId) },
      15_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn(`取群成员列表失败（群 ${groupId}）`, { error: r.error });
      return [];
    }
    return r.data.map(normalizeMember);
  }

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


  /**
   * 查单个群成员。
   *
   * 比「拉全量再 find」快一个量级，但要传 no_cache:false 才拿实时数据——
   * 否则有些实现会回缓存，踢完人再查身份会拿到旧值。
   */
  async getGroupMemberInfo(groupId: string, userId: string): Promise<GroupMember | undefined> {
    const r = await this.call<RawMember>(
      'get_group_member_info',
      { group_id: Number(groupId), user_id: Number(userId), no_cache: false }
    );
    if (!r.ok || !r.data) {
      log.account.warn(`取群成员失败（群 ${groupId} / 用户 ${userId}）`, { error: r.error });
      return undefined;
    }
    return normalizeMember(r.data);
  }

  // ── 群文件 ────────────────────────────────────────────
  //
  // 这两个接口是**慢接口**，慢在协议端要现查 QQ 服务器，不在网络：
  // 空群 90ms，14 个文件 128ms，364 个文件 / 5.1GB 实测 3655ms，
  // 647 个文件 / 6.9GB 实测 6261ms，和文件数、总大小近似线性。
  // 默认 10 秒超时对上一千文件的大群会直接掐断，所以固定给 20 秒。
  //
  // 刻意不做缓存、不做轮询：群文件变动不频繁，但真变动时插件必须看到新结果，
  // 缓存只会让「刚上传的文件查不到」。需要列表就用一次查一次，
  // 慢的代价如实暴露给调用方，由插件自己决定要不要在后台异步做。

  /**
   * 查群文件根目录。
   *
   * 返回结构里 **files 和 folders 是两个独立数组**，不是混在一起再带一个类型标记：
   * `{files: GroupFile[], folders: GroupFolder[]}`。两者字段也不同
   * （folder 有 total_file_count / last_uploader，file 有 file_size / busid），
   * 合并会让一半字段永远是 undefined。空目录回两个空数组，不是 null。
   *
   * 大群耗时见上方注释（最长实测 6261ms），超时给 20 秒。
   */


  /**
   * 群荣誉信息。
   *
   * 小群（实测 3 人）**全部为空**：`currentTalkative` 是 null，各 list 是 `[]`。
   * 这不是出错——荣誉需要足够的活跃成员才会产生。
   */
  async getGroupHonorInfo(groupId: string): Promise<GroupHonorInfo | undefined> {
    const r = await this.call<RawHonor>(
      'get_group_honor_info',
      { group_id: Number(groupId), type: 'all' },
      15_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`取群荣誉失败（群 ${groupId}）`, { error: r.error });
      return undefined;
    }
    const d = r.data;
    const mapTalk = (a?: RawHonorUser[]) =>
      Array.isArray(a)
        ? a.map((u) => ({
            userId: String(u.uin ?? ''),
            nickname: u.name,
            avatar: u.avatar,
            dayCount: u.day_count,
          }))
        : [];
    const mapPlain = (a?: RawHonorUser[]) =>
      Array.isArray(a)
        ? a.map((u) => ({ userId: String(u.uin ?? ''), nickname: u.name, avatar: u.avatar }))
        : [];

    return {
      currentTalkative: d.current_talkative
        ? {
            userId: String(d.current_talkative.uin ?? ''),
            nickname: d.current_talkative.name,
            avatar: d.current_talkative.avatar,
            dayCount: d.current_talkative.day_count,
          }
        : undefined,
      talkativeList: mapTalk(d.talkative_list),
      performerList: mapPlain(d.performer_list),
      legendList: mapPlain(d.legend_list),
      strongNewbieList: mapPlain(d.strong_newbie_list),
      emotionList: mapPlain(d.emotion_list),
    };
  }

  /**
   * 群文件系统容量。
   *
   * 只用 107–139ms，比 getGroupRootFiles（3 秒级）快得多——
   * 想判断「文件多不多」先用它，别直接拉全量列表。实测某群 364 文件 / 5.12GB / 10GB。
   */


  /** 当前被禁言的成员列表。全员没被禁言时返回空数组（实测 1ms）。 */
  async getGroupShutList(groupId: string): Promise<GroupShutMember[]> {
    const r = await this.call<RawShutMember[]>(
      'get_group_shut_list',
      { group_id: Number(groupId) },
      10_000
    );
    if (!r.ok || !Array.isArray(r.data)) {
      log.account.warn(`取禁言列表失败（群 ${groupId}）`, { error: r.error });
      return [];
    }
    return r.data.map((m) => ({
      userId: String(m.user_id ?? ''),
      nickname: m.nickname,
      shutUpTime: m.shut_up_time,
    }));
  }

  /**
   * 取语音文件。
   *
   * **前提：这个语音必须在协议端的缓存里**。传一个从没收到过的 file id 会报
   * `record not found in cache`——这不是 bug，是 OneBot 的设计（它只转码自己
   * 下载过的文件）。所以正确用法是：先从收到的消息里拿 file id，再立刻调这里。
   *
   * 依赖 ffmpeg：协议端要能把 silk 转成请求的格式，没装会失败。
   *
   * @param file     消息段里的 `file` 字段（不是文件名，是协议端的 file id）
   * @param outFormat 目标格式，默认 mp3
   */
}
