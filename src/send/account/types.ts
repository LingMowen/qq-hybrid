/**
 * 账号操作端用到的全部数据结构。
 *
 * 原来这些和 51 个方法挤在同一个 2000 行文件里，改一个字段要在里面翻很久。
 * 现在类型单独一处：找「返回什么」，只看这里。
 *
 * 字段名以协议端返回的 snake_case 原名为准的（`Raw*`），是「原样接收」；
 * 驼峰的（`GroupInfoEx`、`FriendProfile` 等）是「给插件看的」，
 * 中间那层翻译在 `mappers.ts`。
 */

import type { ApproveResult, GroupMember, RequestKind } from '../../types/index.ts';

export interface RawSystemMsg {
  group_id?: number | string;
  group_name?: string;
  request_id?: number | string;
  requester_uin?: number | string;
  requester_nick?: string;
  /** 实测 29 条里 23 条是 true，但仍在队列里。它表示「被人看过」，不是「已处理」。 */
  checked?: boolean;
  message?: string;
  /** `slreq:1:<request_id>:<group_id>:<1加群/2邀请>:<0>`，处理时必须原样回传。 */
  flag?: string;
}

/** 一条待处理申请。 */

export interface PendingRequest {
  /** 申请编号。 */
  request: string;
  /** 加群 还是 别人邀请入群。由 flag 第 5 段推出，必须与 flag 保持一致。 */
  subType: 'add' | 'invite';
  groupId?: string;
  groupName?: string;
  /** 申请人 QQ 号。 */
  userId?: string;
  nickname?: string;
  /** 申请附言，多数为空串。 */
  comment?: string;
  /** 服务端签发的凭据，处理时必须原样带回。 */
  flag?: string;
  /** 协议端标记的「有人看过」。**不是**「已处理」，别用它过滤。 */
  checked?: boolean;
  /**
   * 能不能处理。等价于「有没有 flag」。
   *
   * 要判断「这条还能不能批/拒」，看这个字段；checked 只表示有人看过——
   * 实测队列里 79% 是 checked:true 但依然待审。
   */
  actionable?: boolean;
}

/**
 * 待处理查询的结果。
 *
 * 刻意不用空数组表示失败：空数组分不清「真的没人申请」和「这次查询挂了」。
 * 自动审核若把查询失败当成队列已空，正好会漏审。
 */

export type PendingRequestsResult =
  | { ok: true; list: PendingRequest[] }
  | { ok: false; error?: string };

/** `_get_group_notice` 的原始条目。注意 message 是对象不是字符串。 */

export interface RawNotice {
  notice_id?: string;
  sender_id?: number | string;
  publish_time?: number;
  message?: string | { text?: string; images?: unknown[] };
  pinned?: number | boolean;
  send_to_new_members?: number | boolean;
  read_num?: number;
}

/** 一条群公告。 */

export interface GroupNotice {
  noticeId?: string;
  senderId?: string;
  /** 发布时间（秒级时间戳）。 */
  publishTime?: number;
  /** 已解码 HTML 实体的正文。 */
  text: string;
  pinned?: number | boolean;
  sendToNewMembers?: number | boolean;
  readNum?: number;
}

/**
 * `get_group_root_files` / `get_group_files_by_folder` 返回的一个文件。
 *
 * 字段名照协议端原样（snake_case），只在这里出现一次，
 * 由 normalizeFile 翻成下面的 GroupFile。
 */

export interface RawGroupFile {
  group_id?: number | string;
  /** 形如 `/27150f84-6ae7-4fd4-b626-0d6f924fddc0`，开头带斜杠，要原样回传给下载接口。 */
  file_id?: string;
  file_name?: string;
  /** 实测恒为 102。查下载链接时必须和 file_id 一起带上。 */
  busid?: number;
  /** 字节数。 */
  file_size?: number;
  /** 秒级时间戳。 */
  upload_time?: number;
  /** 秒级时间戳；0 表示永久。 */
  dead_time?: number;
  modify_time?: number;
  download_times?: number;
  /** 上传者真实 QQ 号。 */
  uploader?: number | string;
  uploader_name?: string;
}

/** 群文件里的一个文件夹。 */

export interface RawGroupFolder {
  group_id?: number | string;
  folder_id?: string;
  folder_name?: string;
  create_time?: number;
  creator?: number | string;
  create_name?: string;
  total_file_count?: number;
  last_upload_time?: number;
  last_uploader?: number | string;
  last_uploader_name?: string;
}

/** 群里的一个文件。 */

export interface GroupFile {
  /** 下载/查链接用的 ID，含前导斜杠。 */
  fileId: string;
  /** 文件名（含扩展名）。 */
  name: string;
  /** 字节数。 */
  size?: number;
  /** 查下载链接时必须和 fileId 一起回传，缺了拿不到地址。 */
  busid?: number;
  /** 上传时间（秒级时间戳）。 */
  uploadTime?: number;
  /** 过期时间（秒级时间戳）。0 表示永久。 */
  deadTime?: number;
  /** 最后一次修改时间（秒级时间戳）。 */
  modTime?: number;
  /** 被下载过多少次。 */
  downloadTimes?: number;
  /** 上传者真实 QQ 号。 */
  uploaderId?: string;
  uploaderName?: string;
}

/** 群里的一个文件夹。 */

export interface GroupFolder {
  /** 传给 getGroupFilesByFolder 的 ID。 */
  folderId: string;
  name: string;
  createTime?: number;
  creatorId?: string;
  creatorName?: string;
  /** 文件夹内文件总数（不含子文件夹）。 */
  totalFileCount?: number;
  lastUploadTime?: number;
  lastUploaderId?: string;
  lastUploaderName?: string;
}

/**
 * 一次群文件查询的结果。
 *
 * 和 pendingRequests 一样不用「失败就返回两个空数组」：
 * 空数组分不清「这个文件夹本来就是空的」和「这次查询挂了」。
 * 翻页/统计类业务若把失败当成空目录，会把已有的文件误判成被删。
 */

export type GroupFilesResult =
  | { ok: true; files: GroupFile[]; folders: GroupFolder[] }
  | { ok: false; error?: string };

/** `get_msg` 返回的原始消息体。 */

export interface RawMessage {
  time?: number;
  message_type?: string;
  sub_type?: string;
  message_id?: number | string;
  /** 群内单调递增的序号，可判断两条消息谁先谁后。 */
  message_seq?: number;
  group_id?: number | string;
  group_name?: string;
  user_id?: number | string;
  /** 消息段数组；多段消息（文字+图片）就是多个元素。 */
  message?: unknown;
  /** CQ 码原文。 */
  raw_message?: string;
  font?: number;
  sender?: { user_id?: number | string; nickname?: string; card?: string; role?: string; sex?: string; age?: number };
  anonymous?: unknown;
  /** 实测与 message_id 相同；引用回复的目标 id 在 message 段的 reply 里，不在这里。 */
  real_id?: number | string;
}

export interface RawEssenceMsg {
  msg_seq: number;
  msg_random: number;
  sender_id: string | number;
  sender_nick?: string;
  sender_time?: number;
  operator_id?: string | number;
  operator_nick?: string;
  operator_time?: number;
  message_id: string | number;
  content?: unknown;
}

export interface RawIgnored {
  request_id: string | number;
  invitor_uin?: string | number;
  invitor_nick?: string;
  group_id: string | number;
  group_name?: string;
  message?: string;
  requester_nick?: string;
  checked?: boolean;
  /**
   * 能不能处理。等价于「有没有 flag」。
   *
   * `checked` 只表示有人看过，不代表已处理——实测队列里 79% 是 checked:true
   * 但依然待审。要判断「这条还能不能批/拒」，看这个字段，不要看 checked。
   */
  actionable?: boolean;
}

export interface RawGroupInfoEx {
  group_id: string | number;
  group_name?: string;
  group_remark?: string;
  member_count?: number;
  max_member_count?: number;
  group_create_time?: number;
  group_level?: number;
  group_memo?: string;
  group_description?: string;
  group_all_shut?: number;
}


/**
 * 按消息 ID 查到的一条历史消息。
 *
 * 只把插件真会用的字段提上来，原始段数组留在 `segments` 里
 * （取图片 url、取被引用消息都靠它）。
 */

export interface FetchedMessage {
  messageId: string;
  /** 群内序号，越大越新。 */
  messageSeq?: number;
  /** 发送时间（秒级时间戳）。 */
  time?: number;
  /** `group` 或 `private`。 */
  messageType?: string;
  subType?: string;
  groupId?: string;
  groupName?: string;
  /** 发送者真实 QQ 号。 */
  userId?: string;
  nickname?: string;
  /** 群名片；没设置时是空串。 */
  card?: string;
  role?: 'owner' | 'admin' | 'member';
  /** 已抽出的纯文本，图片/语音等媒体段留占位标记（和实时消息同一套抽取）。 */
  text: string;
  /** CQ 码原文，插件要自己解析附件时用。 */
  raw?: string;
  /** 原始消息段数组。 */
  segments?: unknown[];
  /** 匿名发言的身份（协议端匿名时才有值，常态是 null）。 */
  anonymous?: unknown;
}

/** 把协议端的文件对象收敛成 GroupFile。 */

export interface RawMember {
  user_id?: number | string;
  nickname?: string;
  card?: string;
  role?: string;
  level?: string | number;
  join_time?: number;
  shut_up_timestamp?: number;
  title?: string;
  online?: boolean;
  is_robot?: boolean;
  qq_level?: number;
  qage?: number;
  last_sent_time?: number;
}

/** 把各实现五花八门的成员对象收敛成统一形状。 */

export interface ActionResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

/** 依赖：能发 action 的连接。由 OneBotReceiver 提供。 */

export interface ActionTransport {
  callAction<T = unknown>(
    action: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<ActionResult<T>>;
}

/** 群精华消息一条。`content` 是消息段数组，和实时消息同一套结构。 */

export interface EssenceMsg {
  /** 群内消息序号。 */
  msgSeq: number;
  msgRandom: number;
  /** 发送者真实 QQ 号。 */
  senderId: string;
  senderNick?: string;
  /** 发送时间（秒）。 */
  senderTime?: number;
  /** 操作者（谁设为精华）。 */
  operatorId?: string;
  operatorNick?: string;
  operatorTime?: number;
  messageId: string;
  /** 归一化后的文本（媒体段留占位符）。 */
  text: string;
  segments?: unknown[];
}

/** 被「忽略」的入群申请。字段和 PendingRequest 基本一致，但没有 flag（不能直接批准）。 */

export interface IgnoredAddRequest {
  requestId: string;
  /** 邀请人 QQ 号（加群申请时为空）。 */
  invitorUin?: string;
  invitorNick?: string;
  groupId: string;
  groupName?: string;
  /** 附言。 */
  message?: string;
  requesterNick?: string;
  checked?: boolean;
}

/** 群详情扩展：比 getGroupInfo 多出成员数、建群时间、群简介等。 */

export interface GroupInfoEx {
  groupId: string;
  groupName: string;
  groupRemark?: string;
  /** 当前成员数。 */
  memberCount?: number;
  maxMemberCount?: number;
  /** 建群时间（秒）。 */
  groupCreateTime?: number;
  groupLevel?: number;
  /** 群公告/群备忘录全文。可能很长。 */
  groupMemo?: string;
  groupDescription?: string;
  /** 是否全员禁言（0 否 / 1 是）。 */
  groupAllShut?: number;
}

/**
 * 把协议端的 snake_case 群信息映射成 GroupInfoEx。
 *
 * 四个群信息接口（get_group_list / get_group_info / get_group_detail_info /
 * get_group_info_ex）返回**逐键完全相同**的 10 个键，所以只写这一份映射。
 */

export interface LoginInfo {
  userId: string;
  nickname: string;
}

/** 协议端运行状态。 */

export interface ProtocolStatus {
  /** 是否在线。 */
  online: boolean;
  /** 协议端自评的「良好」标志——线上但 good=false 说明它自己知道有问题。 */
  good: boolean;
  /** 已运行秒数。 */
  uptimeSec: number;
}

/** 协议端版本。 */

export interface VersionInfo {
  appName: string;
  appVersion: string;
  protocolVersion: string;
}

/** 能力探测结果。`ok:false` 表示没问出来，不等于「不能发」。 */

export interface CanSendResult {
  ok: boolean;
  /** 仅在 ok 时有意义。 */
  yes?: boolean;
  error?: string;
}

/**
 * 好友资料（get_friend_list，22 键）。
 *
 * 和 StrangerProfile 的区别：好友接口没有 `qid` / `reg_time` / 一堆 `qidian_*`，
 * 但有 `remark`（备注名）——展示时应该优先用 remark，它才是用户自己起的名字。
 */

export interface FriendProfile {
  userId: string;
  nickname: string;
  /** 好友备注。为空说明没设过。 */
  remark?: string;
  sex?: string;
  age?: number;
  /** 等级。好友接口叫 level，陌生人接口同时给 qq_level / qqLevel / level。 */
  level?: number;
  birthdayYear?: number;
  birthdayMonth?: number;
  birthdayDay?: number;
  phoneNum?: string;
  email?: string;
  country?: string;
  province?: string;
  city?: string;
  college?: string;
  isQqVip?: boolean;
  isVip?: boolean;
  isYearsVip?: boolean;
  vipLevel?: number;
  /** 长昵称（带表情/特殊格式的完整版）。 */
  longNick?: string;
  /** 好友分组 ID。0 是默认分组。 */
  categoryId?: number;
}

/**
 * 陌生人资料（get_stranger_info，35 键）。
 *
 * 这是**字段最全**的用户接口，比好友列表多出 `qid` / `reg_time`（注册时间，秒）/
 * `status` / `customStatus` / `batteryStatus` 等。做「小号识别」「Q龄判断」要用它。
 * 注意它比好友接口慢（要打服务端），别在消息回调里对每一条消息都调。
 */

export interface StrangerProfile {
  userId: string;
  nickname: string;
  /** QID（用户自己设的唯一 ID）。 */
  qid?: string;
  /** 注册时间（秒）。QQ 年龄 = now - regTime。 */
  regTime?: number;
  sex?: string;
  age?: number;
  /** 三者通常相等，但不同实现未必，所以都留着。 */
  level?: number;
  qqLevel?: number;
  birthdayYear?: number;
  birthdayMonth?: number;
  birthdayDay?: number;
  phoneNum?: string;
  email?: string;
  country?: string;
  province?: string;
  city?: string;
  college?: string;
  isVip?: boolean;
  isYearsVip?: boolean;
  /** 是否 QQ 会员（老字段，与 isVip 分开）。 */
  isQqVip?: boolean;
  vipLevel?: number;
  /** UID（QQ 内部的稳定 ID，与 user_id 不同，跨设备不变）。 */
  uid?: string;
  /** 备注名。陌生人这里通常等于昵称或为空。 */
  remark?: string;
  /** 长昵称（带表情/特殊格式的完整版）。 */
  longNick?: string;
  /**
   * 在线状态码。**是数字不是字符串**：实测在线用户返回 10。
   * 不同协议实现可能给出不同编码，别硬编码判断，只用来粗筛。
   */
  status?: number;
  /** 扩展状态码，与 status 配套。 */
  extStatus?: number;
  /** 设备电量状态码（手机端登录时可能有值）。 */
  batteryStatus?: number;
  /** 自定义状态文案。实测多数用户为 null。 */
  customStatus?: string | null;
  /** 自定义状态详情。 */
  customStatusDescInfo?: string;
  /** 特权图标集合，键值由协议端定义，原样保留。 */
  privilegeIcons?: Record<string, unknown>;
  /** 企点主账号标记（非 0 表示是企点客服号）。 */
  qidianMasterFlag?: number;
  /** 企点员工标记。 */
  qidianCrewFlag?: number;
  /** 企点企业名。企点号才有值。 */
  qidianEnterpriseName?: string;
}

/** 点赞资料（get_profile_like）。 */

export interface ProfileLike {
  /** 点赞总数。实测某号 532。 */
  totalCount?: number;
  /** 最近点赞的人。 */
  users: Array<{ userId: string; nickname?: string; time?: number }>;
}

/** 单向好友（get_unidirectional_friend_list）。 */

export interface UnidirectionalFriend {
  userId: string;
  /** 昵称。协议端给的是 base64，这里已解码。 */
  nickname: string;
  age?: number;
  sex?: string;
  /** 来源描述。 */
  source?: string;
}

/** 最近联系人（get_recent_contact）。 */

export interface RecentContact {
  /** 'group' 或 'private'。 */
  chatType: 'group' | 'private';
  targetId: string;
  targetName?: string;
  lastMessageTime?: number;
  lastMessageSeq?: number;
}

/** 可疑好友申请（get_doubt_friends_add_request）。 */

export interface DoubtFriendRequest {
  requestId: string;
  requesterUin: string;
  requesterNick?: string;
  /** 申请来源。 */
  source?: string;
  /** 申请时间（秒）。 */
  time?: number;
}

// ---------- 社交资料的原始返回（协议端字段名，snake_case） ----------

export interface RawFriend {
  user_id?: number;
  nickname?: string;
  remark?: string;
  sex?: string;
  age?: number;
  level?: number;
  birthday_year?: number;
  birthday_month?: number;
  birthday_day?: number;
  phone_num?: string;
  email?: string;
  country?: string;
  province?: string;
  city?: string;
  college?: string;
  is_qq_vip?: boolean;
  is_vip?: boolean;
  is_years_vip?: boolean;
  vip_level?: number;
  long_nick?: string;
  category_id?: number;
}

export interface RawStranger {
  user_id?: number;
  nickname?: string;
  qid?: string;
  reg_time?: number;
  sex?: string;
  age?: number;
  level?: number;
  qq_level?: number;
  qqLevel?: number;
  birthday_year?: number;
  birthday_month?: number;
  birthday_day?: number;
  phone_num?: string;
  email?: string;
  country?: string;
  province?: string;
  city?: string;
  college?: string;
  is_vip?: boolean;
  is_years_vip?: boolean;
  is_qq_vip?: boolean;
  vip_level?: number;
  uid?: string;
  remark?: string;
  long_nick?: string;
  status?: number;
  extStatus?: number;
  ext_status?: number;
  batteryStatus?: number;
  customStatus?: string | null;
  customStatusDescInfo?: string;
  privilege_icons?: Record<string, unknown>;
  qidian_master_flag?: number;
  qidian_crew_flag?: number;
  qidian_enterprise_name?: string;
}

export interface RawProfileLike {
  favoriteInfo?: {
    totalCount?: number;
    userInfos?: Array<{ uin?: number; nick?: string; lastTime?: number }>;
  };
}

export interface RawRecentContact {
  chat_type?: number;
  peerUin?: string;
  senderUin?: string;
  peerName?: string;
  remark?: string;
  lastestMsgTime?: number;
  lastestMsgSeq?: number;
}

export interface RawUnidirectional {
  uin?: number;
  uint64_uin?: number;
  bytes_nick?: string;
  nickname?: string;
  uint32_age?: number;
  uint32_sex?: number;
  bytes_source?: string;
  str_uid?: string;
}

export interface RawHonorUser {
  uin?: number;
  name?: string;
  avatar?: string;
  day_count?: number;
}

export interface RawHonor {
  current_talkative?: RawHonorUser | null;
  talkative_list?: RawHonorUser[];
  performer_list?: RawHonorUser[];
  legend_list?: RawHonorUser[];
  strong_newbie_list?: RawHonorUser[];
  emotion_list?: RawHonorUser[];
}

export interface RawShutMember {
  user_id?: number;
  nickname?: string;
  shut_up_time?: number;
}

export interface RawDoubtFriend {
  request_id?: string | number;
  requester_uin?: string | number;
  requester_nick?: string;
  source?: string;
  time?: number;
}

/**
 * 协议端有些字段是 base64 编码的字节串（实测单向好友的昵称与来源都是）。
 * 解不出来就返回空串，由调用方决定怎么退化——不在这里抛异常，
 * 因为「某个字段解不开」不该让整次查询失败。
 */

export interface SendMsgResult {
  ok: boolean;
  /** 成功时协议端回的消息 ID，可用于撤回。 */
  messageId?: string;
  error?: string;
}

/** 合并转发消息（forward）展开后的节点。 */

export interface ForwardNode {
  senderName?: string;
  senderId?: string;
  time?: number;
  /** 该节点的文本（媒体已归一化成占位符）。 */
  content: string;
  segments?: unknown[];
}

// ---------- 群数据 ----------

/** 群荣誉。小群（如 3 人）全部为空，不是出错。 */

export interface GroupHonorInfo {
  /** 当前龙王。小群通常为 null。 */
  currentTalkative?: { userId: string; nickname?: string; avatar?: string; dayCount?: number };
  /** 历史龙王。 */
  talkativeList: Array<{ userId: string; nickname?: string; avatar?: string; dayCount?: number }>;
  /** 群聊之火。 */
  performerList: Array<{ userId: string; nickname?: string; avatar?: string }>;
  /** 群聊炽焰。 */
  legendList: Array<{ userId: string; nickname?: string; avatar?: string }>;
  /** 荣誉成员（活跃天数多）。 */
  strongNewbieList: Array<{ userId: string; nickname?: string; avatar?: string }>;
  /** 快乐源泉。 */
  emotionList: Array<{ userId: string; nickname?: string; avatar?: string }>;
}

/** 群文件系统的容量信息。 */

export interface GroupFileSystemInfo {
  /** 文件数量。 */
  fileCount: number;
  /** 数量上限。实测某群 1500。 */
  limitCount: number;
  /** 已用字节。 */
  usedSpace: number;
  /** 总容量字节。实测某群 10GB。 */
  totalSpace: number;
}

/** @全体 剩余次数。 */

export interface AtAllRemain {
  /** 这个群还能不能 @全体。 */
  canAtAll: boolean;
  /** 本群今日剩余次数。实测 20。 */
  remainForGroup: number;
  /** 自己（机器人账号）剩余次数。实测 10。 */
  remainForSelf: number;
}

/** 群禁言名单里的一项。 */

export interface GroupShutMember {
  userId: string;
  nickname?: string;
  /** 禁言到期时间（秒级时间戳）。0 表示永久或未禁言。 */
  shutUpTime?: number;
}

// ---------- 媒体与凭据 ----------

/** 媒体文件取回结果。`ok:false` 且 error 含 `not found in cache` 表示文件不在缓存里。 */

export interface MediaFileResult {
  ok: boolean;
  /** 本地可读路径（协议端下载后的）。 */
  file?: string;
  /** base64（仅当请求时要求）。 */
  base64?: string;
  error?: string;
}

/** 协议端持有的登录凭据。 */

export interface Credentials {
  /** 登录 Cookie 串（形如 `uin=o1234; skey=@abc...`）。 */
  cookies?: string;
  /**
   * 单独给出的 token。实测 NapCat 会同时给 cookies 和这个字段，
   * 两者用途不同：cookies 用于带登录态的 HTTP 请求，token 用于拼某些
   * 内部接口的鉴权参数。原样保留，别自己从 cookies 里抠。
   */
  token?: string;
  /** CSRF token（bkn），算出来的整数值。 */
  csrfToken?: number;
  /** 协议端报告的 cookie 域。 */
  cookieDomain?: string;
}
