/**
 * message 领域：getMsg, getGroupMsgHistory, getFriendMsgHistory, getEssenceMsgList 等。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import { extractText } from '../../recv/onebot.ts';
import { mapMessage } from './mappers.ts';
import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  EssenceMsg,
  FetchedMessage,
  ForwardNode,
  RawEssenceMsg,
  RawMessage,
  SendMsgResult
} from './types.ts';

export class MessageApi extends AccountBase {

  /**
   * 按消息 ID 查一条消息。
   *
   * 这是「插件只拿到一个 message_id，却要还原那条消息」的唯一一条路——
   * 实时事件里带的是完整消息体，但从数据库/映射表里翻出来的旧 id 就只剩一个数字。
   *
   * 实测 0–1ms，和上面两个群文件接口不是一个量级，用默认超时足够。
   * `message_id` 传数字或字符串都行（两种都实测通过），内部统一转字符串。
   *
   * 查不到（id 不存在 / 已经过期）时协议端回 `retcode:100 "message not found"`，
   * 这里返回 undefined 并记一条 warn——和 getGroupMemberInfo 的口径一致。
   * 需要区分「查失败」和「不存在」的调用方，看日志里的 error 字段。
   */
  async getMsg(messageId: string | number): Promise<FetchedMessage | undefined> {
    const r = await this.call<RawMessage>('get_msg', {
      message_id: String(messageId),
    });
    if (!r.ok || !r.data) {
      log.account.warn(`查消息失败（message_id=${messageId}）`, { error: r.error });
      return undefined;
    }
    const d = r.data;
    return {
      messageId: String(d.message_id ?? messageId),
      messageSeq: typeof d.message_seq === 'number' ? d.message_seq : undefined,
      time: typeof d.time === 'number' ? d.time : undefined,
      messageType: d.message_type,
      subType: d.sub_type,
      groupId: d.group_id === undefined ? undefined : String(d.group_id),
      groupName: d.group_name,
      userId: d.user_id === undefined ? undefined : String(d.user_id),
      nickname: d.sender?.nickname,
      card: d.sender?.card,
      role:
        d.sender?.role === 'owner' || d.sender?.role === 'admin'
          ? d.sender.role
          : d.sender?.role === 'member'
            ? 'member'
            : undefined,
      text: extractText(d.message, d.raw_message),
      raw: d.raw_message,
      segments: Array.isArray(d.message) ? d.message : undefined,
      anonymous: d.anonymous ?? undefined,
    };
  }

  /**
   * 拉取群历史消息。
   *
   * `count` 是**本次拉取条数**（协议端上限通常是 20–100，给大了会被截断），
   * 不含分页游标——这个 action 不支持往前翻页，只能拿最近 N 条。
   * 要更早的只能靠 `message_seq` 反复调 `get_msg`，代价高。
   *
   * 返回的消息和 `getMsg()` 同构（同一套 14 键），所以复用同一个映射。
   * 实测 93ms。
   */


  /**
   * 拉取群历史消息。
   *
   * `count` 是**本次拉取条数**（协议端上限通常是 20–100，给大了会被截断），
   * 不含分页游标——这个 action 不支持往前翻页，只能拿最近 N 条。
   * 要更早的只能靠 `message_seq` 反复调 `get_msg`，代价高。
   *
   * 返回的消息和 `getMsg()` 同构（同一套 14 键），所以复用同一个映射。
   * 实测 93ms。
   */
  async getGroupMsgHistory(groupId: string, count = 20): Promise<FetchedMessage[]> {
    const r = await this.call<{ messages?: RawMessage[] }>(
      'get_group_msg_history',
      { group_id: groupId, count },
      15_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`拉历史消息失败（group=${groupId}）`, { error: r.error });
      return [];
    }
    const list = r.data.messages ?? [];
    return list.map((d) => mapMessage(d));
  }

  /**
   * 群精华消息列表。
   *
   * 实测某群 34 条 / 596ms——比想象中慢，因为它要把每条精华的完整消息体都取回来。
   * `content` 是消息段数组，用 `extractText` 归一化，规则和实时消息一致。
   *
   * 注意 `messageId` 在这里是**精华记录自己的 id**（样例 `410571278`），
   * 和 `msgSeq` 不是一回事：`msgSeq` 才是群内消息序号。
   */


  /**
   * 拉私聊历史消息。
   *
   * 返回结构和 `getGroupMsgHistory()` 一致（同一个 mapMessage），
   * 所以插件处理群聊/私聊历史可以共用一段代码。
   * `count` 裁剪到 [1, 100]。
   */
  async getFriendMsgHistory(userId: string, count = 20): Promise<FetchedMessage[]> {
    const uid = Number(userId);
    if (!Number.isFinite(uid)) return [];
    const n = Math.max(1, Math.min(100, Math.floor(Number(count) || 20)));

    const r = await this.call<{ messages?: RawMessage[] }>(
      'get_friend_msg_history',
      { user_id: uid, count: n },
      20_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`取私聊历史失败（${userId}）`, { error: r.error });
      return [];
    }
    const list = Array.isArray(r.data.messages) ? r.data.messages : [];
    return list.map((m) => mapMessage(m));
  }

  // ------------------------------------------------------------------
  // 群管理（补充）
  // ------------------------------------------------------------------

  /**
   * 全员禁言开关。
   *
   * 管理员/群主才能调。`enable:true` 后普通成员全部不能发言，
   * 管理员和群主通常不受影响（取决于协议端实现）。
   */


  /**
   * 群精华消息列表。
   *
   * 实测某群 34 条 / 596ms——比想象中慢，因为它要把每条精华的完整消息体都取回来。
   * `content` 是消息段数组，用 `extractText` 归一化，规则和实时消息一致。
   *
   * 注意 `messageId` 在这里是**精华记录自己的 id**（样例 `410571278`），
   * 和 `msgSeq` 不是一回事：`msgSeq` 才是群内消息序号。
   */
  async getEssenceMsgList(groupId: string): Promise<EssenceMsg[]> {
    const r = await this.call<RawEssenceMsg[]>(
      'get_essence_msg_list',
      { group_id: groupId },
      20_000
    );
    if (!r.ok || !r.data) {
      log.account.warn(`拉群精华失败（group=${groupId}）`, { error: r.error });
      return [];
    }
    return r.data.map((d) => ({
      msgSeq: d.msg_seq,
      msgRandom: d.msg_random,
      senderId: String(d.sender_id ?? ''),
      senderNick: d.sender_nick,
      senderTime: d.sender_time,
      operatorId: d.operator_id === undefined ? undefined : String(d.operator_id),
      operatorNick: d.operator_nick,
      operatorTime: d.operator_time,
      messageId: String(d.message_id ?? ''),
      text: extractText(d.content, undefined),
      segments: Array.isArray(d.content) ? d.content : undefined,
    }));
  }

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


  /**
   * 撤回一条消息（走真实账号）。
   *
   * 时限由协议端/QQ 决定（通常 2 分钟），超时会失败。
   * 官方腿另有 deleteGroupMessage 收 group_openid + messageId，是两套不同的 ID。
   */
  async deleteMsg(messageId: string | number): Promise<SendMsgResult> {
    const r = await this.call('delete_msg', { message_id: Number(messageId) }, 10_000);
    if (!r.ok) {
      log.account.warn(`撤回消息失败（${messageId}）`, { error: r.error });
      return { ok: false, error: r.error };
    }
    return { ok: true };
  }

  /**
   * 展开一条合并转发消息。
   *
   * `id` 必须是 **forward 段的 `id`**（形如 `abcdef...`），不是消息 ID。
   * 从收到的消息里取：`msg.raw.message` 里 type==='forward' 那一段的 data.id。
   */


  /**
   * 展开一条合并转发消息。
   *
   * `id` 必须是 **forward 段的 `id`**（形如 `abcdef...`），不是消息 ID。
   * 从收到的消息里取：`msg.raw.message` 里 type==='forward' 那一段的 data.id。
   */
  async getForwardMsg(id: string): Promise<ForwardNode[]> {
    const r = await this.call<{
      messages?: Array<{
        sender?: { nickname?: string; user_id?: number };
        time?: number;
        content?: unknown;
        raw_message?: string;
      }>;
    }>('get_forward_msg', { id }, 15_000);
    if (!r.ok || !r.data) {
      log.account.warn(`展开合并转发失败（${id}）`, { error: r.error });
      return [];
    }
    const list = Array.isArray(r.data.messages) ? r.data.messages : [];
    return list.map((n) => ({
      senderName: n.sender?.nickname,
      senderId: n.sender?.user_id === undefined ? undefined : String(n.sender.user_id),
      time: n.time,
      content: extractText(n.content, n.raw_message),
      segments: Array.isArray(n.content) ? n.content : undefined,
    }));
  }

  /**
   * 给好友的资料卡点赞。
   *
   * `times` 默认 10，钳制到 [1, 10]——**QQ 侧硬上限就是每天 10 次**，
   * 传更多只会白失败。超出时这里静默收敛到 10，不打日志（调用方本来也改不了）。
   */
}
