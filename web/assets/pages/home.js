import { api } from '../api.js';
import { TIERS } from '../fields.js';
import { lineMap } from '../linemap.js';
import { ago, h, nameOf, num } from '../ui.js';

export async function home({ go, user }) {
  const [o, groups, requests, plugins, recent] = await Promise.all([api.overview(), api.groups(), api.requests().catch(() => null), api.plugins(), api.violations({})]);
  const { onebot, official } = o.channels;
  const down = [onebot, official].map((c) => c.state !== 'connected');
  const title = down[0] && down[1] ? '两个账号都断开了，机器人没有在工作'
    : down[0] ? '真实账号断开了，收不全群消息，也不能撤回和禁言'
      : down[1] ? '官方机器人断开了，暂时不能回复群消息' : '机器人运行正常';
  const running = plugins.filter((p) => p.state === 'running');
  const off = plugins.filter((p) => p.state === 'off');
  const left = groups.filter((g) => g.bound && g.bot === false);
  const failed = plugins.filter((p) => p.state === 'failed');
  const todo = [
    requests === null && ['入群申请没查到，可能是真实账号离线', 'requests', '去看看'],
    requests?.length && [`${requests.length} 条入群申请等你处理`, 'requests', '去处理'],
    ...left.map((g) => [`官方机器人不在「${g.name}」里，这个群的功能已暂停`, 'groups', '去看看']),
    ...failed.map((p) => [`插件「${p.name}」没能启动：${p.error}`, 'plugins', '去看看']),
  ].filter(Boolean);
  const t = o.today;
  return h('div', { className: 'page home' },
    h('h1', { className: down.some(Boolean) ? 'alarm' : '' }, title),
    h('p', { className: 'sub' }, down.some(Boolean) ? '灰色虚线是断开的那条线。恢复后会自动变回来。' : `一条消息会依次经过下面 ${running.length} 个插件，数字是最近一小时的。`),
    lineMap({ channels: o.channels, plugins: running, openPlugin: (p) => go('plugins/' + p.id) }),
    off.length > 0 && h('p', { className: 'bypass' }, `没有停靠的插件：${off.map((p) => p.name).join('、')}（已停用）`),
    h('div', { className: 'duo' },
      h('section', {}, h('h2', {}, '等你处理'),
        todo.length ? h('ul', { className: 'todo' }, todo.map(([text, to, act]) => h('li', {}, h('span', {}, text), h('button', { className: 'btn small', onclick: () => go(to) }, act))))
          : h('p', { className: 'calm' }, '没有要处理的事。')),
      h('section', {}, h('h2', {}, '今天拦下 ', num(t.total), ' 条'),
        t.total > 0 && h('div', { className: 'mix', role: 'img', 'aria-label': Object.entries(TIERS).map(([k, name]) => `${name} ${t[k]} 条`).join('，') },
          Object.keys(TIERS).filter((k) => t[k]).map((k) => h('span', { className: k, style: `flex:${t[k]}` }, TIERS[k], ' ', num(t[k])))),
        h('ul', { className: 'brief' }, recent.rows.slice(0, 4).map((v) => h('li', {}, h('span', { className: 'text' }, v.text), h('span', { className: 'hint' }, `${nameOf(v)}，${ago(v.at)}`)))),
        h('button', { className: 'link', onclick: () => go('filter/violations') }, '查看全部违规记录'))),
    h('section', {}, h('h2', {}, '连接情况'),
      h('ul', { className: 'events' }, o.events.map((e) => h('li', { className: `${e.channel} ${e.ok ? '' : 'bad'}` }, h('span', {}, e.text), h('time', { className: 'hint' }, ago(e.at)))))));
}
