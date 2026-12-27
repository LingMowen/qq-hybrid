import { api, isDemo } from '../api.js';
import { ACTIONS, BANKS, BUCKETS, GLOBAL_BUCKETS, GROUPS, LEVELS, MATRIX_KEYS, TIERS, joinActions, toActions } from '../fields.js';
import { Draft, field, numberBox, origin, saveBar, toggle } from '../form.js';
import { duration, fresh, judge } from '../penalty.js';
import { ROLES, ago, ask, attempt, busy, clock, copy, day, dialog, empty, h, nameOf, num, toast } from '../ui.js';

const TABS = { rules: '规则', words: '屏蔽词', violations: '违规记录', members: '信用分' };
const LAST = 'console.scope';
let chat = { scope: null, who: fresh(), log: [], text: '' };

export async function filter(ctx) {
  const { go, path, guard } = ctx;
  const tab = TABS[path[1]] ? path[1] : 'rules';
  const scopes = await api.scopes();
  const wanted = path[2] ?? sessionStorage.getItem(LAST);
  let scope = scopes.find((s) => s.id === wanted) ?? scopes.find((s) => s.id !== 'global') ?? scopes[0];
  if (!scope) return h('div', { className: 'page' }, h('div', { className: 'title' }, h('h1', {}, '违禁词')), empty('还没有可以管理的群', '先在「群」页面完成绑定。'));
  if (tab === 'members' && scope.id === 'global') scope = scopes.find((s) => s.id !== 'global') ?? scope;
  sessionStorage.setItem(LAST, scope.id);

  const pick = h('select', { id: 'scope', onchange: (e) => go(`filter/${tab}/${e.target.value}`, () => (e.target.value = scope.id)) },
    scopes.filter((s) => tab !== 'members' || s.id !== 'global').map((s) => h('option', { value: s.id, selected: s.id === scope.id }, s.name)));
  const head = h('div', { className: 'filter-head' },
    h('h1', {}, '违禁词'),
    tab !== 'violations' && h('div', { className: 'pick' }, h('label', { htmlFor: 'scope' }, '正在管理'), pick),
    h('nav', { className: 'tabs', 'aria-label': '违禁词' }, Object.entries(TABS).map(([k, name]) => h('button', { 'aria-current': k === tab ? 'page' : null, onclick: () => go(`filter/${k}/${scope.id}`) }, name))));

  if (tab === 'violations') return h('div', { className: 'page wide' }, head, await violations(ctx, scopes));
  if (tab === 'members') return h('div', { className: 'page wide' }, head, await members(scope));
  const d = new Draft(await api.rules(scope.id));
  for (const k of MATRIX_KEYS) if (d.item(k)?.type === 'select') d.item(k).actions = true;
  guard(d);
  const main = tab === 'rules' ? rules(d, scope) : await words(scope);
  return h('div', { className: 'page wide with-dock' }, head, h('div', { className: 'split' }, h('div', {}, main), dock(d, scope)));
}

/* 规则 */
const enabledNow = (d, global) => Boolean(d.value('enabled')) && (global || Boolean(d.base('enabled')));
function rules(d, scope) {
  const global = scope.id === 'global';
  const opt = { readOnly: scope.readOnly, inherits: !global };
  const ro = scope.readOnly;
  const blocked = !global && !d.base('enabled');
  const known = new Set([...MATRIX_KEYS, 'enabled', ...GROUPS.flatMap((g) => Object.keys(g.items))]);
  const extra = d.data.schema.filter((x) => !known.has(x.key) && !x.hidden);
  return [
    ro && h('p', { className: 'notice' }, '你可以查看全局默认，修改需要机器人管理员。'),
    blocked && h('p', { className: 'notice' }, '全局过滤已关闭，本群开不了。需要先在全局默认里打开。'),
    h('div', { className: 'master' },
      h('div', { className: 'what' }, h('div', { className: 'name' }, '检查群消息'), h('div', { className: 'hint' }, global ? '没有单独设置的群都按这里来。' : '没改过的项跟随全局默认，改过的只影响本群。')),
      toggle(d, 'enabled', '检查群消息', ro || blocked, () => enabledNow(d, global))),
    GROUPS.map((g) => h('section', {}, h('h2', {}, g.title), g.note && h('p', { className: 'note' }, g.note),
      g.matrix ? matrix(d, opt) : [
        Object.entries(g.items).filter(([k]) => d.item(k)).map(([k, text]) => field(d, k, text, opt)),
        g.rest && extra.map((x) => field(d, x.key, [x.label, x.description], opt))])),
    !ro && saveBar(d, { save: (patch) => api.saveRules(scope.id, patch), confirm: () => confirmRules(d, scope) }),
  ];
}
async function confirmRules(d, scope) {
  const kick = (v) => toActions(v).includes('kick');
  const acts = [...Object.values(LEVELS).map((l) => l.act), 'creditZeroAction'];
  const kicks = acts.some((k) => k in d.changes && kick(d.value(k)) && !kick(d.saved(k))) || (Number(d.value('warnToKick')) > 0 && !Number(d.saved('warnToKick')));
  const body = [];
  if (scope.id === 'global') body.push('全局默认会影响所有没有单独设置的群。');
  if (kicks) body.push('你打开了踢出。成员会被直接移出群，改回设置也不会把人拉回来。');
  if (d.saved('enabled') && !d.value('enabled')) body.push('关闭后，违禁内容不会再被处理。');
  if ('recordDays' in d.changes && Number(d.value('recordDays')) < Number(d.saved('recordDays'))) body.push('缩短保存时间后，超出的违规记录会被删除，找不回来。');
  return !body.length || ask({ title: `保存对「${scope.name}」的修改？`, body, yes: '保存修改', danger: kicks });
}
function matrix(d, opt) {
  const boxes = (k, who) => Object.entries(ACTIONS).map(([a, name]) => {
    const input = h('input', { type: 'checkbox', 'aria-label': `${who}：${name}`, disabled: opt.readOnly,
      onchange: (e) => { const set = new Set(toActions(d.value(k))); e.target.checked ? set.add(a) : set.delete(a); d.set(k, joinActions(set)); } });
    d.track(() => (input.checked = toActions(d.value(k)).includes(a)));
    return h('td', {}, h('label', { className: 'tick' }, input, h('span', {}, name)));
  });
  const row = (cls, name, keys, cost, act) => {
    const err = h('span', { className: 'error' });
    d.track(() => (err.textContent = d.problem(act)));
    return h('tr', { className: cls }, h('th', { scope: 'row' }, h('span', { className: 'tag' }, name), keys.map((k) => origin(d, k, opt)), err), h('td', {}, cost), boxes(act, name));
  };
  return h('table', { className: 'matrix' },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, '命中档位'), h('th', { scope: 'col' }, '扣分'), h('th', { scope: 'colgroup', colSpan: 4 }, '动作'))),
    h('tbody', {}, Object.entries(LEVELS).map(([id, l]) => row(id, l.name, [l.cost, l.act], numberBox(d, l.cost, l.name + '档扣分', opt.readOnly), l.act)),
      row('zero', '扣到 0 分', ['creditZeroAction'], h('span', { className: 'hint' }, '恢复到 100'), 'creditZeroAction')));
}

/* 屏蔽词 */
async function words(scope) {
  let data = await api.words(scope.id);
  const global = scope.id === 'global';
  const ro = scope.readOnly;
  const kinds = { ...BUCKETS, ...(global ? GLOBAL_BUCKETS : {}) };
  const level = h('select', { 'aria-label': '档位' }, Object.entries(kinds).map(([k, [name]]) => h('option', { value: k, selected: k === 'block' }, name)));
  const word = h('input', { id: 'new-word', autocomplete: 'off', maxLength: 100, placeholder: '例如 低价出号' });
  const hint = h('p', { className: 'hint', 'aria-live': 'polite' });
  const check = () => {
    const w = word.value.trim();
    const short = level.value !== 'allow' && w.split('|').some((x) => x.trim() && [...x.trim()].length <= 2);
    hint.textContent = short ? '两个字以内的词容易误伤，建议加长，或先在「试一句」里确认。' : '同一个意思有几种写法时，用 | 隔开。';
    hint.classList.toggle('warn', short);
  };
  word.addEventListener('input', check);
  level.addEventListener('change', check);
  check();
  const lists = h('div', {});
  let find = '';
  function fill() {
    const q = find.trim().toLowerCase();
    const match = (w) => !q || w.toLowerCase().includes(q);
    lists.replaceChildren(...Object.entries(kinds).map(([k, [name, about]]) => {
      const mine = data.own[k] ?? [];
      const a = mine.filter(match);
      const b = (data.inherited?.[k] ?? []).filter(match);
      return h('section', { className: 'bucket ' + k },
        h('div', { className: 'row' }, h('h2', {}, h('span', { className: 'tag' }, name), ' ', num(mine.length), ' 个'), !ro && mine.length > 0 && h('button', { className: 'link', onclick: () => edit('clear', k) }, '清空')),
        h('p', { className: 'note' }, about),
        a.length ? h('ul', { className: 'chips' }, a.map((w) => h('li', {}, w, !ro && h('button', { 'aria-label': `删除 ${w}`, title: '删除', onclick: () => edit('remove', k, w) }, '×'))))
          : h('p', { className: 'hint none' }, q ? '没有匹配的词。' : global ? '还没有词。' : '本群还没有加过词。'),
        b.length > 0 && h('div', { className: 'theirs' }, h('span', { className: 'hint' }, '来自全局'), h('ul', { className: 'chips flat' }, b.map((w) => h('li', {}, w)))));
    }));
  }
  async function edit(op, bucket, w) {
    const name = kinds[bucket][0];
    if (op === 'clear' || global) {
      const title = { add: `把「${w}」加入全局${name}？`, remove: `从全局${name}删除「${w}」？`, clear: `清空${global ? '全局' : '本群'}${name}？` }[op];
      const body = [op === 'clear' && `会删掉 ${data.own[bucket].length} 个词，无法撤销。`, global && '所有群都会立刻受影响。'].filter(Boolean);
      if (!(await ask({ title, body, yes: { add: '添加', remove: '删除', clear: '清空' }[op], danger: op !== 'add' }))) return false;
    }
    const next = await attempt(() => api.editWord(scope.id, op, bucket, w));
    if (!next) return false;
    data = next;
    fill();
    toast({ add: `已添加「${w}」`, remove: `已删除「${w}」`, clear: `已清空${name}` }[op]);
    return true;
  }
  fill();
  return [
    h('p', { className: 'note' }, '这里只管自己加的词。插件内置的词库在「规则」里按类别开关。'),
    ro ? h('p', { className: 'notice' }, '你可以查看全局屏蔽词，修改需要机器人管理员。')
      : h('form', { className: 'inline', onsubmit: async (e) => {
          e.preventDefault();
          const w = word.value.trim();
          if (!w.split('|').every((x) => x.trim())) { word.focus(); return toast('请先填写要添加的词', true); }
          e.submitter && (e.submitter.disabled = true);
          if (await edit('add', level.value, w)) { word.value = ''; check(); word.focus(); }
          e.submitter && (e.submitter.disabled = false);
        } }, h('label', { htmlFor: 'new-word' }, '添加词条'), h('div', { className: 'row' }, word, level, h('button', { className: 'btn primary' }, '添加')), hint),
    h('input', { type: 'search', 'aria-label': '查找词条', placeholder: '查找词条', oninput: (e) => ((find = e.target.value), fill()) }), lists];
}

/* 违规记录 */
function marked(text, word) {
  const i = word ? text.toLowerCase().indexOf(word.toLowerCase()) : -1;
  return i < 0 ? text : [text.slice(0, i), h('mark', {}, text.slice(i, i + word.length)), text.slice(i + word.length)];
}
async function violations({ go, user }, scopes) {
  const f = { group: '', level: '', q: '' };
  const list = h('div', { className: 'journal' });
  const more = h('button', { className: 'btn' }, '再看一些');
  const about = h('p', { className: 'note' });
  let cursor, last, run = 0;
  async function load(reset) {
    const mine = ++run;
    if (reset) cursor = undefined;
    const r = await busy(more, () => api.violations({ ...f, before: cursor }));
    if (!r || mine !== run) return;
    if (reset) { list.replaceChildren(); last = undefined; }
    about.textContent = r.days ? `保存最近 ${r.days} 天的消息原文，到期自动删除。能登录控制台的人都看得到，请不要外传。` : '现在没有保存违规记录。可以在全局默认的规则里设置保存天数。';
    for (const v of r.rows) {
      if (day(v.at) !== last) list.append(h('h2', {}, (last = day(v.at))));
      list.append(entry(v));
    }
    cursor = r.next;
    more.hidden = !cursor;
    if (!list.children.length) list.append(empty(f.group || f.level || f.q ? '没有符合条件的记录' : '还没有违规记录', f.group || f.level || f.q ? '换个条件再试。' : '有人违规后会出现在这里。'));
  }
  function entry(v) {
    const did = v.actions.map((a) => {
      const bad = v.failed.includes(a);
      return h('span', { className: bad ? 'did bad' : 'did' }, `${bad ? '没能' : '已'}${ACTIONS[a]}${a === 'ban' && !bad ? ` ${duration(v.muteMinutes)}` : ''}`);
    });
    const canAllow = v.word && scopes.some((s) => s.id === v.groupId);
    return h('article', { className: 'entry hit ' + v.level },
      h('time', { className: 'n' }, clock(v.at)),
      h('div', {},
        h('div', { className: 'by' }, h('strong', {}, nameOf(v)), v.qq ? h('span', { className: 'qq n' }, v.qq, ' ', copy(v.qq, 'QQ 号')) : h('span', { className: 'qq' }, '还没绑定 QQ 号'), h('span', { className: 'hint' }, v.groupName)),
        h('p', { className: 'quote' }, marked(v.text, v.word), v.truncated && h('span', { className: 'hint' }, '（太长，只保存了前面部分）')),
        h('div', { className: 'result' }, h('span', { className: 'tag' }, TIERS[v.level]), v.level !== 'flood' && h('span', { className: 'hint' }, BANKS[v.bank] ?? v.bank),
          v.word && !v.text.toLowerCase().includes(v.word.toLowerCase()) && h('span', { className: 'did' }, `命中「${v.word}」`), did,
          v.scoreBefore !== null && v.scoreBefore !== v.scoreAfter && h('span', { className: 'did n' }, `信用分 ${v.scoreBefore} 变为 ${v.scoreAfter}`))),
      h('div', { className: 'acts' },
        h('button', { className: 'link', onclick: () => go(`filter/members/${v.groupId}`) }, '看信用分'),
        canAllow && h('button', { className: 'link', onclick: () => allow(v) }, '拦错了')));
  }
  async function allow(v) {
    const sure = await ask({ title: '以后不再拦这个说法？', yes: '加入白名单',
      body: [`会把「${v.word}」加进${v.groupName}的白名单，以后在这个群里出现就不拦。`, '如果只是这一句拦错了，建议改填更长的整句说法，免得别人借这个词打广告。已经扣掉的分要去「信用分」里补。'],
      input: { label: `要放行的说法（不填就用「${v.word}」）`, placeholder: v.word } });
    if (sure && (await attempt(() => api.editWord(v.groupId, 'add', 'allow', sure.text || v.word)))) toast(`已加入${v.groupName}的白名单`);
  }
  let typing;
  const change = (k) => (e) => { f[k] = e.target.value; load(true); };
  more.addEventListener('click', () => load(false));
  await load(true);
  return [about,
    h('div', { className: 'tools' },
      h('select', { 'aria-label': '群', onchange: change('group') }, h('option', { value: '' }, '所有群'), scopes.filter((s) => s.id !== 'global').map((s) => h('option', { value: s.id }, s.name))),
      h('select', { 'aria-label': '档位', onchange: change('level') }, h('option', { value: '' }, '所有档位'), Object.entries(TIERS).map(([k, name]) => h('option', { value: k }, name))),
      h('input', { type: 'search', 'aria-label': '查找', placeholder: '找原文、昵称或 QQ 号', oninput: (e) => { f.q = e.target.value.trim(); clearTimeout(typing); typing = setTimeout(() => load(true), 300); } })),
    list, more];
}

/* 信用分 */
async function members(scope) {
  let [rows, r] = await Promise.all([api.members(scope.id), api.rules(scope.id)]);
  const cfg = (k) => r.own[k] ?? r.base[k];
  const danger = Number(cfg('creditBanBelow'));
  const intro = [h('p', { className: 'note' }, `只列出扣过分或违规过的人。违规次数算最近 ${cfg('ttlHours')} 小时。`), !cfg('credit') && h('p', { className: 'notice' }, '本群没有使用信用分，下面的分数暂时不影响处罚。')];
  if (!rows.length) return [intro, empty('还没有人被扣过分', '有人违规后会出现在这里。')];
  const body = h('tbody', {});
  const none = h('div', {}, empty('没有找到这个人', '只有扣过分或违规过的人才会出现在这里。'));
  let who = '', sort = 'score';
  function fill() {
    const q = who.trim().toLowerCase();
    const list = rows.filter((m) => !q || [m.qq, m.nickname, m.card].some((x) => x?.toLowerCase().includes(q)))
      .sort((x, y) => (sort === 'score' ? x.score - y.score || y.count - x.count : y.count - x.count || x.score - y.score));
    none.hidden = list.length > 0;
    body.replaceChildren(...list.map((m) => h('tr', { className: danger && m.score < danger ? 'low' : '' },
      h('th', { scope: 'row' }, h('div', { className: 'person' }, nameOf(m), ROLES[m.role] && h('span', { className: 'tag' }, ROLES[m.role])),
        m.card && m.nickname && m.card !== m.nickname && h('div', { className: 'hint' }, `昵称 ${m.nickname}`),
        h('div', { className: 'qq n' }, m.qq ? [m.qq, ' ', copy(m.qq, 'QQ 号')] : '还没绑定 QQ 号')),
      h('td', { className: 'score' }, h('span', { className: 'n' }, m.score), h('meter', { min: 0, max: 100, value: m.score, 'aria-hidden': 'true' })),
      h('td', { 'data-label': '违规' }, num(m.count), ' 次'), h('td', {}, num(m.strikes), ' 次'), h('td', { 'data-label': '最近一次' }, m.lastAt ? ago(m.lastAt) : '没有记录'),
      h('td', {}, h('button', { className: 'link', 'aria-label': `查看 ${nameOf(m)}`, onclick: () => open(m) }, '查看')))));
  }
  function open(m) {
    const input = h('input', { type: 'number', className: 'n', min: 0, max: 100, step: 1, required: true, value: m.score, id: 'new-score' });
    const facts = [['QQ 号', m.qq ? h('span', { className: 'n' }, m.qq, ' ', copy(m.qq, 'QQ 号')) : '还没绑定，只知道官方标识'], ['昵称', m.nickname ?? '查不到，可能已退群'], ['群名片', m.card || '没有设置'],
      ['群内身份', m.role ? ROLES[m.role] || '普通成员' : '查不到'], ['入群时间', m.joinedAt ? new Date(m.joinedAt).toLocaleDateString('zh-CN') : '查不到'],
      ['最近违规', `${m.count} 次${m.lastAt ? `，最近一次${ago(m.lastAt)}` : ''}`], ['扣到 0', `${m.strikes} 次`]];
    const d = dialog(nameOf(m), h('form', { method: 'dialog', onsubmit: async (e) => {
      if (e.submitter?.value === 'no') return;
      e.preventDefault();
      const next = await busy(e.submitter, () => api.setScore(scope.id, m.id, input.valueAsNumber));
      d.close();
      if (!next) return;
      rows = rows.map((x) => (x.id === m.id ? next : x));
      toast(`${nameOf(m)} 的信用分已改为 ${next.score}`);
      fill();
    } },
    h('dl', {}, facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])),
    h('label', { htmlFor: 'new-score' }, '信用分'), h('div', { className: 'row' }, input, h('button', { type: 'button', className: 'link', onclick: () => (input.value = 100) }, '补满到 100')),
    h('p', { className: 'hint' }, '手动改分不会触发处罚，改成 0 也不会。'),
    h('div', { className: 'row end' }, h('button', { value: 'no', className: 'btn', formNoValidate: true }, '关闭'), h('button', { value: 'yes', className: 'btn primary' }, '保存分数'))));
  }
  const seg = h('div', { className: 'seg', role: 'group', 'aria-label': '排序' }, [['score', '分数从低到高'], ['count', '违规从多到少']].map(([k, name]) => h('button', { 'aria-pressed': String(k === sort), onclick: (e) => {
    sort = k;
    for (const b of seg.children) b.setAttribute('aria-pressed', String(b === e.target));
    fill();
  } }, name)));
  fill();
  return [intro, h('div', { className: 'tools' }, seg, h('input', { type: 'search', 'aria-label': '按昵称或 QQ 号查找', placeholder: '昵称或 QQ 号', oninput: (e) => ((who = e.target.value), fill()) })),
    h('table', { className: 'grid people' }, h('thead', {}, h('tr', {}, ['成员', '信用分', '违规', '扣到 0', '最近一次', ''].map((t) => h('th', { scope: 'col' }, t)))), body), none,
    danger > 0 && cfg('credit') && h('p', { className: 'hint foot' }, `红色表示低于 ${danger} 分，再违规扣分时会追加禁言；如果扣到 0，就按「扣到 0 分」的动作处理。`)];
}

/* 试一句：以普通群友身份发言，看按当前（含没保存的）设置会发生什么 */
const bubble = (who, text, bot) => h('div', { className: bot ? 'msg bot' : 'msg' }, h('span', { className: 'who' }, who), h('div', { className: 'bubble' }, text));
const system = (text) => h('p', { className: 'sys' }, text);
function dock(d, scope) {
  if (chat.scope !== scope.id) chat = { scope: scope.id, who: fresh(), log: [], text: '' };
  const global = scope.id === 'global';
  const config = () => ({ ...Object.fromEntries(d.data.schema.map((x) => [x.key, d.value(x.key)])), enabled: enabledNow(d, global) });
  const log = h('div', { className: 'log', 'aria-live': 'polite' });
  const score = h('p', { className: 'score-line' });
  const showScore = () => {
    const cfg = config();
    score.replaceChildren(...(!cfg.enabled ? ['检查已关闭'] : cfg.credit ? ['小测现在 ', num(chat.who.score), ' 分'] : ['小测违规 ', num(chat.who.count), ' 次']));
  };
  const paint = () => {
    log.replaceChildren(...(chat.log.length ? chat.log.map((x) => x()) : [system('发一句话，看看会不会被拦、群里会看到什么。同一句多发几次，能看到分数怎么往下掉。')]));
    log.scrollTop = log.scrollHeight;
  };
  d.track(showScore);
  const input = h('input', { id: 'say', autocomplete: 'off', maxLength: 2000, value: chat.text, placeholder: '以普通群友身份发言', oninput: (e) => (chat.text = e.target.value) });
  let sending = false;
  async function say(text) {
    if (!text.trim() || sending) return;
    if (d.bad().length) return toast('有设置填得不对，改好后再试', true);
    sending = true;
    const got = await attempt(() => api.test(scope.id, text, { ...d.changes }));
    sending = false;
    if (!got) return;
    const cfg = config();
    const mine = chat;
    if (!cfg.enabled || !got.hit) mine.log.push(() => bubble('小测', text), () => system(cfg.enabled ? '没有命中，正常显示' : '检查已关闭，不会处理'));
    else {
      const { hit } = got;
      const r = judge(cfg, hit.level, mine.who);
      mine.who = r.state;
      const did = [r.actions.has('recall') && '已撤回', r.actions.has('ban') && `已禁言 ${duration(r.minutes)}`, r.actions.has('kick') && '已踢出'].filter(Boolean);
      const L = LEVELS[hit.level].name;
      mine.log.push(() => h('div', { className: 'case ' + hit.level },
        h('div', { className: r.actions.has('recall') ? 'gone' : '' }, bubble('小测', marked(text, hit.word))),
        h('p', { className: 'why' }, h('span', { className: 'tag' }, L), ` ${BANKS[hit.bank] ?? hit.bank}${hit.word ? `，命中「${hit.word}」` : ''}`),
        r.actions.has('recall') && system('管理员撤回了一条成员消息'), r.actions.has('ban') && system(`小测 被禁言 ${duration(r.minutes)}`), r.actions.has('kick') && system('小测 被移出群聊'),
        r.actions.has('warn') && bubble('机器人', [`违禁词，${L}档`, cfg.credit ? `信用分 ${r.before}→${r.after}${r.zeroed ? `，第 ${r.state.strikes} 次扣到 0，已恢复到 100 分` : ''}` : `${cfg.ttlHours} 小时内第 ${r.state.count} 次违规`, ...did].join('\n'), true)));
    }
    mine.log = mine.log.slice(-30);
    paint();
    showScore();
  }
  paint();
  requestAnimationFrame(() => (log.scrollTop = log.scrollHeight));
  return h('aside', { className: 'dock', 'aria-label': '试一句' },
    h('div', { className: 'dock-head' }, h('h2', {}, '试一句'), score, h('button', { className: 'link', onclick: () => { chat.who = fresh(); chat.log = []; paint(); showScore(); } }, '重新开始')),
    log,
    h('div', { className: 'samples' }, ['中转站便宜出', '有反代吗', '大家晚上好'].map((t) => h('button', { type: 'button', onclick: () => say(t) }, t))),
    h('form', { className: 'say', onsubmit: (e) => (e.preventDefault(), say(input.value)) }, h('label', { htmlFor: 'say', className: 'sr' }, '要测试的话'), input, h('button', { className: 'btn primary' }, '发送')),
    h('p', { className: 'fine' }, isDemo ? '演示模式只认得几句例子和你自己加的词。' : '只在这里测试，不会发到群里，也不会扣任何人的分。没保存的设置也会算进来。'));
}
