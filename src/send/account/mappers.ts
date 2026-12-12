/**
 * 协议端原始数据 → 给插件看的形状。
 *
 * 这里全是纯函数：进来什么、出去什么，不碰网络、不碰状态。
 * 拆出来的目的不是好看，是**能单独测**——normalizeFile / mapGroupInfo 这类
 * 翻错一个字段，上层会静默拿到 undefined，很难从现象反推。
 */

import { extractText } from '../../recv/onebot.ts';
import type { GroupMember } from '../../types/index.ts';
import type {
  FetchedMessage,
  FriendProfile,
  GroupFile,
  GroupFolder,
  GroupInfoEx,
  RawFriend,
  RawGroupFile,
  RawGroupFolder,
  RawGroupInfoEx,
  RawMember,
  RawMessage,
  RawStranger,
  StrangerProfile
} from './types.ts';

export function normalizeFile(raw: RawGroupFile): GroupFile {
  return {
    fileId: raw.file_id ?? '',
    name: raw.file_name ?? '',
    size: typeof raw.file_size === 'number' ? raw.file_size : undefined,
    busid: typeof raw.busid === 'number' ? raw.busid : undefined,
    uploadTime: typeof raw.upload_time === 'number' ? raw.upload_time : undefined,
    deadTime: typeof raw.dead_time === 'number' ? raw.dead_time : undefined,
    modTime: typeof raw.modify_time === 'number' ? raw.modify_time : undefined,
    downloadTimes: typeof raw.download_times === 'number' ? raw.download_times : undefined,
    uploaderId: raw.uploader === undefined ? undefined : String(raw.uploader),
    uploaderName: raw.uploader_name || undefined,
  };
}

/** 把协议端的文件夹对象收敛成 GroupFolder。 */

export function normalizeFolder(raw: RawGroupFolder): GroupFolder {
  return {
    folderId: raw.folder_id ?? '',
    name: raw.folder_name ?? '',
    createTime: typeof raw.create_time === 'number' ? raw.create_time : undefined,
    creatorId: raw.creator === undefined ? undefined : String(raw.creator),
    creatorName: raw.create_name || undefined,
    totalFileCount: typeof raw.total_file_count === 'number' ? raw.total_file_count : undefined,
    lastUploadTime: typeof raw.last_upload_time === 'number' ? raw.last_upload_time : undefined,
    lastUploaderId: raw.last_uploader === undefined ? undefined : String(raw.last_uploader),
    lastUploaderName: raw.last_uploader_name || undefined,
  };
}

/**
 * 解 HTML 实体。
 *
 * 群公告正文里混着 `&nbsp;` 和 `&#10;`——后者是换行。
 * 不解码的话，一条正常公告读起来就是一串 `&nbsp;&nbsp;&#10;`。
 * 只处理这几个常见实体，不做通用 HTML 解析：正文是纯文本加转义，没有标签要剥。
 */
/**
 * 把数字实体安全地转成字符。
 *
 * 直接 String.fromCodePoint(Number(code)) 会踩两个坑，都会抛异常并穿透
 * 整个 getGroupNotice（那里没有 try/catch）：
 *   1. 码点越界（&#1114112; 超过 0x10FFFF）→ RangeError: Invalid code point
 *   2. 解码失败 → 抛错而非返回原文
 *
 * 这两条都来自**外部数据**（群公告正文），一条公告就能让每次查公告都失败。
 * 所以这里一律降级：转不出来就把实体原样留在文本里，让调用方看见它。
 */

export function safeCodePoint(code: number, original: string): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return original;
  // 代理区单独出现不是合法字符，同样原样保留
  if (code >= 0xd800 && code <= 0xdfff) return original;
  try {
    return String.fromCodePoint(code);
  } catch {
    return original;
  }
}

export function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code: string) => safeCodePoint(Number(code), _))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code: string) => safeCodePoint(parseInt(code, 16), _))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    // 清了实体还不算完：公告里常用一长串 &nbsp; 做缩进或占位，
    // 转成空格后就是几十个连续空白。行尾空格和纯空白行一并清掉，
    // 否则正文读起来中间横着一条空白带。
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{3,}/g, '  ')
    .trim();
}

/**
 * OneBot 返回的成员原始对象。
 *
 * 各实现字段并不统一（SnowLuma / NapCat / Lagrange 各有增删），
 * 所以这里全部写成可选，由 normalizeMember 决定怎么落到 GroupMember 上。
 */

export function normalizeMember(raw: RawMember): GroupMember {
  const role = raw.role === 'owner' || raw.role === 'admin' ? raw.role : 'member';
  return {
    userId: String(raw.user_id ?? ''),
    nickname: raw.nickname ?? '',
    card: raw.card ?? '',
    role,
    level: raw.level === undefined ? undefined : String(raw.level),
    joinTime: typeof raw.join_time === 'number' ? raw.join_time : undefined,
    shutUpTimestamp: typeof raw.shut_up_timestamp === 'number' ? raw.shut_up_timestamp : undefined,
    title: raw.title || undefined,
    online: typeof raw.online === 'boolean' ? raw.online : undefined,
    isRobot: typeof raw.is_robot === 'boolean' ? raw.is_robot : undefined,
    qqLevel: typeof raw.qq_level === 'number' ? raw.qq_level : undefined,
    qage: typeof raw.qage === 'number' ? raw.qage : undefined,
    lastSentTime: typeof raw.last_sent_time === 'number' ? raw.last_sent_time : undefined,
  };
}

/** 一次 action 调用的返回。 */

export function mapGroupInfo(raw: RawGroupInfoEx): GroupInfoEx {
  const out: GroupInfoEx = {
    groupId: String(raw.group_id ?? ''),
    groupName: raw.group_name ?? '',
  };
  if (raw.group_remark) out.groupRemark = raw.group_remark;
  if (typeof raw.member_count === 'number') out.memberCount = raw.member_count;
  if (typeof raw.max_member_count === 'number') out.maxMemberCount = raw.max_member_count;
  if (typeof raw.group_create_time === 'number') out.groupCreateTime = raw.group_create_time;
  if (typeof raw.group_level === 'number') out.groupLevel = raw.group_level;
  if (raw.group_memo) out.groupMemo = raw.group_memo;
  if (raw.group_description) out.groupDescription = raw.group_description;
  if (typeof raw.group_all_shut === 'number') out.groupAllShut = raw.group_all_shut;
  return out;
}

/** 机器人自身账号信息。 */

export function decodeBase64(v: string | undefined): string {
  if (!v) return '';
  try {
    return Buffer.from(v, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

export function mapFriend(raw: RawFriend): FriendProfile {
  const out: FriendProfile = {
    userId: String(raw.user_id ?? ''),
    nickname: raw.nickname ?? '',
  };
  if (raw.remark) out.remark = raw.remark;
  if (raw.sex) out.sex = raw.sex;
  if (typeof raw.age === 'number') out.age = raw.age;
  if (typeof raw.level === 'number') out.level = raw.level;
  if (typeof raw.birthday_year === 'number') out.birthdayYear = raw.birthday_year;
  if (typeof raw.birthday_month === 'number') out.birthdayMonth = raw.birthday_month;
  if (typeof raw.birthday_day === 'number') out.birthdayDay = raw.birthday_day;
  if (raw.phone_num) out.phoneNum = raw.phone_num;
  if (raw.email) out.email = raw.email;
  if (raw.country) out.country = raw.country;
  if (raw.province) out.province = raw.province;
  if (raw.city) out.city = raw.city;
  if (raw.college) out.college = raw.college;
  if (typeof raw.is_qq_vip === 'boolean') out.isQqVip = raw.is_qq_vip;
  if (typeof raw.is_vip === 'boolean') out.isVip = raw.is_vip;
  if (typeof raw.is_years_vip === 'boolean') out.isYearsVip = raw.is_years_vip;
  if (typeof raw.vip_level === 'number') out.vipLevel = raw.vip_level;
  if (raw.long_nick) out.longNick = raw.long_nick;
  if (typeof raw.category_id === 'number') out.categoryId = raw.category_id;
  return out;
}

// ---------- 消息操作 ----------

/** 发送结果。和 ApproveResult 同构，但语义分开，避免调用方把「踢人失败」当「发送失败」。 */

export function mapStranger(raw: RawStranger, fallbackUserId: string): StrangerProfile {
  const out: StrangerProfile = {
    userId: String(raw.user_id ?? fallbackUserId),
    nickname: raw.nickname ?? '',
  };
  if (raw.qid) out.qid = raw.qid;
  if (typeof raw.reg_time === 'number') out.regTime = raw.reg_time;
  if (raw.sex) out.sex = raw.sex;
  if (typeof raw.age === 'number') out.age = raw.age;
  if (typeof raw.level === 'number') out.level = raw.level;
  if (typeof raw.qq_level === 'number') out.qqLevel = raw.qq_level;
  else if (typeof raw.qqLevel === 'number') out.qqLevel = raw.qqLevel;
  if (typeof raw.birthday_year === 'number') out.birthdayYear = raw.birthday_year;
  if (typeof raw.birthday_month === 'number') out.birthdayMonth = raw.birthday_month;
  if (typeof raw.birthday_day === 'number') out.birthdayDay = raw.birthday_day;
  if (raw.phone_num) out.phoneNum = raw.phone_num;
  if (raw.email) out.email = raw.email;
  if (raw.country) out.country = raw.country;
  if (raw.province) out.province = raw.province;
  if (raw.city) out.city = raw.city;
  if (raw.college) out.college = raw.college;
  if (typeof raw.is_vip === 'boolean') out.isVip = raw.is_vip;
  if (typeof raw.is_years_vip === 'boolean') out.isYearsVip = raw.is_years_vip;
  if (typeof raw.is_qq_vip === 'boolean') out.isQqVip = raw.is_qq_vip;
  if (typeof raw.vip_level === 'number') out.vipLevel = raw.vip_level;
  if (raw.uid) out.uid = raw.uid;
  if (raw.remark) out.remark = raw.remark;
  if (raw.long_nick) out.longNick = raw.long_nick;
  // status 是数字，0 也可能是合法值，所以不能写成 if (raw.status)
  if (typeof raw.status === 'number') out.status = raw.status;
  if (typeof raw.extStatus === 'number') out.extStatus = raw.extStatus;
  else if (typeof raw.ext_status === 'number') out.extStatus = raw.ext_status;
  if (typeof raw.batteryStatus === 'number') out.batteryStatus = raw.batteryStatus;
  if (raw.customStatus !== undefined) out.customStatus = raw.customStatus;
  if (raw.customStatusDescInfo) out.customStatusDescInfo = raw.customStatusDescInfo;
  if (raw.privilege_icons && typeof raw.privilege_icons === 'object') {
    out.privilegeIcons = raw.privilege_icons;
  }
  if (typeof raw.qidian_master_flag === 'number') out.qidianMasterFlag = raw.qidian_master_flag;
  if (typeof raw.qidian_crew_flag === 'number') out.qidianCrewFlag = raw.qidian_crew_flag;
  if (raw.qidian_enterprise_name) out.qidianEnterpriseName = raw.qidian_enterprise_name;
  return out;
}

/**
 * 协议端的消息对象 → `FetchedMessage`。
 *
 * 原来它是 `OneBotAccount` 的私有方法（纯函数，不碰 this），被 getMsg /
 * getGroupMsgHistory / getFriendMsgHistory 三处共用。拆领域时提到这里，
 * 三处调用同一个实现，不会出现「查历史和查单条返回形状不一致」。
 */
export function mapMessage(d: RawMessage): FetchedMessage {
    return {
      messageId: String(d.message_id ?? ''),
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
