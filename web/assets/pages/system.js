import { api } from '../api.js';
import { Draft, field, saveBar } from '../form.js';
import { ask, attempt, busy, clock, copy, day, empty, h, heading, toast } from '../ui.js';

const TEXT = {
  groupPerMinute: ['每个群每分钟最多主动发', '管理员触发的不算，填 0 表示不限', '条'],
  dedupeSeconds: ['同样的话多久内不重复发', '防止重载或连点时刷屏，填 0 表示关闭', '秒'],
  fallback: ['官方机器人发不出去时，换真实账号发', '群里看到的会是真实账号在说话，还需要打开下一项'],
  allowSend: ['允许真实账号发言', '关着时它只收消息和做管理动作，不会替你说话'],
};

export async function settings({ user, guard }) {
  const readOnly = user.role !== 'botAdmin';
  const [data, admins] = await Promise.all([api.settings(), api.admins()]);
  const d = new Draft(data);
  guard(d);
  const list = h('ul', { className: 'admins' });
  const fill = (rows) => list.replaceChildren(...rows.map((a) => h('li', {},
    h('div', {}, h('strong', {}, a.nickname ?? '昵称未知'), h('div', { className: 'qq n' }, a.qq, ' ', copy(a.qq, 'QQ 号'))),
    !readOnly && h('button', { className: 'link', 'aria-label': `移除 ${a.nickname ?? a.qq}`, onclick: async (e) => {
      if (!(await ask({ title: `移除机器人管理员 ${a.nickname ?? a.qq}？`, body: '移除后，这个人在所有群里都不能再用机器人管理员的指令。', yes: '移除', danger: true }))) return;
      const next = await busy(e.target, () => api.removeAdmin(a.qq));
      if (next) { fill(next); toast('已移除，重启机器人后生效'); }
    } }, '移除'))));
  fill(admins);
  const qq = h('input', { id: 'new-admin', className: 'n', inputMode: 'numeric', autocomplete: 'off', placeholder: 'QQ 号' });
  return h('div', { className: 'page' }, heading('机器人设置'),
    readOnly && h('p', { className: 'notice' }, '你可以查看设置，修改需要机器人管理员。'),
    h('section', {}, h('h2', {}, '发言'), h('p', { className: 'note' }, '这几项保存后，要重启机器人才生效。'),
      d.data.schema.map((x) => field(d, x.key, TEXT[x.key] ?? [x.label, x.description], { readOnly })),
      readOnly ? null : saveBar(d, { save: api.saveSettings, done: '已保存，重启机器人后生效', confirm: async () => {
        if (!d.changes.allowSend && !d.changes.fallback) return true;
        return ask({ title: '让真实账号开口说话？', body: '群友看到的会是这个 QQ 号本人在发言，发得多还可能被腾讯限制。', yes: '保存修改', danger: true });
      } })),
    h('section', {}, h('h2', {}, '机器人管理员'), h('p', { className: 'note' }, '能在所有群里使用全部管理指令。这里管的是群里的指令权限，不是控制台的登录账号。改动要重启机器人才生效。'), list,
      !readOnly && h('form', { className: 'inline', onsubmit: async (e) => {
        e.preventDefault();
        const v = qq.value.trim();
        if (!/^\d{5,12}$/.test(v)) return toast('QQ 号是 5 到 12 位数字', true);
        const next = await busy(e.submitter, () => api.addAdmin(v));
        if (next) { fill(next); qq.value = ''; toast('已添加，重启机器人后生效'); }
      } }, h('label', { htmlFor: 'new-admin' }, '添加一位'), h('div', { className: 'row' }, qq, h('button', { className: 'btn' }, '添加')))));
}

export async function audit() {
  const list = h('div', { className: 'journal' });
  const more = h('button', { className: 'btn' }, '再看一些');
  let cursor, last;
  async function load() {
    const r = await busy(more, () => api.audit(cursor));
    if (!r) return;
    for (const x of r.rows) {
      if (day(x.at) !== last) list.append(h('h2', {}, (last = day(x.at))));
      list.append(h('div', { className: x.ok ? 'entry' : 'entry bad' }, h('time', { className: 'n' }, clock(x.at)),
        h('div', {}, h('strong', {}, x.action), h('span', {}, ` ${x.target}`), !x.ok && h('span', { className: 'tag failed' }, '没成功'), x.detail && h('p', { className: 'hint' }, x.detail)), h('span', { className: 'hint' }, x.who)));
    }
    cursor = r.next;
    more.hidden = !cursor;
    if (!list.children.length) list.append(empty('还没有操作记录', '有人在控制台改动设置后，会记在这里。'));
  }
  await load();
  return h('div', { className: 'page' }, heading('操作记录', h('p', {}, '谁在控制台里改了什么。在群里用指令做的修改不在这里。')), list, more);
}
