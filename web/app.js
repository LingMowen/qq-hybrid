import { api, isDemo } from './assets/api.js';
import { filter } from './assets/pages/filter.js';
import { groups, requests } from './assets/pages/groups.js';
import { home } from './assets/pages/home.js';
import { plugins } from './assets/pages/plugins.js';
import { records, settings } from './assets/pages/system.js';
import { ask, attempt, h, svg, whenExpired } from './assets/ui.js';

const PAGES = {
  home: ['总览', home],
  groups: ['群', groups],
  requests: ['入群申请', requests],
  filter: ['违禁词', filter],
  plugins: ['插件', plugins],
  records: ['记录', records],
  settings: ['设置', settings],
};
const root = document.getElementById('root');
let user = null, draft = null, turn = 0, main, nav;

const path = () => { const p = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent); return PAGES[p[0]] ? p : ['home']; };
const leaveOk = async () => !draft?.count || Boolean(await ask({ title: '放弃没保存的修改？', body: `有 ${draft.count} 项修改还没保存，离开后会丢掉。`, yes: '放弃修改', danger: true }));
let current = '';
async function go(to, onStay) {
  if (!(await leaveOk())) return onStay?.();
  draft = null;
  const next = '#/' + to;
  if (location.hash === next) return show();
  location.hash = next;
}
async function show(keep) {
  const mine = ++turn;
  const p = path();
  current = location.hash;
  draft = null;
  for (const b of nav.querySelectorAll('[data-to]')) b.setAttribute('aria-current', b.dataset.to === p[0] ? 'page' : 'false');
  document.title = `${PAGES[p[0]][0]}，机器人控制台`;
  const ctx = { go, user, path: p, refresh: () => show(true), guard: (d) => mine === turn && (draft = d) };
  main.setAttribute('aria-busy', 'true');
  let page;
  try {
    page = await PAGES[p[0]][1](ctx);
  } catch (e) {
    if (mine !== turn) return;
    if (e.status === 401) return expired();
    if (!e.status && e.status !== 0) console.error(e);
    page = h('div', { className: 'page' }, h('h1', {}, '这一页没能打开'), h('p', { className: 'sub' }, e.message), h('button', { className: 'btn primary', onclick: () => show() }, '重新加载'));
  }
  if (mine !== turn) return;
  main.setAttribute('aria-busy', 'false');
  main.replaceChildren(isDemo ? h('p', { className: 'demo' }, '演示模式：数据是虚构的，刷新页面就会还原。') : '', page);
  if (!keep) window.scrollTo(0, 0);
  count();
}
async function count() {
  const list = await api.requests().catch(() => null);
  const badge = nav?.querySelector('[data-to=requests] .badge');
  if (badge) { badge.textContent = list?.length || ''; badge.hidden = !list?.length; }
}
addEventListener('hashchange', async () => {
  if (!user || location.hash === current) return;
  const wanted = location.hash;
  if (draft?.count) {
    history.replaceState(null, '', current); // 先留在原处，确认后再走
    if (!(await leaveOk())) return;
    draft = null;
    history.replaceState(null, '', wanted);
  }
  show();
});
addEventListener('beforeunload', (e) => { if (draft?.count) e.preventDefault(); });

const logo = () => svg('svg', { class: 'logo', viewBox: '0 0 36 36', width: 36, height: 36, 'aria-hidden': 'true' },
  svg('path', { d: 'M3 9h9c5 0 5 7 10 7h11', class: 'a' }), svg('path', { d: 'M3 27h9c5 0 5-7 10-7h11', class: 'b' }), svg('rect', { x: 20, y: 10, width: 8, height: 16, rx: 4 }));

async function shell() {
  main = h('main', { id: 'main' });
  nav = h('nav', { 'aria-label': '页面' }, Object.entries(PAGES).map(([k, [name]]) => h('button', { 'data-to': k, onclick: () => go(k) }, h('span', { className: 'dot', 'aria-hidden': 'true' }), name, k === 'requests' && h('span', { className: 'badge n', hidden: true }))));
  root.replaceChildren(h('div', { className: 'app' },
    h('header', {}, h('div', { className: 'brand' }, logo(), h('strong', {}, '机器人控制台')), nav,
      h('div', { className: 'me' }, h('span', {}, user.name), h('button', { className: 'link', onclick: async () => {
        if (!(await leaveOk())) return;
        draft = null;
        await attempt(api.logout);
        user = null;
        login();
      } }, '退出'))), main));
  await show();
}
function expired() {
  user = null;
  draft = null;
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  login('登录已过期，请重新登录');
}
whenExpired(expired);

function login(message = '') {
  turn++;
  const note = h('p', { className: 'error', role: 'alert' }, message);
  async function enter(button, ...secret) {
    button.disabled = true;
    note.textContent = '';
    try {
      user = await api.login(...secret);
    } catch (e) {
      note.textContent = e.status === 429 ? `尝试次数过多，请 ${Math.max(1, Math.ceil((e.retryAfter || 60) / 60))} 分钟后再试` : e.message;
      button.disabled = false;
      return;
    }
    await shell();
  }
  const account = h('input', { id: 'account', autocomplete: 'username', required: true });
  const pass = h('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true });
  const submit = h('button', { className: 'btn primary' }, '登录');
  root.replaceChildren(h('main', { className: 'login' },
    h('div', { className: 'login-art', 'aria-hidden': 'true' }, svg('svg', { viewBox: '0 0 600 900', preserveAspectRatio: 'xMidYMid slice' },
      svg('path', { class: 'a', d: 'M-20 150H150C330 150 292 430 292 520V920', pathLength: 1 }), svg('path', { class: 'b', d: 'M620 270H470C330 270 316 430 316 520V920', pathLength: 1 }),
      svg('rect', { x: 272, y: 560, width: 64, height: 28, rx: 14 }), svg('rect', { x: 272, y: 660, width: 64, height: 28, rx: 14 }), svg('rect', { x: 272, y: 760, width: 64, height: 28, rx: 14 }))),
    h('div', { className: 'login-box' }, h('h1', {}, '机器人控制台'),
      isDemo ? [h('p', {}, '现在是演示模式，数据都是虚构的，改动只留在这个页面里。选一种身份进去看看。'),
        h('button', { className: 'btn primary', onclick: (e) => enter(e.target, 'botAdmin') }, '以机器人管理员进入'), h('button', { className: 'btn', onclick: (e) => enter(e.target, 'admin') }, '以群管理员进入')]
        : h('form', { onsubmit: (e) => (e.preventDefault(), enter(submit, account.value.trim(), pass.value)) }, h('label', { htmlFor: 'account' }, '账号'), account, h('label', { htmlFor: 'pw' }, '密码'), pass, submit),
      note)));
}

try {
  user = await api.session();
} catch (e) {
  login(e.status === 401 ? '' : e.message);
}
if (user) await shell();
