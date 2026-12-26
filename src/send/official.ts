/**
 * 官方发送端。
 *
 * 这是整个框架唯一碰 openid 的地方。业务层只说「发到群 1106748379」，
 * 这里负责查映射换成 group_openid。
 *
 * 底线：映射查不到就**拒绝发送**，不猜。
 * 发错群意味着消息进了别人的群且收不回来，比发不出去严重得多。
 */

import type { SendResult, ChatKind, Keyboard } from '../types/index.ts';
import { createHash } from 'node:crypto';
import { log } from '../core/log.ts';
import { GROUP_INACTIVE } from '../route/group-access.ts';
import { SendLimiter } from './limits.ts';
import { describeError } from './errors.ts';
import { fetchWithTimeout } from '../core/http.ts';
import { TokenManager } from '../core/token.ts';
import type { MappingStore } from '../route/mapping.ts';

const DEFAULT_API = 'https://api.bot.qq.com';

/**
 * 官方侧用户基本信息。
 *
 * 实测返回（2026-12-11）：
 *   {"username":"凌墨问","allow_proactive_msg":true,"avatar":"https://thirdqq.qlogo.cn/..."}
 *
 * **不含 QQ 号**，`user_openid` 也不在返回里（要用调用时传的那个）。
 */
/**
 * 富媒体类型，对应官方 `file_type`。
 *
 * 超过软限制会**降级成文件类型**上传（图片 >20MB 会变成附件卡片），
 * 超过硬限制直接报错。发大图前最好自己先判断。
 */
/**
 * 把「可能是 QQ 群号，也可能是 group_openid」的入参统一成 openid。
 *
 * 为什么需要：官方侧的事件只带 `group_openid`，而插件里习惯传 QQ 群号。
 * 两种写法都得能用，否则配对没成功的群就彻底批不了入群申请。
 *
 * 靠格式区分是安全的：openid 是 32 位大写十六进制，QQ 号是纯数字，
 * 不会互相误判。
 */
export function resolveGroupOpenid(
  mapping: { byGroupId: (id: string) => { group_openid?: string } | undefined },
  idOrOpenid: string
): string | undefined {
  const raw = String(idOrOpenid ?? '').trim();
  if (!raw) return undefined;
  // 已经是 openid 就直接用
  if (/^[0-9A-F]{32}$/i.test(raw)) return raw;
  return mapping.byGroupId(raw)?.group_openid;
}

/** 机器人在某个群里的状态（`GET /v2/groups/{openid}/bot_state`）。 */
export interface BotState {
  /** 机器人自己的 openid。 */
  memberOpenid?: string;
  /** 入群时间（RFC3339）。 */
  joinedAt?: string;
  /** 是否接受主动推送。单聊窗口外主动发消息要看这个。 */
  allowProactiveMsg?: boolean;
  /**
   * 群内接收消息的设置——**这是档位的权威来源**，不用再发探针消息去猜。
   *
   * - `all`：收到全部群消息 → L1
   * - `only_mention`：只收到 @ 自己的 → L2
   * - `mention_and_context`：@ 自己 + 上下文 → L2
   *
   * 收不到任何事件的 L3 在这里**看不出来**（接口只会返回这三种之一），
   * 所以 L3 仍然只能靠「发了消息却没有任何回应」来判定。
   */
  recvMsgSetting?: 'all' | 'only_mention' | 'mention_and_context';
  /** 机器人在群里的角色：member 普通成员 / admin 管理员 / owner 群主。 */
  memberRole?: 'member' | 'admin' | 'owner';
}

/** 一条待审批的入群申请（官方侧）。 */
export interface JoinRequest {
  join_request_id?: string;
  risk_tips?: string;
  union_openid?: string;
  member_openid?: string;
  username?: string;
  apply_at?: string;
  apply_source?: 'self_apply' | 'invited';
  invited_by?: string;
  bot?: boolean;
  verify_info?: {
    method?: string;
    verify_message?: string;
    review_qa_list?: Array<{ question?: string; answer?: string }>;
  };
}

export type MediaFileType =
  | 1 // 图片：png / jpg（软限 20MB）
  | 2 // 视频：mp4（软限 30MB）
  | 3 // 语音：silk（软限 20MB）
  | 4; // 文件：任意（软限 200MB）

/** 上传成功后的引用信息。`file_info` 是发消息时要带的那串。 */
export interface UploadedMedia {
  /** 发 `msg_type=7` 时放进 `media.file_info` 的值。约 1KB 长，别记进日志。 */
  fileInfo: string;
  /** 平台内部文件 id，调试用。 */
  fileUuid?: string;
}

export interface OfficialUserInfo {
  userOpenid: string;
  username?: string;
  avatar?: string;
  /**
   * 该用户是否允许机器人主动私聊。
   *
   * 这个字段很关键：官方单聊受「被动回复窗口」限制，窗口外主动发要这个为 true。
   * 为 false 时不要硬发——会被平台拒掉，且可能计入风控。
   */
  allowProactiveMsg?: boolean;
}

/**
 * 官方侧群基本信息。
 *
 * 实测返回（2026-12-11，群 1106748379）：
 *   {"group_openid":"C647...","group_name":"2","group_finger_memo":"",
 *    "group_class_text":"游戏","group_tags":[],"group_member_num":3,"union_group_openid":""}
 *
 * 注意字段名与直觉不同：是 `group_finger_memo` 不是 fingerprint，
 * 是 `group_member_num` 不是 member_count。
 */
export interface OfficialGroupInfo {
  groupOpenid: string;
  groupName?: string;
  /** 群备注/指纹备忘。同一个人在群里设的备注，不是群号。 */
  groupFingerMemo?: string;
  /** 群分类文字（如「游戏」）。 */
  groupClassText?: string;
  /** 群标签。实测为空数组。 */
  groupTags?: string[];
  /** 当前群成员数。 */
  groupMemberNum?: number;
  /** 互联群体系下的统一 openid。实测为空串。 */
  unionGroupOpenid?: string;
}

/** 指令面板里的一个元素。 */
export interface CommandPanelItem {
  /** `command` 点击后把 `name` 填进输入框；`link` 打开 `link`。 */
  type: 'command' | 'link';
  /** **最多 14 字符**（约 7 个汉字）。type=command 时它就是要发的那条指令。 */
  name: string;
  /** 最多 30 字符（约 15 个汉字）。 */
  desc?: string;
  /** true 时只有群/频道管理员能点。 */
  only_admin?: boolean;
  /** 仅 type=link。 */
  link?: string;
}

/** 被动回复的上下文。带了这个才计入被动回复额度。 */
export interface ReplyContext {
  /** 被动回复的消息 ID。 */
  msgId?: string;
  /** 被动回复的事件 ID。支持 INTERACTION_CREATE / GROUP_ADD_ROBOT / GROUP_MSG_RECEIVE。 */
  eventId?: string;
  /** 同一 msg_id 的回复序号，默认 1。重复的 msg_id+msg_seq 会发送失败。 */
  msgSeq?: number;
  /**
   * 这条是被群主/管理员触发的。
   *
   * 群级频控（每分钟 N 条）把管理员触发的那部分排除在外——他让机器人说话，
   * 那就该说话，不该被插件自己的防刷闸卡住。判定依据是消息事件自带的
   * `role`，拿不到就当普通成员（宁可多限一条，也不放开闸门）。
   */
  fromAdmin?: boolean;
  /**
   * 允许和刚发过的内容重复。
   *
   * 只给「内容固定、重复本身就是意义」的消息用：整点报时、每日签到提醒。
   * 别拿它当免死金牌——路径一变（比如带上了时间戳），去重本来就拦不住。
   */
  allowRepeat?: boolean;
}

export interface OfficialSendOptions {
  groupAllowed?: (groupIdOrOpenid: string) => Promise<boolean>;
  tokens: TokenManager;
  mapping: MappingStore;
  /**
   * 发送成功后的回调，用于让上层记录「这条是我们发的」。
   *
   * 记这一笔是为了抑制回声：官方机器人发出的话，从 OneBot 侧还会再看一次，
   * 不识别出来就会自激。这里只上报事实，不做判断。
   */
  onSent?: (groupId: string, text: string) => void;
  /**
   * 接口根地址，默认官方 `https://api.bot.qq.com`。
   *
   * 留这个口子只为一件事：让测试能把请求指到本地服务器，从而真正验证
   * 「非 JSON 响应」与「主动消息不重试」这两条行为。生产代码不要传。
   */
  apiBase?: string;
}

/**
 * 生成带本地时区偏移的 RFC3339 时间串（如 2026-08-05T11:23:05+08:00）。
 *
 * 不用 toISOString()：它给的是 UTC、Z 结尾，虽然也合规，但平台示例全是
 * 带偏移的写法。禁言是「到点必须准确解除」的动作，少一层换算猜测更好。
 */
function rfc3339(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export class OfficialSender {
  private readonly opts: OfficialSendOptions;

  /** 接口根地址，见 `OfficialSendOptions.apiBase`。末尾斜杠已去掉。 */
  private readonly apiBase: string;

  /** 配额与频控。主动消息和被动回复分开算。 */
  private readonly limiter = new SendLimiter();

  /** 每条被动回复用过的最大 msg_seq，按 msg_id 记。 */
  private readonly seqByMsg = new Map<string, number>();

  /**
   * 机器人自己发出的消息 id。
   *
   * 这些 id **绝对不能**再拿去当被动回复锚点（平台校验归属，会报 40034024）。
   * 上限 2000 条，超出丢最旧的——被动回复窗口本身只有 60 分钟。
   */
  private readonly selfMessageIds = new Set<string>();

  /**
   * 被平台拦过「主动消息」的群（40034105）。
   *
   * 平台没有查询接口，这个状态只能撞一次错误学回来：群主关掉「机器人主动在
   * 群聊内发言」之后，任何不带 msg_id 的群消息都会被拒。之后只要有一次主动
   * 消息成功，就说明开关被打开了，立刻清掉。
   * 授权指引靠它决定「权限没开时还要不要再提醒群主」。
   */
  private readonly proactiveStateByGroup = new Map<string, 'blocked' | 'ok'>();

  /**
   * 记下这个群的主动消息还能不能发。
   *
   * 只看主动消息：被动回复成功不代表主动能发，拿它当判据会把真正的问题盖住。
   */
  private noteProactive(groupId: string, isPassive: boolean, res: SendResult): void {
    if (isPassive) return;
    const gid = String(groupId);
    if (res.ok) {
      if (this.proactiveStateByGroup.get(gid) === 'blocked') {
        log.send.info(`群 ${gid} 的主动消息恢复了`);
      }
      this.proactiveStateByGroup.set(gid, 'ok');
      return;
    }
    if (!(res.error ?? '').includes('40034105')) return;
    if (this.proactiveStateByGroup.get(gid) === 'blocked') return;
    this.proactiveStateByGroup.set(gid, 'blocked');
    log.send.warn(`群 ${gid} 的主动消息被平台拦下（40034105），之后只能被动回复`, {
      hint: '群主需在手机 QQ 的机器人资料卡里打开「机器人主动在群聊内发言」',
    });
  }

  /**
   * 这个群的主动消息现在处于什么状态。
   *
   * `unknown` 是刚启动、还没发过主动消息时的真实状态，不能当成 `ok`：
   * 当成 ok 会让授权指引在开关其实关着时一声不吭。
   */
  proactiveState(groupId: string): 'blocked' | 'ok' | 'unknown' {
    return this.proactiveStateByGroup.get(String(groupId)) ?? 'unknown';
  }

  constructor(opts: OfficialSendOptions) {
    this.opts = opts;
    this.apiBase = (opts.apiBase ?? DEFAULT_API).replace(/\/+$/, '');
  }

  /**
   * 发群消息。
   *
   * @param groupId QQ 群号（不是 openid）。内部查映射。
   */
  /**
   * 官方通道对某个群还剩多少主动消息额度。
   *
   * 给上层判断「该不该提前回退到 QQ 号」用。`effective` 是三个维度里最小的那个，
   * 也就是真正还能发几条。
   */
  remainingQuota(relation: string): { global: number; perRelation: number; daily: number; effective: number } {
    return this.limiter.remaining(relation);
  }

  async sendGroup(
    groupId: string,
    text: string,
    reply?: ReplyContext,
    keyboard?: Keyboard
  ): Promise<SendResult> {
    if (this.opts.groupAllowed && !(await this.opts.groupAllowed(String(groupId)))) {
      return { ok: false, error: GROUP_INACTIVE };
    }
    const link = this.opts.mapping.byGroupId(groupId);

    if (!link) {
      // 这是最重要的一条告警。没有映射时绝不能瞎猜。
      log.send.error(`拒绝发送：群 ${groupId} 没有 openid 映射`, {
        hint: '请由可信操作者核对群号与群 openid 后调用 confirmMapping 确认绑定',
      });
      return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
    }

    // L3 群能发但不会有任何回音，提前说明免得以为是 bug
    if (link.capability === 'L3') {
      log.send.warn(`群 ${groupId} 是 L3 档（官方侧收不到任何事件），发出后不会有互动`);
    }

    const fields = this.replyFields(reply);
    const isPassive = Boolean(fields.msg_id || fields.event_id);
    const body: Record<string, unknown> = {
      msg_type: 0,
      content: text,
      ...fields,
    };
    // 挂按钮：群里消息可以带 keyboard，用户点了会推 INTERACTION_CREATE
    if (keyboard) body.keyboard = keyboard;

    const res = await this.withReservation(groupId, isPassive, () => this.post(
      `/v2/groups/${encodeURIComponent(link.group_openid)}/messages`,
      body,
      isPassive
    ));

    this.noteProactive(groupId, isPassive, res);

    // 上报「这条是我发的」，供上层抑制回声
    if (res.ok) {
      this.opts.onSent?.(groupId, text);
    }

    return res;
  }

  /**
   * 发单聊消息（私聊）。
   *
   * 这个主要用于「群消息的私聊回复」——用群消息的 msg_id 调单聊接口，
   * 私聊回复该群消息的发送者。要求该用户与机器人是好友关系。
   */
  async sendPrivate(
    userOpenid: string,
    text: string,
    reply?: ReplyContext,
    keyboard?: Keyboard
  ): Promise<SendResult> {
    const fields = this.replyFields(reply);
    const isPassive = Boolean(fields.msg_id || fields.event_id);
    const body: Record<string, unknown> = {
      msg_type: 0,
      content: text,
      ...fields,
    };
    if (keyboard) body.keyboard = keyboard;

    const res = await this.withReservation(userOpenid, isPassive, () => this.post(
      `/v2/users/${encodeURIComponent(userOpenid)}/messages`,
      body,
      isPassive
    ));
    return res;
  }

  /**
   * 把**公网可访问的 URL** 上传成群聊富媒体，返回 file_info。
   *
   * 走官方的「URL 上传」通道，平台自己去下载转存。
   * 不需要分片那四步——那条路只在文件在本地、或超过单次上限时才需要。
   *
   * 实测 2026-12-11：HTTP 200 / ~1s，返回 `{file_uuid, file_info}`。
   */
  /**
   * 拉取待审批的入群申请。
   *
   * **要求机器人是群管理员**，否则平台会直接拒。这和收发消息不一样：
   * 发消息只要机器人进了群，审批必须有管理员身份。
   *
   * 分页用 `nextCursor`，返回空串表示到底了。一次最多 50 条（默认 20）。
   * 接口限频 30 QPM，别在循环里无脑翻页。
   */
  /**
   * 查机器人在某个群里的状态。
   *
   * **这是档位判定该用的接口**，比「发一条消息看有没有回音」的探针可靠得多：
   * 探针要等、要发消息、还可能被当垃圾消息，而这里一次 GET 就拿到确定的档位。
   *
   * 实测（2026-12-11，测试群「2」）：
   * `{"member_openid":"5F07...","allow_proactive_msg":true,
   *   "recv_msg_setting":"all","member_role":"admin"}`
   *
   * 注意 `member_role` 尤其重要：入群申请事件和审批接口**都要求机器人是
   * 管理员**，而这一点在此之前没有任何办法查。
   */
  /** 当前配额用量快照，给自检和日志用。 */
  limiterStats(): { globalLastMinute: number; relations: number; dailyKeys: number } {
    return this.limiter.snapshot();
  }

  async getBotState(groupId: string): Promise<BotState | undefined> {
    const openid = resolveGroupOpenid(this.opts.mapping, String(groupId));
    if (!openid) {
      log.send.error(`群 ${groupId} 无映射且不是 openid，查不了群内状态`);
      return undefined;
    }
    // 明确的非群成员响应返回空状态；网络/服务故障仍返回 undefined，供上层保留已确认状态。
    const r = await this.getJson<Record<string, unknown>>(`/v2/groups/${openid}/bot_state`, {});
    if (!r) return undefined;
    return {
      memberOpenid: r.member_openid as string | undefined,
      joinedAt: r.joined_at as string | undefined,
      allowProactiveMsg: r.allow_proactive_msg as boolean | undefined,
      recvMsgSetting: r.recv_msg_setting as BotState['recvMsgSetting'],
      memberRole: r.member_role as BotState['memberRole'],
    };
  }

  async listJoinRequests(
    groupId: string,
    cursor?: string,
    limit?: number
  ): Promise<{ list: JoinRequest[]; nextCursor: string } | undefined> {
    const openid = resolveGroupOpenid(this.opts.mapping, String(groupId));
    if (!openid) {
      log.send.error(`群 ${groupId} 无映射且不是 openid，拉不了入群申请`);
      return undefined;
    }

    const qs = new URLSearchParams();
    if (cursor) qs.set('cursor', cursor);
    if (limit) qs.set('limit', String(Math.min(50, Math.max(1, limit))));
    const tail = qs.toString() ? `?${qs}` : '';

    const data = await this.getJson<{ list?: JoinRequest[]; next_cursor?: string }>(
      `/v2/groups/${openid}/join_request_list${tail}`
    );
    if (!data) return undefined;
    return { list: data.list ?? [], nextCursor: data.next_cursor ?? '' };
  }

  /**
   * 审批一条入群申请。
   *
   * `joinRequestId` 文档标成可选，但示例都传了——**一定要传**：
   * 同一个用户可能重复申请，只凭 member_openid 审批会命中哪一条不确定。
   *
   * 拒绝时 `addToBlacklist` 会顺手把人加进群黑名单，慎用（黑名单里的人也
   * 不再能申请）。`rejectReason` 只有拒绝时有意义。
   */
  async approveJoinRequest(
    groupId: string,
    memberOpenid: string,
    opts: {
      approve: boolean;
      joinRequestId?: string;
      rejectReason?: string;
      addToBlacklist?: boolean;
    }
  ): Promise<SendResult> {
    const openid = resolveGroupOpenid(this.opts.mapping, String(groupId));
    if (!openid) {
      log.send.error(`群 ${groupId} 无映射且不是 openid，批不了入群申请`);
      return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
    }
    if (!memberOpenid) return { ok: false, error: '缺少 memberOpenid' };

    const body: Record<string, unknown> = { op: opts.approve ? 'approve' : 'decline' };
    if (opts.joinRequestId) body.join_request_id = opts.joinRequestId;
    if (!opts.approve) {
      if (opts.rejectReason) body.reject_reason = opts.rejectReason;
      if (opts.addToBlacklist) body.add_to_member_blacklist = true;
    }

    const data = await this.postJson<Record<string, unknown>>(
      `/v2/groups/${openid}/approval_join_request/${memberOpenid}`,
      body
    );
    if (!data) {
      return { ok: false, error: `${opts.approve ? '同意' : '拒绝'}入群申请失败` };
    }
    log.send.info(
      `${opts.approve ? '已同意' : '已拒绝'}入群：群=${groupId} 申请人=${memberOpenid.slice(0, 8)}…`
    );
    return { ok: true };
  }

  async uploadGroupMedia(
    groupOpenid: string,
    url: string,
    fileType: MediaFileType = 1
  ): Promise<UploadedMedia | undefined> {
    const r = await this.postJson<{ file_uuid?: string; file_info?: string }>(
      `/v2/groups/${encodeURIComponent(groupOpenid)}/files`,
      { file_type: fileType, url }
    );
    if (!r?.file_info) {
      log.send.error('群富媒体上传失败：响应里没有 file_info', { keys: r ? Object.keys(r) : [] });
      return undefined;
    }
    log.send.info(`群富媒体上传成功 type=${fileType} uuid=${r.file_uuid?.slice(0, 8)}…`);
    return { fileInfo: r.file_info, fileUuid: r.file_uuid };
  }

  /** 单聊版的 URL 上传。 */
  async uploadPrivateMedia(
    userOpenid: string,
    url: string,
    fileType: MediaFileType = 1
  ): Promise<UploadedMedia | undefined> {
    const r = await this.postJson<{ file_uuid?: string; file_info?: string }>(
      `/v2/users/${encodeURIComponent(userOpenid)}/files`,
      { file_type: fileType, url }
    );
    if (!r?.file_info) {
      log.send.error('单聊富媒体上传失败：响应里没有 file_info', { keys: r ? Object.keys(r) : [] });
      return undefined;
    }
    log.send.info(`单聊富媒体上传成功 type=${fileType}`);
    return { fileInfo: r.file_info, fileUuid: r.file_uuid };
  }

  /**
   * 上传**本地文件**（图片/视频/语音/任意文件），走官方分片四步。
   *
   * 为什么必须有这条路：`POST /files` 只收公网可访问的 `url`，而本地渲染出来的
   * 图片（无头浏览器截图）没有公网地址。官方给本地文件准备的就是分片上传：
   *   ① `upload_prepare` → `upload_id` + `block_size` + 每片的预签名 URL
   *   ② 逐片 HTTP PUT 到预签名 URL（**不带 Authorization**，签名在 URL 里）
   *   ③ `upload_part_finish` 通知某片完成
   *   ④ `POST /files` 带 `upload_id` 完成合并 → `file_info`
   *
   * 2026-12-12 实测踩过的三个坑，改之前务必读：
   *   - 路径参数是 **openid**。历史笔记写的「预上传用群号」是错的，传群号会报
   *     `11255 请求的资源不存在(用户/群已注销)`。
   *   - `upload_part_finish` 的字段是 `{upload_id, part_index, block_size, md5}`，
   *     `md5` 是**该分片自身**的 md5，不是 HTTP 响应头里的 etag。传 `etag` 报
   *     `40093006 请求参数错误`（这个错误码只说参数错，不告诉你错哪个）。
   *   - `part_index` 用 `upload_prepare` 返回的 `index`（从 **1** 开始），
   *     文档示例写的是 0，以实际返回为准。
   *
   * @param basePath 形如 `/v2/groups/{openid}`，后面的子路径由这里拼
   */
  private async uploadLocal(
    basePath: string,
    data: Uint8Array,
    fileName: string,
    fileType: MediaFileType,
    label: string
  ): Promise<UploadedMedia | undefined> {
    const md5Of = (buf: Uint8Array) => createHash('md5').update(buf).digest('hex');
    const fileSize = data.byteLength;
    if (fileSize === 0) {
      log.send.error(`${label}本地文件上传：文件是空的（${fileName}）`);
      return undefined;
    }

    // ① 预上传
    const prep = await this.postJson<{
      upload_id?: string;
      block_size?: string | number;
      parts?: Array<{ index?: number; presigned_url?: string }>;
    }>(`${basePath}/upload_prepare`, {
      file_type: fileType,
      file_size: fileSize,
      file_name: fileName,
      md5: md5Of(data),
    });
    if (!prep?.upload_id || !Array.isArray(prep.parts) || prep.parts.length === 0) {
      log.send.error(`${label}本地文件上传：预上传没拿到 upload_id / parts`, {
        keys: prep ? Object.keys(prep) : [],
      });
      return undefined;
    }
    const uploadId = prep.upload_id;
    const blockSize = Number(prep.block_size) || fileSize;

    // ② PUT 每一片 + ③ 逐片确认
    for (const part of prep.parts) {
      if (!(await this.groupPathAllowed(basePath))) return undefined;
      const idx = Number(part.index) || 1;
      if (!part.presigned_url) {
        log.send.error(`${label}本地文件上传：第 ${idx} 片没有 presigned_url`);
        return undefined;
      }
      const start = (idx - 1) * blockSize;
      const chunk = data.subarray(start, start + blockSize);

      let putRes: Response;
      try {
        // 预签名 URL 自带签名，绝不能带 Authorization，否则 COS 判签名冲突
        // new Uint8Array(chunk) 复制一份，把 Uint8Array<ArrayBufferLike> 收敛成
        // Uint8Array<ArrayBuffer>——TS 的 BlobPart 不接受 buffer 可能是 SharedArrayBuffer 的视图
        putRes = await fetchWithTimeout(part.presigned_url, {
          method: 'PUT',
          body: new Blob([new Uint8Array(chunk)]),
          timeoutMs: 60_000,
        });
      } catch (e) {
        log.send.error(`${label}本地文件上传：第 ${idx} 片 PUT 失败`, {
          error: describeError((e as Error)?.message ?? String(e)),
        });
        return undefined;
      }
      if (!putRes.ok) {
        log.send.error(`${label}本地文件上传：第 ${idx} 片 PUT → HTTP ${putRes.status}`);
        return undefined;
      }

      const fin = await this.postJson<Record<string, unknown>>(`${basePath}/upload_part_finish`, {
        upload_id: uploadId,
        part_index: idx,
        block_size: String(chunk.byteLength),
        md5: md5Of(chunk),
      });
      if (fin === undefined) {
        log.send.error(`${label}本地文件上传：第 ${idx} 片确认失败`);
        return undefined;
      }
    }

    // ④ 合并
    const merged = await this.postJson<{ file_uuid?: string; file_info?: string }>(
      `${basePath}/files`,
      { file_type: fileType, upload_id: uploadId }
    );
    if (!merged?.file_info) {
      log.send.error(`${label}本地文件上传：合并后没有 file_info`, {
        keys: merged ? Object.keys(merged) : [],
      });
      return undefined;
    }
    log.send.info(
      `${label}本地文件上传成功 ${fileName} ${(fileSize / 1024).toFixed(1)}KB ` +
        `type=${fileType} 分片=${prep.parts.length}`
    );
    return { fileInfo: merged.file_info, fileUuid: merged.file_uuid };
  }

  /** 上传本地文件到群聊场景（openid 从群号换）。 */
  async uploadGroupMediaLocal(
    groupOpenid: string,
    data: Uint8Array,
    fileName: string,
    fileType: MediaFileType = 1
  ): Promise<UploadedMedia | undefined> {
    return this.uploadLocal(
      `/v2/groups/${encodeURIComponent(groupOpenid)}`,
      data,
      fileName,
      fileType,
      '群'
    );
  }

  /** 上传本地文件到单聊场景。 */
  async uploadPrivateMediaLocal(
    userOpenid: string,
    data: Uint8Array,
    fileName: string,
    fileType: MediaFileType = 1
  ): Promise<UploadedMedia | undefined> {
    return this.uploadLocal(
      `/v2/users/${encodeURIComponent(userOpenid)}`,
      data,
      fileName,
      fileType,
      '单聊'
    );
  }

  /**
   * 把本地文件当富媒体发到群里（上传 + 发送两步）。
   *
   * 与 `sendGroupMedia` 的区别只在于「图从哪来」：那个收公网 url，这个收字节。
   *
   * @param reply 被动回复上下文，不传就是主动消息（占频次）
   */
  async sendGroupMediaLocal(
    groupId: string,
    data: Uint8Array,
    fileName: string,
    fileType: MediaFileType = 1,
    reply?: ReplyContext,
    keyboard?: Keyboard
  ): Promise<SendResult> {
    if (this.opts.groupAllowed && !(await this.opts.groupAllowed(String(groupId)))) {
      return { ok: false, error: GROUP_INACTIVE };
    }
    const link = this.opts.mapping.byGroupId(groupId);
    if (!link) {
      log.send.error(`拒绝发送：群 ${groupId} 没有 openid 映射（本地媒体同样不猜）`, {
        hint: '请由可信操作者核对群号与群 openid 后调用 confirmMapping 确认绑定',
      });
      return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
    }
    if (link.capability === 'L3') {
      log.send.warn(`群 ${groupId} 是 L3 档（官方侧收不到任何事件），发出后不会有互动`);
    }

    // 先预占再上传；上传不是另一条消息，整次操作只结算一份配额。
    const fields = this.replyFields(reply);
    const isPassive = Boolean(fields.msg_id || fields.event_id);
    const res = await this.withReservation(groupId, isPassive, async () => {
      const up = await this.uploadGroupMediaLocal(link.group_openid, data, fileName, fileType);
      if (!up) return { ok: false, error: '本地媒体上传失败' };

      const body: Record<string, unknown> = {
        msg_type: 7,
        media: { file_info: up.fileInfo },
        ...fields,
      };
      if (keyboard) body.keyboard = keyboard;

      // 第三参是 retriable，语义是「能不能重试」，所以要传 isPassive 而不是取反：
      //   - 被动回复带 msg_id + msg_seq，平台联合防重，重试安全 → 可重试
      //   - 主动消息不带 msg_id，网络层一重发就是同一张图在群里出现两次 → 不重试
      return this.post(
        `/v2/groups/${encodeURIComponent(link.group_openid)}/messages`,
        body,
        isPassive
      );
    });

    this.noteProactive(groupId, isPassive, res);

    if (res.ok) {
      // 记一笔「这条是我们发的」。官方发的图从 OneBot 侧还会再看一次，
      // 不认出来就会自激；onSent 只上报事实，判断在上层。
      this.opts.onSent?.(groupId, `[图片 ${fileName}]`);
    }
    return res;
  }

  /**
   * 往群里发一条富媒体（图片/视频/语音/文件）。
   *
   * 与 `sendGroup` 一样按映射查 openid，查不到直接失败、绝不猜。
   * 两段式：先上传拿 file_info，再发 msg_type=7。
   *
   * **转发场景最适合用这个**：OneBot 拿到的图片 url 和官方拿到的是同一套
   * 腾讯 CDN，公网可访问，不需要先把图下载到本地。
   */
  async sendGroupMedia(
    groupId: string,
    url: string,
    fileType: MediaFileType = 1
  ): Promise<SendResult> {
    if (this.opts.groupAllowed && !(await this.opts.groupAllowed(String(groupId)))) {
      return { ok: false, error: GROUP_INACTIVE };
    }
    const link = this.opts.mapping.byGroupId(groupId);
    if (!link) {
      log.send.error(`拒绝发送富媒体：群 ${groupId} 没有 openid 映射`);
      return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
    }

    const res = await this.withReservation(groupId, false, async () => {
      const up = await this.uploadGroupMedia(link.group_openid, url, fileType);
      if (!up) return { ok: false, error: '富媒体上传失败' };

      return this.post(
        `/v2/groups/${encodeURIComponent(link.group_openid)}/messages`,
        { msg_type: 7, media: { file_info: up.fileInfo } },
        false
      );
    });
    this.noteProactive(groupId, false, res);
    return res;
  }

  /** 往单聊发一条富媒体。 */
  async sendPrivateMedia(
    userOpenid: string,
    url: string,
    fileType: MediaFileType = 1
  ): Promise<SendResult> {
    return this.withReservation(userOpenid, false, async () => {
      const up = await this.uploadPrivateMedia(userOpenid, url, fileType);
      if (!up) return { ok: false, error: '富媒体上传失败' };

      return this.post(
        `/v2/users/${encodeURIComponent(userOpenid)}/messages`,
        { msg_type: 7, media: { file_info: up.fileInfo } },
        false
      );
    });
  }

  /**
   * 发 Markdown（只有群聊能收，单聊只能发不能收）。
   *
   * **Markdown 与 `keyboard` 可以同时存在**，这是「富文本 + 按钮」唯一的组合形态：
   * `msg_type` 是单选，`msg_type=2` 时 `content`/`ark` 必须为空，但 `keyboard` 照旧生效。
   * （`msg_type=8` 图文卡片与 Markdown 互斥，二者只能选一个。）
   *
   * 一开始这个方法的签名里没有 `keyboard`，等于「要么纯文本带按钮、要么富文本没按钮」，
   * 官方支持的组合框架反而发不出来。
   */
  async sendGroupMarkdown(
    groupId: string,
    markdown: string,
    reply?: ReplyContext,
    keyboard?: Keyboard
  ): Promise<SendResult> {
    if (this.opts.groupAllowed && !(await this.opts.groupAllowed(String(groupId)))) {
      return { ok: false, error: GROUP_INACTIVE };
    }
    const link = this.opts.mapping.byGroupId(groupId);
    if (!link) {
      log.send.error(`拒绝发送 Markdown：群 ${groupId} 没有 openid 映射`);
      return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
    }
    const fields = this.replyFields(reply);
    const isPassive = Boolean(fields.msg_id || fields.event_id);
    const body: Record<string, unknown> = {
      msg_type: 2,
      markdown: { content: markdown },
      ...fields,
    };
    if (keyboard) body.keyboard = keyboard;
    const res = await this.withReservation(groupId, isPassive, () => this.post(
      `/v2/groups/${encodeURIComponent(link.group_openid)}/messages`,
      body,
      isPassive
    ));
    this.noteProactive(groupId, isPassive, res);
    if (res.ok) this.opts.onSent?.(groupId, markdown);
    return res;
  }

  /**
   * 回应按钮点击。
   *
   * 官方要求收到 INTERACTION_CREATE 后 **3 秒内**必须回执，
   * 不回的话用户那边按钮一直转圈、最后报错。
   * 所以这条要放在插件之前先发，不能等业务处理完。
   */
  async ackInteraction(interactionId: string, code = 0): Promise<SendResult> {
    return this.request('PUT', `/interactions/${encodeURIComponent(interactionId)}`, { code });
  }

  /** 撤回群消息。 */
  async deleteGroupMessage(groupId: string, messageId: string): Promise<SendResult> {
    const link = this.opts.mapping.byGroupId(groupId);
    if (!link) {
      return { ok: false, rejectedByMapping: true, error: `群 ${groupId} 无映射` };
    }
    return this.request(
      'DELETE',
      `/v2/groups/${encodeURIComponent(link.group_openid)}/messages/${encodeURIComponent(messageId)}`
    );
  }

  /**
   * 撤回单聊消息。
   *
   * 群侧早就有 `deleteGroupMessage`，单聊一直缺这条腿——发错了撤不回来。
   * 官方对单聊撤回的限制与群一致：**只能撤自己发的，2 分钟内**。
   */
  async deletePrivateMessage(userOpenid: string, messageId: string): Promise<SendResult> {
    if (!userOpenid || !messageId) {
      return { ok: false, error: '缺少 userOpenid 或 messageId' };
    }
    return this.request(
      'DELETE',
      `/v2/users/${encodeURIComponent(userOpenid)}/messages/${encodeURIComponent(messageId)}`
    );
  }

  /**
   * 查用户基本信息（昵称、头像）。
   *
   * 2026-11-16 才上线的接口。在这之前官方侧只有一串 openid，
   * 日志里全是 `B57B86BC...` 这种量，排查时完全不知道是谁。
   *
   * 注意：返回的是**官方体系的信息**，昵称不等于 QQ 昵称，
   * 也不含 QQ 号——openid 换算 QQ 号只能靠 OneBot。
   */
  async getUserInfo(userOpenid: string): Promise<OfficialUserInfo | undefined> {
    if (!userOpenid) return undefined;
    const r = await this.getJson(`/v2/users/${encodeURIComponent(userOpenid)}/info`);
    if (!r) return undefined;
    return {
      userOpenid: (r.user_openid as string) ?? userOpenid,
      username: r.username as string | undefined,
      avatar: r.avatar as string | undefined,
      allowProactiveMsg: r.allow_proactive_msg as boolean | undefined,
    };
  }

  /**
   * 查群基本信息（群名、群主、union_group_openid）。
   *
   * 与 OneBot 的 `getGroupInfo(groupId)` **不是同一件事**：
   * 这个吃 `group_openid`，返回官方侧视角的群信息。
   * 框架靠它把 openid 映射回人类可读的群名——不然日志里只有
   * `C647DE8F888E91E0F59AF15719946A7B`。
   */
  async getGroupInfoByOpenid(groupOpenid: string): Promise<OfficialGroupInfo | undefined> {
    if (!groupOpenid) return undefined;
    const r = await this.getJson(`/v2/groups/${encodeURIComponent(groupOpenid)}/info`);
    if (!r) return undefined;
    return {
      groupOpenid: (r.group_openid as string) ?? groupOpenid,
      groupName: r.group_name as string | undefined,
      groupFingerMemo: r.group_finger_memo as string | undefined,
      groupClassText: r.group_class_text as string | undefined,
      groupTags: r.group_tags as string[] | undefined,
      groupMemberNum: r.group_member_num as number | undefined,
      unionGroupOpenid: r.union_group_openid as string | undefined,
    };
  }

  private async groupPathAllowed(path: string): Promise<boolean> {
    const match = /^\/v2\/groups\/([^/?]+)/.exec(path);
    if (!match || /\/bot_state(?:\?|$)/.test(path) || !this.opts.groupAllowed) return true;
    return this.opts.groupAllowed(decodeURIComponent(match[1]!));
  }

  /** GET 请求。`request()` 只处理带 body 的方法，读接口单独走这条。 */
  private async getJson<T = Record<string, unknown>>(path: string, nonMemberResult?: T): Promise<T | undefined> {
    if (!(await this.groupPathAllowed(path))) return undefined;
    try {
      const auth = await this.opts.tokens.authHeader();
      const res = await fetchWithTimeout(`${this.apiBase}${path}`, {
        method: 'GET',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        timeoutMs: 10_000,
      });
      const text = await res.text();
      if (!res.ok) {
        log.official.warn(`GET ${path} 失败`, { status: res.status, body: text.slice(0, 200) });
        // bot_state 实测以 11293 表示非群成员；这是明确退群，不能按网络故障保留旧状态。
        if (nonMemberResult !== undefined && res.status >= 400 && res.status < 500) {
          try {
            const error = JSON.parse(text) as { code?: number; err_code?: number };
            if ([error.code, error.err_code].some((code) => code === 11293 || code === 40034101)) {
              return nonMemberResult;
            }
          } catch { /* 非 JSON 错误不提供成员关系证据 */ }
        }
        return undefined;
      }
      return JSON.parse(text) as T;
    } catch (e) {
      log.official.warn(`GET ${path} 异常`, { error: (e as Error).message });
      return undefined;
    }
  }

  // ─────────────────── 指令面板（官方 /v2/panels） ───────────────────
  //
  // 用户在输入框敲 `/` 时弹出的那个列表，就是这组接口做出来的。
  // 三条硬限制决定了它怎么用：**一个机器人最多 20 个面板、一个面板最多 20 个
  // 元素、name 最多 14 字符（约 7 个汉字）**；而 name 就是「点一下填进输入框的
  // 那句话」，所以它必须是一条真能跑的指令，不能是给人看的标题。

  /** 通用 JSON 调用。面板那套接口要 PUT / DELETE，而 postJson 只认 POST。 */
  private async jsonCall<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown
  ): Promise<{ ok: boolean; data?: T; error?: string }> {
    if (!(await this.groupPathAllowed(path))) return { ok: false, error: GROUP_INACTIVE };
    try {
      const auth = await this.opts.tokens.authHeader();
      const res = await fetchWithTimeout(this.apiBase + path, {
        retries: 1,
        timeoutMs: 15_000,
        method,
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) {
        log.official.warn(`${method} ${path} → HTTP ${res.status}`, { body: text.slice(0, 300) });
        return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
      }
      if (!text) return { ok: true };
      let data: T;
      try {
        data = JSON.parse(text) as T;
      } catch {
        return { ok: false, error: `响应不是 JSON: ${text.slice(0, 200)}` };
      }
      const result = data as { code?: number | string; err_code?: number | string; message?: string } | null;
      const code = [result?.code, result?.err_code].find((value) => value !== undefined && Number(value) !== 0);
      if (code !== undefined) {
        return { ok: false, error: `业务错误 ${code}: ${result?.message ?? text.slice(0, 200)}` };
      }
      return { ok: true, data };
    } catch (e) {
      const msg = (e as Error).message;
      log.official.warn(`${method} ${path} 异常`, { error: msg });
      return { ok: false, error: msg };
    }
  }

  /** 列出已有的指令面板。 */
  async listCommandPanels(scope: 'group' | 'c2c' | 'channel' | 'dm' = 'group'): Promise<
    Array<{
      panel_id: string;
      scope?: string;
      target_type?: string;
      panel?: { items?: CommandPanelItem[]; remark?: string; version?: number };
    }>
  > {
    // 必须带 scope：不带就是 400 30011「生效场景不合法」（实测）。
    const r = await this.jsonCall<{ records?: unknown; panels?: unknown }>(
      'GET',
      `/v2/panels?scope=${encodeURIComponent(scope)}`
    );
    if (!r.ok || !r.data) return [];
    // 官方线上返回 records；兼容旧接口示例中的 panels。
    const list = r.data.records ?? r.data.panels;
    return Array.isArray(list) ? (list as never[]) : [];
  }

  /** 建一个面板。成功返回 `panel_id`。 */
  async createCommandPanel(opts: {
    scope: 'group' | 'c2c' | 'channel' | 'dm';
    targetType: 'all' | 'specific';
    groupOpenids?: string[];
    items: CommandPanelItem[];
    remark?: string;
  }): Promise<{ ok: boolean; panelId?: string; error?: string }> {
    const body: Record<string, unknown> = {
      scope: opts.scope,
      target_type: opts.targetType,
      panel: { items: opts.items, remark: opts.remark ?? '' },
    };
    if (opts.targetType === 'specific' && opts.groupOpenids?.length) {
      body.group_openids = opts.groupOpenids.slice(0, 20);
    }
    const r = await this.jsonCall<{ panel_id?: string }>('POST', '/v2/panels', body);
    if (!r.ok) return { ok: false, error: r.error };
    if (!r.data?.panel_id) return { ok: false, error: '创建指令面板响应缺少 panel_id' };
    return { ok: true, panelId: r.data.panel_id };
  }

  /** 整份替换一个面板的元素。 */
  async updateCommandPanel(
    panelId: string,
    items: CommandPanelItem[],
    remark?: string
  ): Promise<{ ok: boolean; error?: string }> {
    const body: Record<string, unknown> = { panel: { items } };
    if (remark !== undefined) (body.panel as Record<string, unknown>).remark = remark;
    const r = await this.jsonCall('PUT', `/v2/panels/${encodeURIComponent(panelId)}`, body);
    return { ok: r.ok, error: r.error };
  }

  /** 删掉一个面板。 */
  async deleteCommandPanel(panelId: string): Promise<{ ok: boolean; error?: string }> {
    const r = await this.jsonCall('DELETE', `/v2/panels/${encodeURIComponent(panelId)}`);
    return { ok: r.ok, error: r.error };
  }

  /**
   * 组装被动回复字段。
   *
   * 两个坑都在这里挡住：
   *
   * **一、`msg_seq` 必须递增。** 同一条消息回多次时，`msg_id` 不变而 `msg_seq`
   * 每次都加一；不带或重复会被平台当成重复请求拒掉。之前这里只在显式传
   * `msgSeq` 时才带上，等于「连续回两次」第二次必失败。
   *
   * **二、绝不能用机器人自己发出去的消息 ID 当锚点。** 平台会校验 `msg_id`
   * 的归属，把机器人自己的消息 id 当被动回复锚点会返回
   * `40034024 请求参数msg_id无效或越权`。AstrBot 踩过这个坑（issue #6931）：
   * 它第一次发送后把自己的结果 id 回填进上下文，后续全部失败。
   */
  private replyFields(reply?: ReplyContext): Record<string, unknown> {
    if (!reply) return {};
    const out: Record<string, unknown> = {};

    if (reply.msgId) {
      if (this.selfMessageIds.has(reply.msgId)) {
        log.send.error('拒绝用机器人自己发出的消息当回复锚点', {
          msgId: reply.msgId,
          hint: '平台会返回 40034024（msg_id 无效或越权）。要用用户那条消息的 id。',
        });
        // 不抛错：调用方多半只是想要「发出去」，退化成主动消息比崩掉好。
        // 但要留日志，否则配额被悄悄消耗掉没人知道。
      } else {
        out.msg_id = reply.msgId;
        const seq = reply.msgSeq ?? this.nextSeq(reply.msgId);
        out.msg_seq = seq;
      }
    }

    if (reply.eventId) out.event_id = reply.eventId;
    return out;
  }

  /**
   * 取这条消息的下一个回复序号。
   *
   * 平台规则是 `msg_id + msg_seq` 联合防重，所以同一条消息的每次回复都要换一个
   * 序号。序号只在内存里记，重启后从 1 重新开始——这没问题：重启后旧 msg_id
   * 早就过期了（被动回复窗口 60 分钟），重新从 1 开始不会撞。
   */
  private nextSeq(msgId: string): number {
    const prev = this.seqByMsg.get(msgId) ?? 0;
    const next = prev + 1;
    this.seqByMsg.set(msgId, next);
    // 顺手控一下内存：被动窗口只有 60 分钟，留太多没有意义
    if (this.seqByMsg.size > 2000) {
      const oldest = this.seqByMsg.keys().next().value;
      if (oldest !== undefined) this.seqByMsg.delete(oldest);
    }
    return next;
  }

  /** 同步预占后再开始异步 I/O；各关系可并发，不持有 Bot 全局网络锁。 */
  private async withReservation(
    relation: string,
    isPassive: boolean,
    send: () => Promise<SendResult>
  ): Promise<SendResult> {
    const reservation = this.limiter.reserve(relation, isPassive);
    if (!reservation.allowed) return { ok: false, error: reservation.reason ?? '配额不足' };
    try {
      const result = await send();
      if (result.ok) reservation.commit();
      return result;
    } finally {
      // commit/release 都幂等，成功提交后 finally 不会退回已使用额度。
      reservation.release();
    }
  }

  private async post(
    path: string,
    body: unknown,
    retriable = true
  ): Promise<SendResult> {
    return this.request('POST', path, body, retriable);
  }

  /**
   * 登记一条「这是机器人自己发的」消息 id。
   *
   * 不登记的话 `replyFields` 那道拦截就是空的——而那个坑（拿自己的 id 当锚点
   * 报 40034024）只会在连续回复时冒出来，很难在测试里发现。
   */
  private rememberSelf(messageId?: string): void {
    if (!messageId) return;
    this.selfMessageIds.add(messageId);
    if (this.selfMessageIds.size > 2000) {
      const oldest = this.selfMessageIds.values().next().value;
      if (oldest !== undefined) this.selfMessageIds.delete(oldest);
    }
  }

  /**
   * 发一个 POST 并返回**完整响应体**。
   *
   * 与 `request()` 的区别：`request()` 只关心「成不成、消息 id 是多少」，
   * 而上传接口的返回值（file_info）是后续发消息的必需品，不能丢。
   */

  private async postJson<T = Record<string, unknown>>(
    path: string,
    body: unknown
  ): Promise<T | undefined> {
    if (!(await this.groupPathAllowed(path))) return undefined;
    const auth = await this.opts.tokens.authHeader();
    let res: Response;
    try {
      res = await fetchWithTimeout(this.apiBase + path, {
        retries: 1,
        timeoutMs: 60_000, // 上传比发消息慢得多
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      log.send.error(`上传请求失败 POST ${path}`, { error: (e as Error).message });
      return undefined;
    }

    const text = await res.text();
    if (!res.ok) {
      log.send.error(`POST ${path} → HTTP ${res.status}`, { body: text.slice(0, 300) });
      return undefined;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      log.send.error(`POST ${path} → 响应不是 JSON`, { body: text.slice(0, 200) });
      return undefined;
    }
  }


  // ── 群管理三条腿 ────────────────────────────────────────
  //
  // 撤回、禁言、踢人这三件事**官方机器人自己就能做**，不需要真实账号兜底：
  // 撤回（管理员可撤普通群成员的消息，限 2 分钟内）、禁言（限 30 天）、
  // 批量移除（单次 ≤20 个）。以前框架把它们全当账号级动作推给 OneBot，
  // 协议端一掉线这三项就全哑了，这是设计错的。
  //
  // 三处都用 openid，不是 QQ 号——号码在官方侧根本不存在，而插件拿到的
  // UnifiedMessage 里本来就带了 groupOpenid / userOpenid。

  /** 撤回群消息。失败码有明确语义，调用方可据此决定要不要换另一条腿。 */
  async recallGroupMsg(groupOpenid: string, messageId: string): Promise<SendResult> {
    if (!groupOpenid || !messageId) {
      return { ok: false, error: '撤回缺参数：需要 group_openid 和 message_id' };
    }
    return this.request('DELETE', `/v2/groups/${groupOpenid}/messages/${messageId}`);
  }

  /**
   * 禁言群成员。
   *
   * 平台要 **member_openid** 和**绝对到期时间**，不是 QQ 号和「禁几分钟」。
   * 换算放这里，插件只该说「禁 10 分钟」这种业务话。seconds=0 是立即解除。
   */
  async muteMember(
    groupOpenid: string,
    memberOpenid: string,
    seconds: number
  ): Promise<SendResult> {
    if (!groupOpenid || !memberOpenid) {
      return { ok: false, error: '禁言缺参数：需要 group_openid 和 member_openid' };
    }
    const sec = Math.max(0, Math.floor(seconds));
    const body =
      sec === 0
        ? { members: [{ op: 'del', member_openid: memberOpenid, mute_expire_at: '' }] }
        : {
            members: [
              {
                op: 'add',
                member_openid: memberOpenid,
                // 平台上限 30 天，超了会被拒，先夹住
                mute_expire_at: rfc3339(new Date(Date.now() + Math.min(sec, 30 * 86400) * 1000)),
              },
            ],
          };
    return this.request('POST', `/v2/groups/${groupOpenid}/restrict_chat_setting`, body);
  }

  /** 批量移除群成员（踢人）。需要群主在管理端给机器人打开「移除群成员」。 */
  async removeMembers(groupOpenid: string, memberOpenids: string[]): Promise<SendResult> {
    const ids = memberOpenids.filter(Boolean).slice(0, 20);
    if (!groupOpenid || ids.length === 0) {
      return { ok: false, error: '踢人缺参数：需要 group_openid 和 member_openid' };
    }
    return this.request('POST', `/v2/groups/${groupOpenid}/batch_remove_members`, {
      member_openids: ids,
    });
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    retriable = true
  ): Promise<SendResult> {
    if (!(await this.groupPathAllowed(path))) return { ok: false, error: GROUP_INACTIVE };
    const url = this.apiBase + path;
    const auth = await this.opts.tokens.authHeader();
    let res: Response;
    try {
      res = await fetchWithTimeout(url, {
        // 只在**幂等**请求上重试。被动回复带 msg_id + msg_seq，平台按这两者联合
        // 防重，重发不会多出一条；主动消息不带 msg_id，重发就是同一句话上屏两次。
        // HTTP 错误码一律不重试（fetchWithTimeout 内部已保证）。
        retries: retriable ? 1 : 0,
        timeoutMs: 15_000,
        method,
        headers: {
          Authorization: auth,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      const err = (e as Error).message;
      log.send.error(`请求失败 ${method} ${path}`, { error: err });
      return { ok: false, error: err };
    }

    const text = await res.text();

    if (!res.ok) {
      const human = describeError(text);
      log.send.error(`${method} ${path} → HTTP ${res.status} ${human}`, {
        body: text.slice(0, 300),
      });
      return { ok: false, error: `HTTP ${res.status}: ${human}` };
    }

    // 撤回等接口返回 204 无 body
    if (!text) {
      log.send.info(`${method} ${path} → OK (无响应体)`);
      return { ok: true };
    }

    let data: { id?: string; message_id?: string; code?: number; message?: string; err_code?: number };
    try {
      data = JSON.parse(text);
    } catch {
      // 绝不能当成功：网关/WAF 会返回 200 + HTML 错误页，那种情况下群里一个字节
      // 都没到。204 无 body 的情况上面 `if (!text)` 已经拦掉，能走到这里的都算异常。
      log.send.error(`${method} ${path} → 响应不是 JSON，无法确认是否成功`, {
        body: text.slice(0, 200),
      });
      return { ok: false, error: `响应不是 JSON：${text.slice(0, 120)}` };
    }

    if (data.code !== undefined && data.code !== 0) {
      // code 是粗类目，err_code 才是具体原因；两个都拿去查一遍
      const human = describeError(text);
      log.send.error(`${method} ${path} → 业务错误 ${human}`, data);
      return { ok: false, error: human };
    }
    if (data.err_code !== undefined && data.err_code !== 0) {
      const human = describeError(text);
      log.send.error(`${method} ${path} → ${human}`, data);
      return { ok: false, error: human };
    }

    const messageId = data.id ?? data.message_id;
    // 发到 /messages 的成功响应 = 这是机器人自己说的话，记下来
    if (method === 'POST' && path.endsWith('/messages')) this.rememberSelf(messageId);
    log.send.info(`${method} ${path} → OK${messageId ? ` id=${messageId}` : ''}`);
    return { ok: true, messageId };
  }
}
