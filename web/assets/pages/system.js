import { api } from '../api.js';
import { Draft, field, saveBar } from '../form.js';
import { ago, ask, attempt, busy, clock, copy, day, dialog, empty, h, heading, toast } from '../ui.js';

const TEXT = {
  groupPerMinute: ['每个群每分钟最多主动发', '管理员触发的不算，填 0 表示不限', '条'],
  dedupeSeconds: ['同样的话多久内不重复发', '防止重载或连点时刷屏，填 0 表示关闭', '秒'],
  fallback: ['官方机器人发不出去时，换真实账号发', '群里看到的会是真实账号在说话，还需要打开下一项'],
  allowSend: ['允许真实账号发言', '关着时它只收消息和做管理动作，不会替你说话'],
};

export async function settings({ user, guard, refresh }) {
  const readOnly = user.role !== 'botAdmin';
  const [data, admins, runtime] = await Promise.all([api.settings(), api.admins(), api.runtime()]);
  const again = async (e) => { e.target.disabled = true; await restart(); refresh(); };
  const d = new Draft(data);
  guard(d);
  const list = h('ul', { className: 'admins' });
  const fill = (rows) => list.replaceChildren(...rows.map((a) => h('li', {},
    h('div', {}, h('strong', {}, a.nickname ?? '昵称未知'), h('div', { className: 'qq n' }, a.qq, ' ', copy(a.qq, 'QQ 号'))),
    !readOnly && h('button', { className: 'link', 'aria-label': `移除 ${a.nickname ?? a.qq}`, onclick: async (e) => {
      if (!(await ask({ title: `移除机器人管理员 ${a.nickname ?? a.qq}？`, body: '移除后，这个人在所有群里都不能再用机器人管理员的指令。', yes: '移除', danger: true }))) return;
      const next = await busy(e.target, () => api.removeAdmin(a.qq));
      if (next) { toast('已移除，重启机器人后生效'); refresh(); }
    } }, '移除'))));
  fill(admins);
  const qq = h('input', { id: 'new-admin', className: 'n', inputMode: 'numeric', autocomplete: 'off', placeholder: 'QQ 号' });
  return h('div', { className: 'page' }, heading('机器人设置'),
    readOnly && h('p', { className: 'notice' }, '你可以查看设置，修改需要机器人管理员。'),
    runtime.pendingRestart && h('div', { className: 'notice' }, h('p', {}, '有修改要重启机器人才会生效。'), !readOnly && runtime.canRestart && h('button', { className: 'btn small', onclick: again }, '现在重启')),
    h('section', {}, h('h2', {}, '发言'), h('p', { className: 'note' }, '这几项保存后，要重启机器人才生效。'),
      d.data.schema.map((x) => field(d, x.key, TEXT[x.key] ?? [x.label, x.description], { readOnly })),
      readOnly ? null : saveBar(d, { save: api.saveSettings, done: '已保存，重启机器人后生效', after: refresh, confirm: async () => {
        if (!d.changes.allowSend && !d.changes.fallback) return true;
        return ask({ title: '让真实账号开口说话？', body: '群友看到的会是这个 QQ 号本人在发言，发得多还可能被腾讯限制。', yes: '保存修改', danger: true });
      } })),
    h('section', {}, h('h2', {}, '机器人管理员'), h('p', { className: 'note' }, '能在所有群里使用全部管理指令。这里管的是群里的指令权限，不是控制台的登录账号。改动要重启机器人才生效。'), list,
      !readOnly && h('form', { className: 'inline', onsubmit: async (e) => {
        e.preventDefault();
        const v = qq.value.trim();
        if (!/^\d{5,12}$/.test(v)) return toast('QQ 号是 5 到 12 位数字', true);
        const next = await busy(e.submitter, () => api.addAdmin(v));
        if (next) { toast('已添加，重启机器人后生效'); refresh(); }
      } }, h('label', { htmlFor: 'new-admin' }, '添加一位'), h('div', { className: 'row' }, qq, h('button', { className: 'btn' }, '添加')))),
    h('section', {}, h('h2', {}, '运行'), h('div', { className: 'field' },
      h('div', { className: 'what' }, h('div', { className: 'name' }, runtime.online ? `已经运行 ${Date.now() - runtime.startedAt < 60000 ? '不到 1 分钟' : ago(runtime.startedAt).replace('前', '')}` : '机器人没有在运行'),
        h('div', { className: 'hint' }, runtime.canRestart ? '重启会让所有修改生效，大约中断半分钟。' : '服务器上还没有配置守护程序，不能在网页上重启。')),
      !readOnly && runtime.canRestart && h('button', { className: 'btn', onclick: again }, '重启机器人'))));
}

/* 记录：谁改了什么，以及机器人自己的运行日志 */
export async function records({ go, user, path }) {
  const boss = user.role === 'botAdmin';
  const tab = path[1] === 'logs' && boss ? 'logs' : 'audit';
  return h('div', { className: 'page' }, h('div', { className: 'filter-head' }, h('h1', {}, '记录'),
    boss && h('nav', { className: 'tabs', 'aria-label': '记录' }, [['audit', '操作记录'], ['logs', '运行日志']].map(([k, name]) => h('button', { 'aria-current': k === tab ? 'page' : null, onclick: () => go('records/' + k) }, name)))),
  await (tab === 'logs' ? logs() : audit()));
}
async function audit() {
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
  return [h('p', { className: 'note' }, '谁在控制台里改了什么。在群里用指令做的修改不在这里。'), list, more];
}

const LEVEL = { error: '错误', warn: '警告', info: '信息', debug: '调试' };
const SCOPE = { core: '核心', ob: '真实账号', off: '官方机器人', map: '群绑定', send: '发送', route: '路由', acct: '账号操作', render: '图片渲染', plugin: '插件', hot: '热重载' };
async function logs() {
  const f = { level: '', q: '' };
  const list = h('div', { className: 'logs' });
  const more = h('button', { className: 'btn foot' }, '再看早一些');
  let cursor, run = 0, paged = false, timer;
  const row = (x) => h('div', { className: 'line ' + x.level }, h('time', { className: 'n' }, x.time), h('span', { className: 'tag' }, LEVEL[x.level] ?? x.level), h('span', { className: 'hint' }, SCOPE[x.scope] ?? x.scope), h('p', {}, x.text));
  async function load(reset, quiet) {
    const mine = ++run;
    const get = () => api.logs({ ...f, before: reset ? undefined : cursor });
    const r = quiet ? await get().catch(() => null) : await busy(more, get);
    if (!r || mine !== run) return;
    if (reset) { list.replaceChildren(); paged = false; } else paged = true;
    if (!r.available) list.replaceChildren(empty('没有日志文件', '机器人现在没有把日志写进文件。在 config.json 里设置 log.file 后重启，就能在这里查看。'));
    else if (reset && !r.rows.length) list.append(empty(f.level || f.q ? '没有符合条件的日志' : '还没有日志'));
    else list.append(...r.rows.map(row));
    cursor = r.next;
    more.hidden = !cursor;
  }
  const follow = h('input', { type: 'checkbox', checked: true });
  // 看旧日志时不自动刷新，免得正在读的内容被顶掉。离开这一页后自动停。
  timer = setInterval(() => {
    if (!list.isConnected) return clearInterval(timer);
    if (follow.checked && !paged && !document.hidden) load(true, true);
  }, 5000);
  let typing;
  more.addEventListener('click', () => load(false));
  await load(true);
  return [h('p', { className: 'note' }, '新的在前。日志只记了时分秒，没有日期。密钥和聊天内容已经隐去。'),
    h('div', { className: 'tools' },
      h('select', { 'aria-label': '级别', onchange: (e) => ((f.level = e.target.value), load(true)) }, [['', '全部'], ['warn', '警告和错误'], ['error', '只看错误']].map(([v, t]) => h('option', { value: v }, t))),
      h('input', { type: 'search', 'aria-label': '查找日志', placeholder: '查找日志', oninput: (e) => { f.q = e.target.value.trim(); clearTimeout(typing); typing = setTimeout(() => load(true), 300); } }),
      h('label', { className: 'tick' }, follow, h('span', {}, '自动刷新'))), list, more];
}

/* 重启：发出请求后一直等到机器人换了启动时间，才算成功 */
async function restart() {
  if (!(await ask({ title: '重启机器人？', body: ['大约需要半分钟。期间收不到群消息，也不会处理违禁内容和入群申请。', '控制台不会退出。'], yes: '重启机器人', danger: true }))) return false;
  const before = await attempt(api.runtime);
  if (!before || !(await attempt(api.restart))) return false;
  const text = h('p', { role: 'status' }, '正在重启，请不要重复操作。');
  const close = h('button', { className: 'btn', disabled: true, onclick: () => d.close() }, '关闭');
  const d = dialog('正在重启机器人', h('div', {}, text, h('div', { className: 'row end' }, close)));
  d.addEventListener('cancel', (e) => close.disabled && e.preventDefault());
  const until = Date.now() + 90000;
  let ok = false;
  while (!ok && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    const now = await api.runtime().catch(() => null);
    ok = Boolean(now?.online && now.startedAt > before.startedAt);
  }
  d.querySelector('h2').textContent = ok ? '机器人已重启' : '还没等到机器人恢复';
  text.textContent = ok ? '两个账号可能还要几秒才会连上，可以到总览看线路。' : '已经等了 90 秒。请到服务器上看看机器人进程和日志，它可能启动失败了。';
  close.disabled = false;
  await new Promise((r) => d.addEventListener('close', r));
  return ok;
}
