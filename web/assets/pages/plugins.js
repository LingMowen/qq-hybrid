import { api } from '../api.js';
import { Draft, field, saveBar } from '../form.js';
import { ask, busy, h, heading, toast } from '../ui.js';

const STATE = { running: '运行中', off: '已停用', failed: '没能启动' };

export async function plugins({ go, user, path, refresh, guard }) {
  const list = await api.plugins();
  if (path[1]) return detail(list.find((p) => p.id === path[1]), { go, user, guard });
  const boss = user.role === 'botAdmin';
  return h('div', { className: 'page' },
    heading('插件', h('p', {}, '每条消息从上往下依次经过。前面的插件处理掉一条消息后，后面的就看不到了。')),
    h('ol', { className: 'route' }, list.map((p) => h('li', { className: p.state },
      h('span', { className: 'station', 'aria-hidden': 'true' }),
      h('div', { className: 'what' },
        h('div', { className: 'name' }, p.name, h('span', { className: 'ver n' }, p.version), p.state !== 'running' && h('span', { className: 'tag ' + p.state }, STATE[p.state])),
        h('div', { className: 'hint' }, p.state === 'failed' ? `${p.error}。修好后重启机器人，或重新启用。` : p.description)),
      p.configurable && p.state !== 'failed' && h('button', { className: 'link', 'aria-label': `设置 ${p.name}`, onclick: () => go(p.id === 'word-filter' ? 'filter/rules' : 'plugins/' + p.id) }, '设置'),
      h('button', { type: 'button', role: 'switch', className: 'switch', 'aria-label': `启用 ${p.name}`, 'aria-checked': String(p.state === 'running'), disabled: !boss, onclick: async (e) => {
        const on = p.state !== 'running';
        if (!on && !(await ask({ title: `停用「${p.name}」？`, body: p.id === 'word-filter' ? '所有群都会停止检查违禁内容，直到重新启用。' : '所有群都会立刻停用它。设置会保留，随时可以再启用。', yes: '停用', danger: true }))) return;
        if (!(await busy(e.target, () => api.setPlugin(p.id, on)))) return;
        toast(`已${on ? '启用' : '停用'}「${p.name}」`);
        refresh();
      } })))),
    !boss && h('p', { className: 'hint foot' }, '启用、停用和修改设置需要机器人管理员。'));
}

async function detail(p, { go, user, guard }) {
  const back = h('button', { className: 'link back', onclick: () => go('plugins') }, '返回插件列表');
  if (!p) return h('div', { className: 'page' }, back, heading('没有这个插件', h('p', {}, '它可能已经被删除。')));
  const page = h('div', { className: 'page' }, back, heading(p.name, h('p', {}, p.description), h('p', { className: 'hint' }, `版本 ${p.version}，${STATE[p.state]}`)));
  if (p.id === 'word-filter') {
    page.append(h('p', {}, '违禁词有自己的页面，可以按群设置。'), h('button', { className: 'btn primary', onclick: () => go('filter/rules') }, '打开违禁词'));
    return page;
  }
  if (!p.configurable) {
    page.append(h('p', { className: 'note' }, '这个插件没有可以在网页上改的设置。'));
    return page;
  }
  const readOnly = user.role !== 'botAdmin';
  const d = new Draft(await api.pluginSettings(p.id));
  guard(d);
  page.append(readOnly ? h('p', { className: 'notice' }, '你可以查看设置，修改需要机器人管理员。') : '',
    h('section', {}, d.data.schema.filter((x) => !x.hidden).map((x) => field(d, x.key, [x.label, x.description], { readOnly }))),
    readOnly ? '' : saveBar(d, { save: (patch) => api.savePlugin(p.id, patch), done: '已保存并生效' }));
  return page;
}
