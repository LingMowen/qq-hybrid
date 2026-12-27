// 演示数据：全部虚构，只存在于这个页面的内存里，刷新即还原。
// 12 位号码不是真实存在的 QQ 号或群号，避免误指真人。
import { schema } from './demo-schema.js';
import { detect } from './demo-engine.js';

const wait = (v) => new Promise((r) => setTimeout(() => r(structuredClone(v)), 120));
const min = (m) => Date.now() - m * 60000;
const ago = (hours) => min(hours * 60);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
let session = null;
const boss = () => { if (session?.role !== 'botAdmin') fail('只有机器人管理员能做这个操作', 403); };

const groups = [
  { id: '900000000379', name: '交流一群', members: 1486, real: true, bot: true, bound: true, level: 'L1' },
  { id: '900000000052', name: '交流二群', members: 912, real: true, bot: true, bound: true, level: 'L2' },
  { id: '900000000618', name: '插件开发群', members: 204, real: true, bot: true, bound: true, level: 'L1' },
  { id: '900000000733', name: '新人接待群', members: 67, real: true, bot: null, bound: false, level: null },
  { id: '900000000840', name: '公告频道群', members: 1990, real: true, bot: false, bound: true, level: 'L1' },
];
let requests = [
  { id: 'r1', kind: 'add', groupId: '900000000379', groupName: '交流一群', qq: '100000000511', nickname: '海盐汽水', comment: '看文档找过来的，想学写插件' },
  { id: 'r2', kind: 'add', groupId: '900000000379', groupName: '交流一群', qq: '100000000638', nickname: '低价出号私我', comment: '' },
  { id: 'r3', kind: 'invite', groupId: '900000000618', groupName: '插件开发群', qq: '100000000207', nickname: '阿岚', comment: '群友邀请' },
];
const plugins = [
  { id: 'word-filter', name: '违禁词', version: '0.4.0', description: '检查群消息，按档位提醒、撤回、禁言，并记信用分', priority: 100, state: 'running', configurable: true },
  { id: 'group-admin', name: '群聊管理', version: '1.3.0', description: '禁言、踢人、头衔、群名片，以及入群欢迎等自动动作', priority: 0, state: 'running', configurable: true },
  { id: 'admin-review', name: '入群审核', version: '1.1.2', description: '人工审核入群申请，核查成员', priority: 0, state: 'running', configurable: true },
  { id: 'command-panel', name: '指令面板', version: '0.8.0', description: '把常用指令放进群里输入框的菜单', priority: 0, state: 'running', configurable: false },
  { id: 'settings-center', name: '设置中心', version: '1.0.4', description: '在群里点按钮改各插件的设置', priority: 0, state: 'running', configurable: false },
  { id: 'version-monitor', name: '版本监控', version: '2.0.1', description: '有新版本时在群里通知', priority: 0, state: 'running', configurable: true },
  { id: 'self-check', name: '自检', version: '0.2.0', description: '检查两条线路和各插件是否正常', priority: 0, state: 'failed', error: '入口文件加载失败', configurable: false },
  { id: 'demo-commands', name: '示例指令', version: '0.1.0', description: '最小的指令示例，给写插件的人参考', priority: 0, state: 'off', configurable: true },
];
const defaultsOf = (list) => Object.fromEntries(list.map((x) => [x.key, x.default]));
const pluginSchemas = {
  'group-admin': [
    { key: 'welcome', label: '入群欢迎', type: 'boolean', default: true, description: '有人进群时发一句欢迎' },
    { key: 'welcomeText', label: '欢迎语', type: 'string', default: '欢迎，先看一下群公告', placeholder: '不填就用默认欢迎语' },
    { key: 'muteMinutes', label: '默认禁言', type: 'number', min: 1, max: 43200, default: 10, description: '指令里没写时长时用这个，单位分钟' },
    { key: 'notices', label: '通知哪些事', type: 'multi-select', default: ['leave'], options: [{ label: '有人退群', value: 'leave' }, { label: '改群名片', value: 'card' }, { label: '换管理员', value: 'admin' }] },
  ],
  'admin-review': [{ key: 'maxMembers', label: '人数上限', type: 'number', min: 0, max: 3000, default: 1990, description: '到这个人数后不再通过申请，0 表示不限' }],
  'version-monitor': [
    { key: 'interval', label: '检查间隔', type: 'number', min: 5, max: 1440, default: 30, description: '单位分钟' },
    { key: 'mode', label: '通知样式', type: 'select', default: 'image', options: [{ label: '图片', value: 'image' }, { label: '文字', value: 'text' }] },
  ],
  'demo-commands': [{ key: 'menuTitle', label: '菜单标题', type: 'string', default: '群助手指令' }],
};
const pluginOwn = { 'group-admin': { muteMinutes: 30 } };

const filterDefaults = defaultsOf(schema);
const scopeOwn = {
  global: {},
  900000000840: {},
  900000000379: { banMinutes: 30, actBlock: 'recall,ban,warn' },
  900000000052: {},
  900000000618: { profanity: false, creditBanBelow: 50 },
};
const words = {
  global: { warning: ['互关'], block: ['代充', '低价出号', '免费领会员'], severe: [], allow: ['example.com', '数据中转'], extraProfanity: [], extraPorn: [] },
  900000000379: { warning: [], block: ['拼车', '合租账号'], severe: ['加群领券'], allow: ['docs.example.org'] },
  900000000052: { warning: [], block: [], severe: [], allow: [] },
  900000000840: { warning: [], block: [], severe: [], allow: [] },
  900000000618: { warning: ['催更'], block: [], severe: [], allow: [] },
};
const person = (id, qq, nickname, card, role, days, score, strikes, count, hours) => ({ id, qq, nickname, card, role, joinedAt: days && ago(days * 24), score, strikes, count, lastAt: ago(hours) });
const members = {
  900000000379: [
    person('a', '100000000417', '夜航船', '接单勿扰', 'member', 12, 25, 1, 3, 0.4),
    person('b', '100000000902', '柚子茶', '', 'member', 203, 50, 0, 1, 2),
    person('c', null, null, null, null, 0, 75, 0, 1, 5),
    person('d', '100000000156', '老陈不熬夜', '老陈', 'member', 460, 90, 2, 4, 9),
    person('e', '100000000771', null, null, null, 0, 95, 0, 0, 31),
  ],
  900000000052: [],
  900000000618: [person('f', '100000000264', '编译通过了吗', '', 'admin', 88, 80, 0, 2, 1)],
};
const hitOf = (minutes, g, who, level, bank, word, text, actions, scoreBefore, scoreAfter, extra = {}) => {
  const m = members[g].find((x) => x.id === who);
  return { id: `v${minutes}`, at: min(minutes), groupId: g, groupName: groups.find((x) => x.id === g).name, memberId: who, qq: m.qq, nickname: m.nickname, card: m.card, level, bank, word, text, actions, failed: [], muteMinutes: actions.includes('ban') ? 30 : 0, scoreBefore, scoreAfter, ...extra };
};
const violations = [
  hitOf(24, '900000000379', 'a', 'block', 'ad', '中转站', '中转站便宜出，倍率低，要的私聊我', ['recall', 'ban', 'warn'], 50, 25),
  hitOf(61, '900000000618', 'f', 'warning', 'custom', '催更', '催更催更，什么时候发新版', ['warn'], 90, 80),
  hitOf(118, '900000000379', 'b', 'severe', 'custom', '加群领券', '加群领券，满减叠加，先到先得', ['recall', 'ban', 'warn'], 100, 50, { failed: ['ban'] }),
  hitOf(300, '900000000379', 'c', 'block', 'ad', '反代', 'nginx 反代怎么配，老是 502', ['recall', 'ban', 'warn'], 100, 75),
  hitOf(540, '900000000379', 'd', 'warning', 'custom', '互关', '互关吗，刚建的号', ['warn'], 100, 90),
  hitOf(1500, '900000000379', 'a', 'block', 'ad', 'api.example.top', '试试这个 https://api.example.top/v1 稳得很', ['recall', 'ban', 'warn'], 75, 50),
  hitOf(1640, '900000000379', 'a', 'flood', 'flood', '', '在吗在吗在吗', ['recall', 'warn'], 100, 75),
  hitOf(2980, '900000000379', 'd', 'block', 'custom', '拼车', '有人一起拼车吗，还差两个', ['recall', 'ban', 'warn'], 100, 75),
];
const audit = [
  { id: 'l1', at: ago(1.2), who: '机器人管理员', action: '修改过滤规则', target: '交流一群', detail: '首次禁言 10 分钟改为 30 分钟', ok: true },
  { id: 'l2', at: ago(3), who: '群管理员', action: '通过入群申请', target: '交流一群', detail: '100000000345', ok: true },
  { id: 'l3', at: ago(26), who: '机器人管理员', action: '停用插件', target: '示例指令', detail: '', ok: true },
  { id: 'l4', at: ago(27), who: '机器人管理员', action: '保存插件设置', target: '版本监控', detail: '检查间隔 0 分钟，超出范围', ok: false },
];
let auditId = 10;
const note = (action, target, detail = '') => audit.unshift({ id: 'l' + auditId++, at: Date.now(), who: session.name, action, target, detail, ok: true });
const mainSchema = [
  { key: 'groupPerMinute', label: '每群每分钟最多发', type: 'number', min: 0, max: 60, default: 10 },
  { key: 'dedupeSeconds', label: '同样的话不重复发', type: 'number', min: 0, max: 3600, default: 60 },
  { key: 'fallback', label: '发不出去时换真实账号发', type: 'boolean', default: false },
  { key: 'allowSend', label: '允许真实账号发言', type: 'boolean', default: false },
];
const mainOwn = {};
// 成员按固定规则生成，群名片和身份挑几个特别的。
const NAMES = ['海盐汽水', '半糖去冰', '山间听雨', '阿岚', '今天写完了吗', '云朵收藏家', '小满', '南风知意', '一只橘猫', '夜跑的人', '白日梦', '慢慢来'];
const roster = {};
function rosterOf(g) {
  return (roster[g] ??= [
    { qq: '100000000001', nickname: '群主本人', card: '', title: '', role: 'owner', joinedAt: ago(24 * 900), lastSentAt: ago(3), mutedUntil: 0 },
    { qq: '100000000007', nickname: '接待员小七', card: '', title: '', role: 'admin', joinedAt: ago(24 * 400), lastSentAt: ago(1), mutedUntil: 0, isSelf: true },
    { qq: '100000000088', nickname: '小助手', card: '值班', title: '', role: 'admin', joinedAt: ago(24 * 380), lastSentAt: ago(9), mutedUntil: 0 },
    ...(members[g] ?? []).filter((m) => m.qq && m.nickname && m.role === 'member').map((m) => ({ qq: m.qq, nickname: m.nickname, card: m.card, title: '', role: 'member', joinedAt: m.joinedAt, lastSentAt: m.lastAt, mutedUntil: m.score < 50 ? Date.now() + 18 * 60000 : 0 })),
    ...Array.from({ length: 70 }, (_, i) => ({ qq: String(100000001000 + i * 7), nickname: NAMES[i % NAMES.length] + (i < NAMES.length ? '' : Math.floor(i / NAMES.length) + 1), card: i % 9 === 4 ? '新人' + i : '', title: i === 5 ? '老朋友' : '', role: 'member', joinedAt: ago(24 * (5 + i * 11)), lastSentAt: i % 13 === 6 ? null : ago(2 + i * 5), mutedUntil: 0 })),
  ]);
}
const panels = {
  'group-admin': { summary: '入群欢迎和群事件提醒', groups: [
    { name: '自动动作', items: [{ label: '入群欢迎', say: '群管 开关 欢迎', active: true }, { label: '退群提醒', say: '群管 开关 退群提醒', active: false }, { label: '改名提醒', say: '群管 开关 改名提醒', active: false }] },
    { name: '查询', items: [{ label: '今日统计', say: '群管 统计' }, { label: '操作记录', say: '群管 记录' }] }] },
  'version-monitor': { summary: '有新版本时在群里通知', groups: [
    { name: '通知样式', items: [{ label: '图片', say: '版本设置 图片', active: true }, { label: '文字', say: '版本设置 文字', active: false }] },
    { name: '通知范围', items: [{ label: '提醒全体', say: '版本设置 全体', active: false, owner: true }] }] },
};
const panelState = {};
const panelOf = (g) => (panelState[g] ??= structuredClone(panels));
const panelRows = (g) => Object.entries(panelOf(g)).filter(([id]) => plugins.find((p) => p.id === id).state === 'running')
  .map(([id, p]) => ({ id, name: plugins.find((x) => x.id === id).name, summary: p.summary, groups: p.groups.map((x) => ({ name: x.name, items: x.items.map((i) => ({ label: i.label, say: i.say, active: i.active ?? null, allowed: !i.owner || session.role === 'botAdmin' })) })) }));
const inGroup = (g) => { const x = groups.find((i) => i.id === g); if (!x?.bound || !x.bot) fail('官方机器人不在这个群里，功能已暂停'); return x; };
let startedAt = ago(31), pendingRestart = false, offlineUntil = 0;
const LOGS = [
  ['info', 'core', '状态 {"onebot":"connected","official":"ready"}'], ['info', 'plugin', '已加载 word-filter（违禁词）'], ['info', '违禁词', '违禁词命中 档 block 规则 ad.relay'], ['error', 'plugin', 'self-check: 加载入口失败'],
  ['info', 'acct', '群 900000000379 禁言成功'], ['warn', 'off', 'WS 断开 (code=1006)，5 秒后重连'], ['info', 'off', 'RESUMED，会话已恢复'], ['info', 'hot', 'version-monitor: 已热重载'], ['warn', 'send', '群 900000000840 不在群，已拒绝发送'], ['info', 'ob', '已连接'],
];
const logLines = Array.from({ length: 90 }, (_, i) => { const [level, scope, text] = LOGS[i % LOGS.length]; const d = new Date(min(i * 3 + 1)); return { id: 'n' + i, time: d.toTimeString().slice(0, 8), level, scope, text }; });
let admins = [{ qq: '100000000001', nickname: '群主本人' }, { qq: '100000000088', nickname: '小助手' }];
const binding = {};

const nameOfScope = (s) => (s === 'global' ? '全局默认' : groups.find((g) => g.id === s).name);
const filterBase = (s) => (s === 'global' ? filterDefaults : { ...filterDefaults, ...scopeOwn.global });
const merge = (own, patch) => { for (const [k, v] of Object.entries(patch)) if (v === null) delete own[k]; else own[k] = v; };
const labelOf = (list, patch) => Object.keys(patch).map((k) => list.find((x) => x.key === k)?.label ?? k).join('、');
const wordView = (s) => ({ own: words[s], inherited: s === 'global' ? null : words.global });
const writable = (s) => { if (s === 'global') boss(); };

export const api = {
  async session() { return session ?? fail('未登录', 401); },
  async login(role) {
    session = { role, name: role === 'botAdmin' ? '机器人管理员' : '群管理员' };
    return wait(session);
  },
  async logout() { session = null; },
  overview: () => wait({
    channels: {
      onebot: { state: 'connected', name: '接待员小七', qq: '100000000007', since: ago(31), received: 1284 },
      official: { state: 'connected', name: '小七机器人', since: ago(6), received: 96, sent: 41 },
    },
    today: { total: 5, warning: 2, block: 2, severe: 1, flood: 0 },
    events: [
      { at: ago(6), channel: 'official', ok: true, text: '官方机器人重新连上' },
      { at: ago(6.05), channel: 'official', ok: false, text: '官方机器人断开' },
      { at: ago(31), channel: 'onebot', ok: true, text: '真实账号连上' },
    ],
  }),
  groups: () => wait(groups),
  async startBind(g) {
    binding[g] = { nonce: '绑定 ' + Math.random().toString(36).slice(2, 8).toUpperCase(), expiresAt: Date.now() + 120000, started: Date.now() };
    return wait(binding[g]);
  },
  // 演示里 4 秒后就当作群里有人发出了口令。
  bindState: (g) => wait({ candidate: binding[g] && Date.now() - binding[g].started > 4000 ? { openid: 'DEMO0000000000000000000000000733', level: 'L1' } : null }),
  async confirmBind(g) {
    boss();
    const x = groups.find((i) => i.id === g);
    Object.assign(x, { bound: true, bot: true, level: 'L1' });
    scopeOwn[g] = {};
    words[g] = { warning: [], block: [], severe: [], allow: [] };
    members[g] = [];
    note('绑定群', x.name);
    return wait(x);
  },
  async groupMembers(g, { q, filter, before }) {
    inGroup(g);
    const word = q?.toLowerCase();
    const all = rosterOf(g).filter((m) => (!word || [m.qq, m.nickname, m.card].some((x) => x?.toLowerCase().includes(word)))
      && (!filter || (filter === 'admin' ? m.role !== 'member' : m.mutedUntil > Date.now())));
    const from = Number(before ?? 0);
    return wait({ self: rosterOf(g).find((m) => m.isSelf).role, total: all.length, rows: all.slice(from, from + 30), next: from + 30 < all.length ? String(from + 30) : null });
  },
  async manageMember(g, qq, { action, minutes, text, reject }) {
    const x = inGroup(g);
    const m = rosterOf(g).find((i) => i.qq === qq) ?? fail('这个人已经不在群里了');
    if (m.role !== 'member') fail('真实账号的群内身份不够，不能管理对方', 403);
    if (action === 'mute') m.mutedUntil = Date.now() + minutes * 60000;
    if (action === 'unmute') m.mutedUntil = 0;
    if (action === 'card') m.card = text;
    if (action === 'title') fail('只有群主能设头衔', 403);
    if (action === 'kick') roster[g] = roster[g].filter((i) => i !== m);
    note({ mute: '禁言成员', unmute: '解除禁言', card: '改群名片', kick: '移出成员' }[action], x.name, [qq, minutes && `${minutes} 分钟`, text, reject && '拒绝再次申请'].filter(Boolean).join('，'));
    return wait(action === 'kick' ? {} : m);
  },
  async muteAll(g, on) {
    note(on ? '全体禁言' : '解除全体禁言', inGroup(g).name);
    return wait({});
  },
  async sendMessage(g, text) {
    const x = inGroup(g);
    if (x.level === 'L2') fail('群主关掉了「机器人主动发言」，只能回复群友的消息');
    note('发群消息', x.name, `${text.length} 字`);
    return wait({});
  },
  groupPlugins: async (g) => wait(panelRows(inGroup(g).id)),
  async runPlugin(g, id, say) {
    const x = inGroup(g);
    for (const row of panelOf(g)[id]?.groups ?? []) {
      const item = row.items.find((i) => i.say === say);
      if (!item) continue;
      if (row.name === '通知样式') row.items.forEach((i) => (i.active = i === item));
      else if (item.active !== undefined) item.active = !item.active;
      note('执行插件指令', x.name, say);
      return wait(panelRows(g));
    }
    return fail('插件没有声明这条指令');
  },
  async logs({ level, q, before }) {
    boss();
    const all = logLines.filter((x) => (!level || x.level === 'error' || (level === 'warn' && x.level === 'warn')) && (!q || x.text.toLowerCase().includes(q.toLowerCase())));
    const from = Number(before ?? 0);
    return wait({ available: true, rows: all.slice(from, from + 40), next: from + 40 < all.length ? String(from + 40) : null });
  },
  runtime: () => wait({ online: Date.now() > offlineUntil, startedAt, canRestart: true, pendingRestart }),
  async restart() {
    boss();
    note('重启机器人', '机器人');
    offlineUntil = Date.now() + 4000;
    startedAt = offlineUntil;
    pendingRestart = false;
    return wait({});
  },
  requests: () => wait(requests),
  async review(id, approve, reason) {
    const r = requests.find((x) => x.id === id) ?? fail('这条申请已经被处理过了');
    requests = requests.filter((x) => x !== r);
    note(approve ? '通过入群申请' : '拒绝入群申请', r.groupName, [r.qq, reason].filter(Boolean).join('，'));
    return wait({ ok: true });
  },
  plugins: () => wait(plugins),
  async setPlugin(id, enabled) {
    boss();
    const p = plugins.find((x) => x.id === id);
    p.state = enabled ? 'running' : 'off';
    note(enabled ? '启用插件' : '停用插件', p.name);
    return wait(plugins);
  },
  pluginSettings: (id) => wait({ schema: pluginSchemas[id], own: (pluginOwn[id] ??= {}), base: defaultsOf(pluginSchemas[id]) }),
  async savePlugin(id, patch) {
    boss();
    merge((pluginOwn[id] ??= {}), patch);
    note('保存插件设置', plugins.find((x) => x.id === id).name, labelOf(pluginSchemas[id], patch));
    return api.pluginSettings(id);
  },
  scopes: () => wait([{ id: 'global', name: '全局默认', readOnly: session.role !== 'botAdmin' }, ...groups.filter((g) => g.bound).map((g) => ({ id: g.id, name: g.name, readOnly: false }))]),
  rules: (s) => wait({ schema: s === 'global' ? schema : schema.filter((x) => x.key !== 'recordDays'), own: scopeOwn[s], base: filterBase(s) }),
  async saveRules(s, patch) {
    writable(s);
    merge(scopeOwn[s], patch);
    note('修改过滤规则', nameOfScope(s), labelOf(schema, patch));
    return api.rules(s);
  },
  words: (s) => wait(wordView(s)),
  async editWord(s, op, bucket, word) {
    writable(s);
    const list = words[s][bucket];
    if (op === 'add' && list.includes(word)) fail('这个词已经在列表里了');
    words[s][bucket] = op === 'clear' ? [] : op === 'add' ? [...list, word] : list.filter((w) => w !== word);
    note({ add: '添加词条', remove: '删除词条', clear: '清空词条' }[op], nameOfScope(s), word ?? '');
    return wait(wordView(s));
  },
  // 演示只认几句固定例子和自己加的词，见 demo-engine.js。
  async test(s, text, draft = {}) {
    const cfg = { ...filterBase(s), ...scopeOwn[s] };
    for (const [k, v] of Object.entries(draft)) cfg[k] = v === null ? filterBase(s)[k] : v;
    const all = { ...words.global };
    if (s !== 'global') for (const [k, list] of Object.entries(words[s])) all[k] = [...all[k], ...list];
    const hit = cfg.enabled ? detect(text, cfg, all) : null;
    return wait({ hit: hit && { level: hit.level, bank: hit.bank, word: /^[a-z]+$/.test(hit.word) && !text.toLowerCase().includes(hit.word) ? '' : hit.word } });
  },
  members: (s) => wait(members[s] ?? []),
  async setScore(s, id, score) {
    const m = members[s].find((x) => x.id === id);
    note('调整信用分', nameOfScope(s), `${m.qq ?? '未绑定 QQ'}，${m.score} 改为 ${score}`);
    m.score = score;
    return wait(m);
  },
  async violations({ group, level, q, before }) {
    const all = violations.filter((v) => (!group || v.groupId === group) && (!level || v.level === level)
      && (!q || [v.text, v.qq, v.nickname, v.card].some((x) => x?.toLowerCase().includes(q.toLowerCase()))));
    const from = before ? all.findIndex((v) => v.id === before) + 1 : 0;
    const rows = all.slice(from, from + 6);
    return wait({ rows, next: from + 6 < all.length ? rows.at(-1).id : null, days: scopeOwn.global.recordDays ?? 30 });
  },
  audit: () => wait({ rows: audit, next: null }),
  settings: () => wait({ schema: mainSchema, own: mainOwn, base: defaultsOf(mainSchema) }),
  async saveSettings(patch) {
    boss();
    merge(mainOwn, patch);
    pendingRestart = true;
    note('修改机器人设置', '机器人', labelOf(mainSchema, patch));
    return api.settings();
  },
  admins: () => wait(admins),
  async addAdmin(qq) {
    boss();
    if (admins.some((a) => a.qq === qq)) fail('这个人已经是机器人管理员了');
    admins = [...admins, { qq, nickname: null }];
    pendingRestart = true;
    note('添加机器人管理员', qq);
    return wait(admins);
  },
  async removeAdmin(qq) {
    boss();
    if (admins.length === 1) fail('至少要留一位机器人管理员');
    admins = admins.filter((a) => a.qq !== qq);
    pendingRestart = true;
    note('移除机器人管理员', qq);
    return wait(admins);
  },
};
