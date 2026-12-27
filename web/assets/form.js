// 设置表单：先改成草稿，看清楚再一起保存。违禁词规则和插件设置共用。
import { attempt, h, toast } from './ui.js';
import { rangeOf, same, toActions } from './fields.js';

export class Draft {
  /** data: {schema, own, base}。own 是本层改过的项，base 是不改时的值。 */
  constructor(data) {
    this.load(data);
    this.changes = {};
    this.live = [];
  }
  load(data) { this.data = data; }
  item(k) { return this.data.schema.find((x) => x.key === k); }
  base(k) { return this.data.base[k]; }
  saved(k) { return this.data.own[k] ?? this.base(k); }
  value(k) {
    if (!(k in this.changes)) return this.saved(k);
    return this.changes[k] === null ? this.base(k) : this.changes[k];
  }
  isOwn(k) { return k in this.changes ? this.changes[k] !== null : k in this.data.own; }
  set(k, v) {
    const own = this.data.own;
    const unchanged = v === null ? !(k in own) : k in own ? same(v, own[k]) : same(v, this.base(k));
    if (unchanged) delete this.changes[k];
    else this.changes[k] = v;
    this.refresh();
  }
  /** 值变化时只更新相关的小块，不整页重画，正在输入的框不会丢焦点。 */
  track(f) { this.live.push(f); f(); }
  refresh() { this.live.forEach((f) => f()); }
  get count() { return Object.keys(this.changes).length; }
  problem(k) {
    const it = this.item(k);
    const v = this.value(k);
    if (it.type === 'number') {
      const { min, max } = rangeOf(it);
      if (!/^-?\d+(\.\d+)?$/.test(String(v)) || +v < min || +v > max) return it.min !== undefined && it.max !== undefined ? `填 ${min} 到 ${max} 之间的数字` : it.min !== undefined ? `不能小于 ${min}` : it.max !== undefined ? `不能大于 ${max}` : "请填数字";
    }
    if (it.actions && toActions(v).length === 0) return '至少选一个动作';
    return '';
  }
  bad() { return this.data.schema.map((x) => x.key).filter((k) => this.problem(k)); }
}

export function toggle(d, k, label, disabled, shown) {
  const el = h('button', { type: 'button', role: 'switch', className: 'switch', 'aria-label': label, disabled, onclick: () => d.set(k, !d.value(k)) });
  d.track(() => el.setAttribute('aria-checked', String(shown ? shown() : Boolean(d.value(k)))));
  return el;
}
export function numberBox(d, k, label, disabled) {
  const { min, max } = rangeOf(d.item(k));
  const err = h('span', { className: 'error', id: 'err-' + k });
  const input = h('input', { type: 'text', inputMode: 'numeric', className: 'num n', 'aria-label': label, 'aria-describedby': 'err-' + k, disabled, title: max < Number.MAX_SAFE_INTEGER ? `${min} 到 ${max}` : "",
    oninput: (e) => { const t = e.target.value.trim(); d.set(k, /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : t); } });
  d.track(() => {
    if (!same(input.value.trim(), d.value(k))) input.value = d.value(k) ?? '';
    err.textContent = d.problem(k);
    input.setAttribute('aria-invalid', String(!!err.textContent));
  });
  return [input, err];
}
/** 群里显示「本群单独设置」，可以一键交还给全局；全局不显示。 */
export function origin(d, k, { inherits, readOnly }) {
  if (!inherits) return null;
  const el = h('span', { className: 'origin' });
  d.track(() => el.replaceChildren(...(d.isOwn(k) ? [h('span', {}, '本群单独设置'), readOnly ? '' : h('button', { type: 'button', className: 'link', onclick: () => d.set(k, null) }, '改回全局')] : [])));
  return el;
}
export function field(d, k, [name, hint, unit], opt) {
  const it = d.item(k);
  const ro = opt.readOnly;
  const what = h('div', { className: 'what' }, h('div', { className: 'name' }, name, ' ', origin(d, k, opt)), hint && h('div', { className: 'hint' }, hint));
  if (it.type === 'boolean') return h('div', { className: 'field' }, what, toggle(d, k, name, ro));
  if (it.type === 'number') {
    const [input, err] = numberBox(d, k, name, ro);
    return h('div', { className: 'field' }, what, h('div', { className: 'ctl' }, h('span', { className: 'unit' }, input, unit && h('span', {}, unit)), err));
  }
  if (it.type === 'select') {
    const el = h('select', { 'aria-label': name, disabled: ro, onchange: (e) => d.set(k, it.options[e.target.selectedIndex].value) }, it.options.map((o) => h('option', { value: String(o.value) }, o.label)));
    d.track(() => (el.value = String(d.value(k))));
    return h('div', { className: 'field' }, what, el);
  }
  if (it.type === 'multi-select') {
    return h('div', { className: 'field tall' }, what, h('div', { className: 'ticks' }, it.options.map((o) => {
      const box = h('input', { type: 'checkbox', disabled: ro, onchange: () => {
        const now = new Set(d.value(k) ?? []);
        box.checked ? now.add(o.value) : now.delete(o.value);
        d.set(k, it.options.map((x) => x.value).filter((x) => now.has(x)));
      } });
      d.track(() => (box.checked = (d.value(k) ?? []).includes(o.value)));
      return h('label', { className: 'tick' }, box, h('span', {}, o.label));
    })));
  }
  if (it.type === 'string') {
    const el = h('input', { type: 'text', className: 'text', 'aria-label': name, disabled: ro, placeholder: it.placeholder, oninput: (e) => d.set(k, e.target.value) });
    d.track(() => { if (el.value !== String(d.value(k) ?? '')) el.value = d.value(k) ?? ''; });
    return h('div', { className: 'field' }, what, el);
  }
  return h('p', { className: 'note' }, it.description ?? it.label); // text / html 都按纯文字显示
}
/** save(patch) 返回新的 data；confirm() 返回 false 表示用户取消。 */
export function saveBar(d, { save, confirm = async () => true, done = '已保存', after }) {
  const text = h('span', {});
  let saving = false;
  const button = h('button', { className: 'btn light', onclick: async () => {
    if (!(await confirm())) return;
    const patch = { ...d.changes };
    saving = true;
    d.refresh();
    const next = await attempt(() => save(patch));
    saving = false;
    if (next) {
      d.load(next);
      // 保存期间又改动的项继续留在草稿里。
      for (const [k, v] of Object.entries(patch)) if (k in d.changes && same(d.changes[k], v)) delete d.changes[k];
      toast(done);
    }
    d.refresh();
    if (next && !d.count) after?.();
  } }, '保存修改');
  const bar = h('div', { className: 'savebar' }, text, h('button', { className: 'btn ghost', onclick: () => ((d.changes = {}), d.refresh()) }, '放弃'), button);
  d.track(() => {
    const bad = Object.keys(d.changes).filter((k) => d.problem(k)).length;
    bar.hidden = d.count === 0;
    text.textContent = bad ? `${bad} 项填得不对，改好后才能保存` : `${d.count} 项修改还没保存`;
    button.disabled = bad > 0 || saving;
  });
  return bar;
}
