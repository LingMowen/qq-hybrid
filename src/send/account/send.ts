/**
 * send 领域：sendPrivate, sendGroupMsg, sendMsg, sendLike。
 *
 * 由 account.ts 拆出，方法体原样保留。继承 AccountBase 拿到 call() 与失败记录。
 */

import { mapMessage } from './mappers.ts';
import { AccountBase } from './base.ts';
import { log } from '../../core/log.ts';
import type {
  SendMsgResult
} from './types.ts';

export class SendApi extends AccountBase {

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
  async sendPrivate(
    userId: string,
    message: string
  ): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    const r = await this.call<{ message_id?: number | string }>(
      'send_private_msg',
      { user_id: Number(userId), message }
    );
    if (!r.ok) {
      log.account.warn(`私聊发送失败（用户 ${userId}）`, { error: r.error });
      return { ok: false, error: r.error };
    }
    return { ok: true, messageId: r.data?.message_id === undefined ? undefined : String(r.data.message_id) };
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
  async sendGroupMsg(
    groupId: string,
    message: string | unknown[]
  ): Promise<SendMsgResult> {
    const gid = Number(groupId);
    if (!Number.isFinite(gid)) return { ok: false, error: `群号非法：${groupId}` };

    const r = await this.call<{ message_id?: number }>(
      'send_group_msg',
      { group_id: gid, message },
      15_000
    );
    if (!r.ok) {
      log.account.error('发群消息失败', { error: r.error });
      return { ok: false, error: r.error };
    }
    return {
      ok: true,
      messageId:
        r.data?.message_id === undefined ? undefined : String(r.data.message_id),
    };
  }

  /**
   * 用真实账号发私聊消息。
   *
   * 与官方腿的 sendPrivate(userOpenid) 不同，这里收的是 **QQ 号**。
   * 两者同时存在是有意的：官方腿能带按钮/模板，这条腿不受官方配额和好友关系限制。
   */


  /**
   * 用真实账号发私聊消息。
   *
   * 与官方腿的 sendPrivate(userOpenid) 不同，这里收的是 **QQ 号**。
   * 两者同时存在是有意的：官方腿能带按钮/模板，这条腿不受官方配额和好友关系限制。
   */
  async sendMsg(userId: string, message: string | unknown[]): Promise<SendMsgResult> {
    const uid = Number(userId);
    if (!Number.isFinite(uid)) return { ok: false, error: `QQ 号非法：${userId}` };

    const r = await this.call<{ message_id?: number }>(
      'send_msg',
      { message_type: 'private', user_id: uid, message },
      15_000
    );
    if (!r.ok) {
      log.account.error('发私聊消息失败', { error: r.error });
      return { ok: false, error: r.error };
    }
    return {
      ok: true,
      messageId:
        r.data?.message_id === undefined ? undefined : String(r.data.message_id),
    };
  }

  /**
   * 撤回一条消息（走真实账号）。
   *
   * 时限由协议端/QQ 决定（通常 2 分钟），超时会失败。
   * 官方腿另有 deleteGroupMessage 收 group_openid + messageId，是两套不同的 ID。
   */


  /**
   * 给好友的资料卡点赞。
   *
   * `times` 默认 10，钳制到 [1, 10]——**QQ 侧硬上限就是每天 10 次**，
   * 传更多只会白失败。超出时这里静默收敛到 10，不打日志（调用方本来也改不了）。
   */
  async sendLike(userId: string, times = 10): Promise<SendMsgResult> {
    const uid = Number(userId);
    if (!Number.isFinite(uid)) return { ok: false, error: `QQ 号非法：${userId}` };
    const n = Math.max(1, Math.min(10, Math.floor(Number(times) || 10)));

    const r = await this.call('send_like', { user_id: uid, times: n }, 10_000);
    if (!r.ok) {
      log.account.warn(`点赞失败（${userId}）`, { error: r.error });
      return { ok: false, error: r.error };
    }
    return { ok: true };
  }

  /**
   * 拉私聊历史消息。
   *
   * 返回结构和 `getGroupMsgHistory()` 一致（同一个 mapMessage），
   * 所以插件处理群聊/私聊历史可以共用一段代码。
   * `count` 裁剪到 [1, 100]。
   */
}
