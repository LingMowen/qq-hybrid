/**
 * 官方接口错误码的可读化。
 *
 * 官方返回的是一串数字，直接打进日志没人看得懂，也不告诉你该怎么做。
 * 这里把**实际会撞到的**那些翻成人话，并给出处置建议。
 *
 * 只收录发送/回复路径上真正会遇到的。频道线和中的应用商店那几百个错误码
 * 不收——收了也没人查。
 */

/** 处置建议的种类，调用方据此决定是重试、换路还是放弃。 */
export type ErrorAction =
  /** 重试可能成功（网络抖动、平台临时异常）。 */
  | 'retry'
  /** 配置/权限问题，重试没用，要人改。 */
  | 'fix-config'
  /** 这条消息本身的问题，换个内容/参数再来。 */
  | 'fix-message'
  /** 放弃：已经过期、已被撤回、不可能成功。 */
  | 'drop';

export interface ErrorHint {
  /** 官方错误码。 */
  code: number;
  /** 人话说明。 */
  desc: string;
  /** 该怎么做。 */
  advice: string;
  action: ErrorAction;
}

const HINTS: Record<number, Omit<ErrorHint, 'code'>> = {
  // ---- 被动回复的寿命与次数 ----
  304103: {
    desc: '消息ID已过期，不能回复',
    advice: '被动回复窗口只有 60 分钟（2026-11-17 之前是 5 分钟），过期只能改发主动消息',
    action: 'drop',
  },
  40034005: {
    desc: '回复消息 msg_id 已过期',
    advice: '同上：超过 60 分钟。不要盲目重试，重试一万次也不会成功',
    action: 'drop',
  },
  40034128: {
    desc: '被动回复时间或次数超限',
    advice: '同一条消息回复次数到顶了（普通 5 次，开发者是该群群主/管理员 50 次）',
    action: 'drop',
  },

  // ---- msg_id / event_id 的归属与有效性 ----
  40034024: {
    desc: '请求参数 msg_id 无效或越权',
    advice: '最常见的原因是把机器人自己发出的消息 id 当锚点，平台会校验归属。要用用户那条消息的 id',
    action: 'fix-message',
  },
  40034025: {
    desc: '请求参数 event_id 无效',
    advice: 'event_id 只能来自 INTERACTION_CREATE / GROUP_ADD_ROBOT / GROUP_MSG_RECEIVE 三类事件',
    action: 'fix-message',
  },
  40034026: {
    desc: '请求参数 event_id 已过期',
    advice: '事件回复窗口也有限，只能放弃',
    action: 'drop',
  },
  40034027: {
    desc: '该事件不支持回复消息',
    advice: '不是所有事件都能回，查一下事件类型',
    action: 'drop',
  },

  // ---- 频控与权限 ----
  40034100: {
    desc: '主动消息发送超过频控限制',
    advice: 'Bot 维度 60 qpm（未认证 30）、单关系 20 qpm、每群每天 1000 条。等窗口滑过去再发',
    action: 'retry',
  },
  40034105: {
    desc: '主动消息发送失败，无权限',
    advice: '群管理员把这个群的机器人主动消息关了。只能改被动回复（带 msg_id）',
    action: 'fix-config',
  },
  40034101: {
    desc: '机器人非群成员',
    advice: '机器人被踢了或者还没进群，先把机器人拉进去',
    action: 'fix-config',
  },
  40054003: {
    desc: '机器人不是群成员',
    advice: '同上，需要重新拉群',
    action: 'fix-config',
  },
  40054002: {
    desc: '机器人被禁言',
    advice: '等管理员解禁，急不了',
    action: 'fix-config',
  },
  40054016: {
    desc: '机器人已下线',
    advice: '开放平台后台把机器人下架了，去后台重新上线',
    action: 'fix-config',
  },

  // ---- 内容问题 ----
  40054005: {
    desc: '消息被去重',
    advice: '同一条消息连续回复时 msg_seq 没换。框架已自动递增，如果你看到这个说明调用方手写了 msgSeq',
    action: 'fix-message',
  },
  40054007: {
    desc: '消息长度超限',
    advice: '切分成多条发',
    action: 'fix-message',
  },
  40054010: {
    desc: '不允许发送URL',
    advice: '这个群或这个机器人没有发链接的权限，去掉 URL 或改用图文卡片',
    action: 'fix-message',
  },
  40034006: {
    desc: '消息内容违规',
    advice: '内容审核没过。不要靠改标点绕，审核是语义级的',
    action: 'fix-message',
  },
  304061: {
    desc: '消息内容无效',
    advice: '检查 msg_type 与内容字段是否对应：0 用 content、2 用 markdown、7 用 media、8 用 card',
    action: 'fix-message',
  },
  22006: {
    desc: '消息类型与内容不匹配',
    advice: '同上，msg_type 和填的字段对不上',
    action: 'fix-message',
  },
  340069: {
    desc: '消息类型无效',
    advice: 'msg_type 只能是 0 / 2 / 7 / 8',
    action: 'fix-message',
  },

  // ---- 富媒体 ----
  40034004: {
    desc: '富媒体信息转存失败',
    advice: '平台下载那个 URL 失败。确认 URL 是公网可访问的 https，且不是临时链接',
    action: 'retry',
  },
  304080: {
    desc: '文件信息无效',
    advice: 'file_info 必须是上传接口原样返回的，不能自己拼',
    action: 'fix-message',
  },

  // ---- 平台侧临时异常 ----
  50055001: {
    desc: '消息发送异常，请稍后重试',
    advice: '平台自己的问题，退避重试',
    action: 'retry',
  },
  50055006: {
    desc: 'ARK 消息发送异常',
    advice: '平台侧，退避重试',
    action: 'retry',
  },
};

/** 把错误码翻成人话。不认识就返回 undefined，调用方原样打日志。 */
export function explainErrorCode(code: number | undefined): ErrorHint | undefined {
  if (code === undefined) return undefined;
  const h = HINTS[code];
  return h ? { code, ...h } : undefined;
}

/**
 * 从接口返回的错误文本里把码捞出来。
 *
 * 平台的错误体长这样，格式并不统一：
 * - `{"message":"...","code":11253,"err_code":40012010}`
 * - `code=11253 ...`
 * - `err_code=40034100`
 * 所以按出现顺序全捞，优先取 `err_code`（它更具体）。
 */
export function extractErrorCodes(text: string): number[] {
  const codes: number[] = [];
  for (const m of text.matchAll(/"(?:err_code|code)"\s*:\s*(\d+)/g)) {
    codes.push(Number(m[1]));
  }
  for (const m of text.matchAll(/(?:err_code|code)=(\d+)/g)) {
    codes.push(Number(m[1]));
  }
  // err_code 在前：它通常是更具体的那个（code 是粗类目）
  return [...new Set(codes)].sort((a, b) => (a >= 40000000 ? -1 : 0) - (b >= 40000000 ? -1 : 0));
}

/** 给日志拼一句「码 + 人话 + 建议」。 */
export function describeError(text: string): string {
  const codes = extractErrorCodes(text);
  for (const c of codes) {
    const h = explainErrorCode(c);
    if (h) return `${c} ${h.desc} → ${h.advice}`;
  }
  return codes.length > 0 ? `未收录的错误码 ${codes.join('/')}` : text.slice(0, 120);
}
