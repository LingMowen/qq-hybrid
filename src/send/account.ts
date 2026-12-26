/**
 * 账号能力门面。
 *
 * 实现按领域拆在 `./account/` 下的 8 个类里（request/group/member/file/
 * message/send/profile/media），这里只做三件事：
 *
 * 1. 建一条 transport 和**一个共享的失败记录槽**，分给 8 个领域类；
 * 2. 暴露 `getLastError()` / `clearLastError()`；
 * 3. 把 50 个方法原样转发到对应领域。
 *
 * 为什么保留这一层转发：`PluginContext` 的 50 多个方法名是对插件的公开
 * 契约（`ctx.getGroupInfo(...)`）。如果让插件改写成
 * `ctx.account.group.getGroupInfo(...)`，是破坏性变更、插件代码也会变长。
 * 模块化要的是实现分文件，不是把公开 API 拆碎。
 */

import { AccountBase, createErrorSink } from './account/base.ts';
import type { ActionTransport } from './account/types.ts';
import type { RequestKind } from '../types/index.ts';
import { RequestApi } from './account/request.ts';
import { GroupApi } from './account/group.ts';
import { MemberApi } from './account/member.ts';
import { FileApi } from './account/file.ts';
import { MessageApi } from './account/message.ts';
import { SendApi } from './account/send.ts';
import { ProfileApi } from './account/profile.ts';
import { MediaApi } from './account/media.ts';

/**
 * 发送被 `onebot.allowSend` 挡下时给插件看的错误。
 *
 * 写这么长是因为它最终会出现在插件日志和群里（插件可能把失败原因发出来），
 * 必须让人一眼知道该改哪个字段，而不是去翻源码。
 */
export const ONEBOT_SEND_DISABLED =
  'QQ 号聊天发送已关闭（config.json 的 onebot.allowSend 为 false）。' +
  '需要真实账号发聊天消息就把它改成 true 再重启；@全体/@某人、撤回、禁言、踢人、审核、查询不受这个开关影响。';

/**
 * 消息段里是否含 `at`。
 *
 * 为什么按这个判：`@全体` 和「入群欢迎 @新人」都必须由普通 QQ 号发出
 * （官方腿不支持任意 @），所以它们天然走 `send_group_msg` 的消息段。
 * 如果按接口一刀切，禁掉发送就会把这两件事一起禁掉——那不是本次要的语义。
 * 不能因此认为这里的白名单很大：它只放行**含 at 段的消息段数组**，
 * 纯字符串和纯 text 段仍然被挡。
 */
function hasAtSegment(message: string | unknown[]): boolean {
  if (!Array.isArray(message)) return false;
  return message.some((seg) => Boolean(seg) && typeof seg === 'object'
    && (seg as { type?: unknown }).type === 'at');
}

/** 构造参数。 */
export interface OneBotAccountOptions {
  /**
   * 是否允许这个账号发消息。默认 false。
   *
   * 关掉只挡三个发送接口（send_group_msg / send_private_msg / send_msg），
   * 其余 47 个操作方法一律不受影响——这正是本次要求的语义：可以操作，
   * 但不能开口。
   */
  allowSend?: boolean;
}

export class OneBotAccount {
  /** 群成员管理与入群审核 */
  readonly request: RequestApi;
  /** 群本身：信息、公告、设置、@全体 */
  readonly group: GroupApi;
  /** 群成员：列表、详情、荣誉、禁言名单 */
  readonly member: MemberApi;
  /** 群文件 */
  readonly file: FileApi;
  /** 历史消息与消息查询 */
  readonly message: MessageApi;
  /** 发送与点赞 */
  readonly send: SendApi;
  /** 账号自身、好友、陌生人资料、资料卡点赞、最近会话 */
  readonly profile: ProfileApi;
  /** 媒体：语音、图片、登录凭据 */
  readonly media: MediaApi;

  /** 8 个领域共享的失败记录槽。 */
  private readonly sink = createErrorSink();

  /** 发送开关。挡在转发层，领域类不用各自判断。 */
  private readonly allowSend: boolean;

  constructor(transport: ActionTransport, opts: OneBotAccountOptions = {}) {
    this.allowSend = opts.allowSend ?? false;
    this.request = new RequestApi(transport, this.sink);
    this.group = new GroupApi(transport, this.sink);
    this.member = new MemberApi(transport, this.sink);
    this.file = new FileApi(transport, this.sink);
    this.message = new MessageApi(transport, this.sink);
    this.send = new SendApi(transport, this.sink);
    this.profile = new ProfileApi(transport, this.sink);
    this.media = new MediaApi(transport, this.sink);
  }

  /** 最近一次失败的调用；没有失败过则为 null。 */
  getLastError() {
    return this.sink.lastError;
  }

  /** 清掉失败记录。轮询类调用方每轮开始前清一次，就能判断本轮有没有踩到错。 */
  clearLastError(): void {
    this.sink.lastError = null;
  }

  // ---------- 群成员管理与入群审核 ----------
  banMember(groupId: string, userId: string | undefined, durationSec: number) {
    if (!Number.isFinite(durationSec)) return Promise.resolve({ ok: false, error: '禁言时长非法' });
    if (userId === undefined) return this.setGroupWholeBan(groupId, durationSec > 0);
    return this.request.banMember(groupId, userId, durationSec);
  }
  getDoubtFriendsAddRequest() {
    return this.request.getDoubtFriendsAddRequest();
  }
  getIgnoredAddRequests() {
    return this.request.getIgnoredAddRequests();
  }
  getPendingRequests() {
    return this.request.getPendingRequests();
  }
  handleRequest(
    kind: RequestKind,
    flag: string,
    approve: boolean,
    reason = ''
  ) {
    return this.request.handleRequest(kind, flag, approve, reason);
  }
  kickMember(groupId: string, userId: string, rejectAddRequest = false) {
    return this.request.kickMember(groupId, userId, rejectAddRequest);
  }
  leaveGroup(groupId: string, dismiss = false) {
    return this.request.leaveGroup(groupId, dismiss);
  }
  setGroupAddRequest(
    flag: string,
    subType: 'add' | 'invite',
    approve: boolean,
    reason?: string
  ) {
    return this.request.setGroupAddRequest(flag, subType, approve, reason);
  }
  setGroupCard(groupId: string, userId: string, card: string) {
    return this.request.setGroupCard(groupId, userId, card);
  }

  // ---------- 群本身：信息、公告、设置、@全体 ----------
  getGroupAtAllRemain(groupId: string) {
    return this.group.getGroupAtAllRemain(groupId);
  }
  getGroupInfo(groupId: string) {
    return this.group.getGroupInfo(groupId);
  }
  getGroupInfoEx(groupId: string) {
    return this.group.getGroupInfoEx(groupId);
  }
  getGroupNotice(groupId: string) {
    return this.group.getGroupNotice(groupId);
  }
  listGroups() {
    return this.group.listGroups();
  }
  setGroupAdmin(
    groupId: string,
    userId: string,
    enable: boolean
  ) {
    return this.group.setGroupAdmin(groupId, userId, enable);
  }
  setGroupAnonymous(groupId: string, enable: boolean) {
    return this.group.setGroupAnonymous(groupId, enable);
  }
  setGroupAnonymousBan(
    groupId: string,
    anonymousFlag: string,
    durationSec: number
  ) {
    return this.group.setGroupAnonymousBan(groupId, anonymousFlag, durationSec);
  }
  setGroupName(groupId: string, name: string) {
    return this.group.setGroupName(groupId, name);
  }
  setGroupSpecialTitle(
    groupId: string,
    userId: string,
    title: string,
    durationSec = -1
  ) {
    return this.group.setGroupSpecialTitle(groupId, userId, title, durationSec);
  }
  setGroupWholeBan(groupId: string, enable: boolean) {
    return this.group.setGroupWholeBan(groupId, enable);
  }

  // ---------- 群成员：列表、详情、荣誉、禁言名单 ----------
  getGroupHonorInfo(groupId: string) {
    return this.member.getGroupHonorInfo(groupId);
  }
  getGroupMemberInfo(groupId: string, userId: string) {
    return this.member.getGroupMemberInfo(groupId, userId);
  }
  getGroupMemberList(groupId: string) {
    return this.member.getGroupMemberList(groupId);
  }
  getGroupShutList(groupId: string) {
    return this.member.getGroupShutList(groupId);
  }

  // ---------- 群文件 ----------
  getGroupFileSystemInfo(groupId: string) {
    return this.file.getGroupFileSystemInfo(groupId);
  }
  getGroupFilesByFolder(groupId: string, folderId: string) {
    return this.file.getGroupFilesByFolder(groupId, folderId);
  }
  getGroupRootFiles(groupId: string) {
    return this.file.getGroupRootFiles(groupId);
  }

  // ---------- 历史消息与消息查询 ----------
  deleteMsg(messageId: string | number) {
    return this.message.deleteMsg(messageId);
  }
  getEssenceMsgList(groupId: string) {
    return this.message.getEssenceMsgList(groupId);
  }
  getForwardMsg(id: string) {
    return this.message.getForwardMsg(id);
  }
  getFriendMsgHistory(userId: string, count = 20) {
    return this.message.getFriendMsgHistory(userId, count);
  }
  getGroupMsgHistory(groupId: string, count = 20) {
    return this.message.getGroupMsgHistory(groupId, count);
  }
  getMsg(messageId: string | number) {
    return this.message.getMsg(messageId);
  }

  // ---------- 发送与点赞 ----------
  sendGroupMsg(
    groupId: string,
    message: string | unknown[]
  ) {
    // 含 @ 段的消息段属于「操作」（@全体、@新人提醒），不随发送开关关闭。
    if (!this.allowSend && !hasAtSegment(message)) {
      return Promise.resolve({ ok: false, error: ONEBOT_SEND_DISABLED, messageId: undefined });
    }
    return this.send.sendGroupMsg(groupId, message);
  }
  sendLike(userId: string, times = 10) {
    return this.send.sendLike(userId, times);
  }
  sendMsg(userId: string, message: string | unknown[]) {
    if (!this.allowSend) return Promise.resolve({ ok: false, error: ONEBOT_SEND_DISABLED, messageId: undefined });
    return this.send.sendMsg(userId, message);
  }
  sendPrivate(
    userId: string,
    message: string
  ) {
    if (!this.allowSend) return Promise.resolve({ ok: false, error: ONEBOT_SEND_DISABLED, messageId: undefined });
    return this.send.sendPrivate(userId, message);
  }

  // ---------- 账号自身、好友、陌生人资料、资料卡点赞、最近会话 ----------
  canSendImage() {
    return this.profile.canSendImage();
  }
  canSendRecord() {
    return this.profile.canSendRecord();
  }
  getFriendList() {
    return this.profile.getFriendList();
  }
  getLoginInfo() {
    return this.profile.getLoginInfo();
  }
  getProfileLike(userId?: string) {
    return this.profile.getProfileLike(userId);
  }
  getRecentContact(count = 10) {
    return this.profile.getRecentContact(count);
  }
  getStatus() {
    return this.profile.getStatus();
  }
  getStrangerInfo(userId: string, noCache = false) {
    return this.profile.getStrangerInfo(userId, noCache);
  }
  getUnidirectionalFriendList() {
    return this.profile.getUnidirectionalFriendList();
  }
  getVersionInfo() {
    return this.profile.getVersionInfo();
  }

  // ---------- 媒体：语音、图片、登录凭据 ----------
  getCredentials(domain?: string) {
    return this.media.getCredentials(domain);
  }
  getImage(file: string) {
    return this.media.getImage(file);
  }
  getRecord(file: string, outFormat = 'mp3') {
    return this.media.getRecord(file, outFormat);
  }
}

// 类型仍从 account.ts 汇出，插件的 import 路径不用改。
export * from './account/types.ts';
