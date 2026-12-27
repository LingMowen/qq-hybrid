// 单个群：成员管理、插件操作、发消息。
import { api } from '../api.js';
import { duration } from '../penalty.js';
import { ROLES, ago, ask, attempt, busy, copy, dialog, empty, h, nameOf, num, toast } from '../ui.js';

const TABS = { members: '成员', plugins: '插件操作', send: '发消息' };

export async function group({ go, path }, list) {
  const g = list.find((x) => x.id === path[1]);
  const back = h('button', { className: 'link back', onclick: () => go('groups') }, '返回群列表');
  if (!g) return h('div', { className: 'page' }, back, empty('没有找到这个群', '真实账号可能已经不在这个群里。'));
  const tab = TABS[path[2]] ? path[2] : 'members';
  const body = { members, plugins, send }[tab];
  return h('div', { className: 'page wide' }, back,
    h('div', { className: 'filter-head' },
      h('div', {}, h('h1', {}, g.name), h('p', { className: 'qq n' }, g.id, ' ', copy(g.id, '群号'))),
      g.bound && h('button', { className: 'btn', onclick: () => go(`filter/rules/${g.id}`) }, '违禁词设置'),
      h('nav', { className: 'tabs', 'aria-label': g.name }, Object.entries(TABS).map(([k, name]) => h('button', { 'aria-current': k === tab ? 'page' : null, onclick: () => go(`groups/${g.id}/${k}`) }, name)))),
    !g.bound ? empty('这个群还没绑定', '绑定后才能在这里管理。请回到群列表完成绑定。')
      : g.bot === false ? empty('官方机器人不在这个群里', '这个群的功能已暂停。把官方机器人重新拉进群后就能继续管理。')
        : await body(g));
}

/* 成员 */
const RANK = { member: 0, admin: 1, owner: 2 };
const muted = (m) => m.mutedUntil && m.mutedUntil > Date.now();
async function members(g) {
  const f = { q: '', filter: '' };
  const body = h('tbody', {});
  const none = h('div', {}, empty('没有符合条件的成员', '换个昵称或 QQ 号再试。'));
  const more = h('button', { className: 'btn foot' }, '再看一些');
  const total = h('p', { className: 'note' });
  const limits = h('div', {});
  let rows = [], self = null, cursor, run = 0;
  const can = (m) => !m.isSelf && RANK[self] > RANK[m.role];
  async function load(reset) {
    const mine = ++run;
    const r = await busy(more, () => api.groupMembers(g.id, { ...f, before: reset ? undefined : cursor }));
    if (!r || mine !== run) return;
    self = r.self;
    rows = reset ? r.rows : [...rows, ...r.rows];
    cursor = r.next;
    total.replaceChildren(f.q || f.filter ? '找到 ' : '共 ', num(r.total), ' 人');
    limits.replaceChildren(...(self === 'member' ? [h('p', { className: 'notice' }, '真实账号在这个群里只是普通成员，不能禁言、踢人或改名片。请让群主把它设为管理员。')] : []));
    fill();
  }
  function fill() {
    none.hidden = rows.length > 0;
    more.hidden = !cursor;
    body.replaceChildren(...rows.map((m) => h('tr', {},
      h('th', { scope: 'row' },
        h('div', { className: 'person' }, nameOf(m), ROLES[m.role] && h('span', { className: 'tag' }, ROLES[m.role]), m.title && h('span', { className: 'tag' }, m.title)),
        m.card && m.nickname && m.card !== m.nickname && h('div', { className: 'hint' }, `昵称 ${m.nickname}`),
        h('div', { className: 'qq n' }, m.qq, ' ', copy(m.qq, 'QQ 号'))),
      h('td', { 'data-label': '状态' }, muted(m) ? h('span', { className: 'did bad' }, `禁言中，还剩 ${duration(Math.max(1, Math.ceil((m.mutedUntil - Date.now()) / 60000)))}`) : '正常'),
      h('td', { 'data-label': '最近发言' }, m.lastSentAt ? ago(m.lastSentAt) : '查不到'),
      h('td', {}, m.isSelf ? h('span', { className: 'hint' }, '机器人的真实账号') : h('button', { className: 'link', 'aria-label': `管理 ${nameOf(m)}`, onclick: () => open(m) }, can(m) ? '管理' : '查看'))))); 
  }
  function open(m) {
    const area = h('div', {});
    const d = dialog(nameOf(m), area);
    const done = (next, text) => {
      rows = next.qq ? rows.map((x) => (x.qq === m.qq ? next : x)) : rows.filter((x) => x.qq !== m.qq);
      d.close();
      fill();
      toast(text);
    };
    const act = async (button, what, text) => {
      const next = await busy(button, () => api.manageMember(g.id, m.qq, what));
      if (next) done(next, text);
    };
    const step = (title, lead, fields, yes, danger, submit) => {
      area.replaceChildren(h('form', { onsubmit: (e) => (e.preventDefault(), submit(e.submitter)) }, h('p', {}, lead), fields,
        h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: show }, '返回'), h('button', { className: danger ? 'btn danger' : 'btn primary' }, yes))));
      d.querySelector('h2').textContent = title;
      area.querySelector('input, select')?.focus();
    };
    function mute() {
      const pick = h('select', { id: 'mute' }, [[10, '10 分钟'], [60, '1 小时'], [1440, '1 天'], [10080, '7 天'], ['', '自己填']].map(([v, t]) => h('option', { value: v }, t)));
      const own = h('input', { type: 'number', className: 'n', min: 1, max: 43200, step: 1, 'aria-label': '禁言多少分钟', placeholder: '分钟，最多 43200', hidden: true });
      pick.addEventListener('change', () => { own.hidden = pick.value !== ''; own.required = !own.hidden; if (!own.hidden) own.focus(); });
      step(`禁言 ${nameOf(m)}`, '禁言期间不能在这个群里发言，可以随时解除。', [h('label', { htmlFor: 'mute' }, '禁言多久'), h('div', { className: 'row' }, pick, own)], '禁言', true, (b) => {
        const minutes = Number(pick.value || own.value);
        act(b, { action: 'mute', minutes }, `已禁言 ${nameOf(m)} ${duration(minutes)}`);
      });
    }
    function rename(action, name, value, tip, max) {
      const input = h('input', { id: 'text', value: value ?? '', maxLength: max, autocomplete: 'off' });
      step(`${name}：${nameOf(m)}`, tip, [h('label', { htmlFor: 'text' }, name), input], '保存', false, (b) => act(b, { action, text: input.value.trim() }, `${name}已保存`));
    }
    function kick() {
      const reject = h('input', { type: 'checkbox' });
      step(`把 ${nameOf(m)} 移出群？`, '对方会立刻离开这个群，这里不能把人拉回来。', h('label', { className: 'tick' }, reject, h('span', {}, '以后也拒绝对方再申请入群')), '移出群', true, (b) => act(b, { action: 'kick', reject: reject.checked }, `已把 ${nameOf(m)} 移出群`));
    }
    function show() {
      d.querySelector('h2').textContent = nameOf(m);
      const facts = [['QQ 号', h('span', { className: 'n' }, m.qq, ' ', copy(m.qq, 'QQ 号'))], ['昵称', m.nickname ?? '查不到'], ['群名片', m.card || '没有设置'], ['群内身份', ROLES[m.role] || '普通成员'], ['头衔', m.title || '没有'], ['入群时间', m.joinedAt ? new Date(m.joinedAt).toLocaleDateString('zh-CN') : '查不到']];
      area.replaceChildren(h('dl', {}, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
        can(m) ? h('div', { className: 'choices' },
          muted(m) ? h('button', { className: 'btn', onclick: (e) => act(e.target, { action: 'unmute' }, `已解除 ${nameOf(m)} 的禁言`) }, '解除禁言') : h('button', { className: 'btn', onclick: mute }, '禁言'),
          h('button', { className: 'btn', onclick: () => rename('card', '群名片', m.card, '留空就恢复显示昵称。', 60) }, '改群名片'),
          self === 'owner' && h('button', { className: 'btn', onclick: () => rename('title', '头衔', m.title, '显示在群聊里名字旁边，留空就取消。', 18) }, '设头衔'),
          h('button', { className: 'btn warnish', onclick: kick }, '移出群')) : h('p', { className: 'hint' }, '真实账号的群内身份不比对方高，不能管理对方。'),
        h('div', { className: 'row end' }, h('button', { className: 'btn', onclick: () => d.close() }, '关闭')));
    }
    show();
  }
  const all = (on) => async (e) => {
    const sure = await ask({ title: on ? `让「${g.name}」全体禁言？` : `解除「${g.name}」的全体禁言？`, body: on ? '普通成员都不能发言，直到你解除。群主和管理员不受影响。' : '之前单独禁言的人不会一起解除。', yes: on ? '全体禁言' : '解除全体禁言', danger: on });
    if (sure && (await busy(e.target, () => api.muteAll(g.id, on)))) toast(on ? '已开启全体禁言' : '已解除全体禁言');
  };
  let typing;
  more.addEventListener('click', () => load(false));
  await load(true);
  return [limits,
    h('div', { className: 'tools' },
      h('select', { 'aria-label': '筛选', onchange: (e) => ((f.filter = e.target.value), load(true)) }, [['', '所有人'], ['admin', '群主和管理员'], ['muted', '禁言中']].map(([v, t]) => h('option', { value: v }, t))),
      h('input', { type: 'search', 'aria-label': '查找成员', placeholder: '昵称、群名片或 QQ 号', oninput: (e) => { f.q = e.target.value.trim(); clearTimeout(typing); typing = setTimeout(() => load(true), 300); } }),
      self !== 'member' && [h('button', { className: 'btn', onclick: all(true) }, '全体禁言'), h('button', { className: 'btn', onclick: all(false) }, '解除全体禁言')]),
    total,
    h('table', { className: 'grid' }, h('thead', {}, h('tr', {}, ['成员', '状态', '最近发言', ''].map((t) => h('th', { scope: 'col' }, t)))), body), none, more];
}

/* 插件操作：按钮由插件自己声明，点一下等于操作人在群里发了那条指令 */
async function plugins(g) {
  const box = h('div', { className: 'sections' });
  let told = false;
  const fill = (list) => box.replaceChildren(...(list.length ? list.map((p) => h('section', {},
    h('h2', {}, p.name), p.summary && h('p', { className: 'note' }, p.summary),
    p.groups.map((x) => h('div', { className: 'deck' }, h('div', { className: 'name' }, x.name), h('div', { className: 'keys' }, x.items.map((i) => h('button', {
      className: 'key', disabled: !i.allowed, title: i.allowed ? `相当于发送：${i.say}` : '你在这个群里的身份不够', 'aria-pressed': i.active === undefined || i.active === null ? null : String(i.active),
      onclick: async (e) => {
        if (!told && !(await ask({ title: `执行「${i.label}」？`, body: [`相当于你在「${g.name}」里发送：${i.say}`, '机器人的回复会出现在群里，群友看得到。离开这一页前不再重复提醒。'], yes: '执行' }))) return;
        told = true;
        const next = await busy(e.target, () => api.runPlugin(g.id, p.id, i.say));
        if (next) { fill(next); toast(`已执行「${i.label}」`); }
      } }, i.label))))))) : [empty('没有可以按群操作的插件', '插件声明了操作按钮后，会自动出现在这里。')]));
  fill(await api.groupPlugins(g.id));
  return [h('p', { className: 'note' }, '点一下，就相当于你本人在这个群里发了那条指令，权限也按你在群里的身份算。蓝色表示现在开着。违禁词有单独的页面，不在这里。'), box];
}

/* 发消息 */
async function send(g) {
  const text = h('textarea', { id: 'message', rows: 5, maxLength: 1000, required: true, placeholder: '要发到群里的话' });
  const left = h('span', { className: 'hint' });
  const count = () => left.replaceChildren(num(text.value.length), ' / 1000 字');
  text.addEventListener('input', count);
  count();
  const result = h('div', { role: 'status' });
  return h('form', { className: 'compose', onsubmit: async (e) => {
    e.preventDefault();
    const words = text.value.trim();
    if (!words) return;
    if (!(await ask({ title: `发到「${g.name}」？`, body: words.length > 120 ? words.slice(0, 120) + '……' : words, yes: '发送' }))) return;
    result.replaceChildren();
    e.submitter.disabled = true;
    try {
      await api.sendMessage(g.id, words);
      text.value = '';
      count();
      toast(`已发到「${g.name}」`);
    } catch (err) {
      if (err.status === 401) await attempt(() => Promise.reject(err));
      else result.replaceChildren(h('p', { className: 'notice' }, `没有发出去：${err.message}`));
    }
    e.submitter.disabled = false;
  } },
  h('p', { className: 'note' }, '由官方机器人发送，全群都能看到。如果群主关掉了「机器人主动发言」，消息会发不出去。短时间内重复发同样的话也会被拦下。'),
  h('label', { htmlFor: 'message' }, '消息内容'), text, h('div', { className: 'row between' }, left, h('button', { className: 'btn primary' }, '发送')), result);
}
