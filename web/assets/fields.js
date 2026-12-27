// 违禁词的配置项在页面上怎么分组、怎么用人话说明。
// 类型、默认值和范围以后端给的 schema 为准；这里没列到的项会自动落进「其他」，不会丢。
export const LEVELS = {
  warning: { name: '警告', cost: 'creditCostWarning', act: 'actWarning' },
  block: { name: '禁止', cost: 'creditCostBlock', act: 'actBlock' },
  severe: { name: '高危', cost: 'creditCostSevere', act: 'actSevere' },
};
export const TIERS = { warning: '警告', block: '禁止', severe: '高危', flood: '刷屏' };
// 顺序与插件的可选值一致，提交时按它拼成 "recall,ban,warn"。
export const ACTIONS = { recall: '撤回', ban: '禁言', kick: '踢出', warn: '提醒' };

export const MATRIX_KEYS = [
  ...Object.values(LEVELS).flatMap((l) => [l.cost, l.act]),
  'creditZeroAction',
];

export const GROUPS = [
  {
    title: '查哪些内容',
    items: {
      ad: ['广告', '中转站、反代、翻墙，以及卖 key、卖账号'],
      political: ['涉政', ''],
      porn: ['色情', ''],
      profanity: ['辱骂', '只拦重度辱骂，常见的吐槽词放行'],
      ai: ['AI 违规', '破甲、外挂一类的资源'],
      illegal: ['违法交易', ''],
      flood: ['刷屏', '发得太快，或同一句连着发'],
    },
  },
  {
    title: '识别方式',
    items: {
      fuzzy: ['识别变体', '繁体、拆字、换字也算'],
      exemptAdmin: ['管理员不受限制', '群主、群管理员和机器人管理员发言不检查'],
    },
  },
  { title: '抓到以后怎么处理', matrix: true, items: {} },
  {
    title: '禁言时长',
    items: {
      banMinutes: ['首次禁言', '', '分钟'],
      banStep: ['每多犯一次，加长', '填 0 表示每次一样长', '分钟'],
      banMaxMinutes: ['最长不超过', '', '分钟'],
      windowSec: ['处罚间隔', '这段时间内再犯同档，只撤回，不重复扣分', '秒'],
    },
  },
  {
    title: '信用分',
    note: '每人从 100 分开始，违规扣分。扣到 0 后执行「扣到 0 分」那一行的动作，再恢复到 100 分。',
    items: {
      credit: ['使用信用分', '关掉后改用下面的「累计次数」'],
      creditBanBelow: ['低于多少分追加禁言', '填 0 表示不追加', '分'],
      creditRecoverPerHour: ['每小时恢复', '', '分'],
      creditGainPerMsg: ['正常发言加分', '', '分'],
      creditGainCooldownSec: ['两次加分至少间隔', '', '秒'],
    },
  },
  {
    title: '累计次数',
    note: '只在信用分关闭时起作用。',
    items: {
      warnToBan: ['满多少次禁言', '填 0 表示不用', '次'],
      warnToKick: ['满多少次踢出', '填 0 表示不踢', '次'],
      ttlHours: ['只算最近', '更早的违规不计，信用分开着时也用它算次数', '小时'],
    },
  },
  {
    title: '刷屏判定',
    items: {
      floodWindowSec: ['统计时间', '', '秒'],
      floodMax: ['这段时间内最多发', '达到这个数就算刷屏', '条'],
      floodRepeat: ['同一句连发', '达到这个数就算刷屏', '条'],
      floodBanMinutes: ['再次刷屏禁言', '第一次只撤回和提醒', '分钟'],
      floodCooldownSec: ['两次处罚间隔', '', '秒'],
    },
  },
  {
    title: '其他',
    rest: true,
    items: {
      recordDays: ['违规记录保存', '到期自动删除，填 0 表示不保存', '天'],
      kickToBlacklist: ['踢出后拒绝再次加入', '需要真实 QQ 账号在线'],
      maxLen: ['长消息分段检查', '每段的字数，一般不用改', '字'],
    },
  },
];

export const BUCKETS = {
  warning: ['警告', '命中后按警告档处理'],
  block: ['禁止', '命中后按禁止档处理'],
  severe: ['高危', '命中后按高危档处理'],
  allow: ['白名单', '完全落在这些词里的内容不拦，填域名会连子域名一起放行'],
};
export const BANKS = { ad: '广告', political: '涉政', porn: '色情', profanity: '辱骂', ai: 'AI 违规', illegal: '违法交易', custom: '自己加的词', flood: '刷屏' };
// 只有全局词库才有的两个旧分类。
export const GLOBAL_BUCKETS = {
  extraProfanity: ['追加辱骂词', '三个字以内按警告，更长按禁止'],
  extraPorn: ['追加色情词', '按高危档处理'],
};

export const rangeOf = (item) => ({ min: item.min ?? Number.MIN_SAFE_INTEGER, max: item.max ?? Number.MAX_SAFE_INTEGER });
export const toActions = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).filter((a) => a in ACTIONS);
export const joinActions = (set) => Object.keys(ACTIONS).filter((a) => set.has(a)).join(',');
export const same = (a, b) => String(a ?? '') === String(b ?? '');
