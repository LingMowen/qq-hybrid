import { api } from '../api.js';
import { group } from './group.js';
import { attempt, ask, busy, copy, dialog, empty, h, heading, num, toast } from '../ui.js';

const HEARS = { L1: '能看到全部消息', L2: '只能看到 @ 它的消息', L3: '收不到消息' };

export async function groups(ctx) {
  const { go, user, path, refresh } = ctx;
  const list = await api.groups();
  if (path[1]) return group(ctx, list);
  const boss = user.role === 'botAdmin';
  const mark = (on, cls, yes, no) => h('span', { className: `lamp ${on ? cls : 'none'}` }, on ? yes : no);
  return h('div', { className: 'page' },
    heading('群', h('p', {}, '先把真实账号和官方机器人都拉进群，再绑定。绑定后机器人才会在这个群里工作，没绑定的群不受影响。')),
    list.length ? h('table', { className: 'grid' },
      h('thead', {}, h('tr', {}, ['群', '真实账号', '官方机器人', '人数', ''].map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', {}, list.map((g) => h('tr', {},
        h('th', { scope: 'row' }, h('div', { className: 'person' }, g.name), h('div', { className: 'qq n' }, g.id, ' ', copy(g.id, '群号'))),
        h('td', { 'data-label': '真实账号' }, mark(g.real, 'blue', '在群里', '不在')),
        h('td', { 'data-label': '官方机器人' }, g.bot === null ? h('span', { className: 'hint' }, '绑定后才知道') : mark(g.bot, 'teal', '在群里', '不在'),
          g.bot === false ? h('div', { className: 'hint' }, '这个群的功能已暂停') : g.bound && g.level && h('div', { className: 'hint' }, HEARS[g.level])),
        h('td', { 'data-label': '人数' }, g.members ? num(g.members) : '不清楚'),
        h('td', {}, g.bound ? h('button', { className: 'btn small', 'aria-label': `管理 ${g.name}`, onclick: () => go(`groups/${g.id}`) }, '管理')
          : boss ? h('button', { className: 'btn small primary', onclick: () => bind(g, refresh) }, '绑定') : h('span', { className: 'hint' }, '等机器人管理员绑定'))))))
      : empty('还没有群', '把真实账号和官方机器人都拉进同一个群，这里就会出现。'));
}

function bind(g, refresh) {
  const body = h('div', { className: 'bind' });
  const d = dialog(`绑定「${g.name}」`, body);
  let timer;
  d.addEventListener('close', () => clearInterval(timer));
  const close = h('button', { className: 'btn', onclick: () => d.close() }, '取消');
  async function begin() {
    body.replaceChildren(h('p', {}, '正在准备口令。'));
    const c = await attempt(() => api.startBind(g.id));
    if (!c || !d.open) return d.close();
    const left = h('span', { className: 'n' });
    body.replaceChildren(h('p', {}, '把下面这句话原样发到这个群里，两个账号都看到后就能确认。'),
      h('div', { className: 'token' }, h('strong', { className: 'n' }, c.nonce), copy(c.nonce, '口令')),
      h('p', { className: 'hint', role: 'status' }, '正在等群里出现这句话，还剩 ', left, ' 秒'), h('div', { className: 'row end' }, close));
    let asking = false;
    const tick = async () => {
      const s = Math.max(0, Math.ceil((c.expiresAt - Date.now()) / 1000));
      left.textContent = s;
      if (!s) {
        clearInterval(timer);
        body.replaceChildren(h('p', {}, '口令过期了，还没在群里看到它。请确认官方机器人在群里，并且能看到群消息。'), h('div', { className: 'row end' }, close, h('button', { className: 'btn primary', onclick: begin }, '重新获取口令')));
        return;
      }
      if (asking || s % 2) return;
      asking = true;
      const r = await api.bindState(g.id).catch(() => null);
      asking = false;
      if (r?.candidate && d.open) { clearInterval(timer); confirm(r.candidate); }
    };
    clearInterval(timer);
    timer = setInterval(tick, 1000);
    tick();
  }
  function confirm(c) {
    body.replaceChildren(h('p', {}, '看到口令了。别人也可能转发这句话，所以请你核对：刚才确实是你在这个群里发的吗？'),
      h('dl', {}, h('dt', {}, '群'), h('dd', {}, g.name), h('dt', {}, '群号'), h('dd', { className: 'n' }, g.id), h('dt', {}, '官方标识'), h('dd', { className: 'n small' }, c.openid)),
      h('div', { className: 'row end' }, close, h('button', { className: 'btn primary', onclick: async (e) => {
        if (!(await busy(e.target, () => api.confirmBind(g.id, c.openid)))) return;
        d.close();
        toast(`「${g.name}」已绑定`);
        refresh();
      } }, '是我发的，绑定')));
  }
  begin();
}

export async function requests({ refresh }) {
  let list, broken;
  try { list = await api.requests(); } catch (e) { if (e.status === 401) throw e; broken = e.message; }
  const page = h('div', { className: 'page' }, heading('入群申请', h('p', {}, '同意或拒绝都由真实账号执行，处理后不能撤销。')));
  if (broken) {
    page.append(h('div', { className: 'notice' }, h('p', {}, `没查到申请列表：${broken}。这不代表没有人申请。`), h('button', { className: 'btn small', onclick: refresh }, '重新查询')));
    return page;
  }
  if (!list.length) {
    page.append(empty('没有等待处理的申请', '有人申请入群，或有人被邀请入群时，会出现在这里。'));
    return page;
  }
  page.append(h('ul', { className: 'asks' }, list.map((r) => {
    const act = async (button, approve) => {
      const who = r.nickname ?? r.qq;
      const sure = approve ? { text: '' } : await ask({ title: `拒绝 ${who} 入群？`, yes: '拒绝', danger: true, input: { label: '告诉对方原因（可不填）', placeholder: '例如 请写明来意后重新申请' } });
      if (!sure) return;
      if (!(await busy(button, () => api.review(r.id, approve, sure.text)))) return;
      toast(approve ? `已同意 ${who} 入群` : `已拒绝 ${who}`);
      refresh();
    };
    return h('li', {},
      h('div', { className: 'who' }, h('strong', {}, r.nickname ?? '昵称未知'), h('div', { className: 'qq n' }, r.qq, ' ', copy(r.qq, 'QQ 号'))),
      h('div', { className: 'say-line' }, h('p', { className: 'hint' }, r.kind === 'invite' ? `被人邀请进「${r.groupName}」` : `申请进「${r.groupName}」`), h('p', {}, r.comment || h('span', { className: 'hint' }, '没有写附言'))),
      h('div', { className: 'row' }, h('button', { className: 'btn', onclick: (e) => act(e.target, false) }, '拒绝'), h('button', { className: 'btn primary', onclick: (e) => act(e.target, true) }, '同意')));
  })));
  return page;
}
