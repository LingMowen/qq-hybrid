// 所有文字都走 textContent，群友的昵称、消息原文里就算有标签也不会被当成网页代码。
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list' && k !== 'form') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
export function svg(tag, props = {}, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(props)) if (v !== undefined && v !== null) el.setAttribute(k, v);
  el.append(...kids.flat(Infinity).filter(Boolean));
  return el;
}

const toastEl = document.getElementById('toast');
let toastTimer;
export function toast(text, bad = false) {
  toastEl.textContent = text;
  toastEl.className = bad ? 'show bad' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.className = ''), bad ? 6000 : 2600);
}

export function dialog(title, body, { wide } = {}) {
  const d = h('dialog', { className: wide ? 'wide' : '', onclose: () => d.remove() }, h('h2', {}, title), body);
  document.body.append(d);
  d.showModal();
  return d;
}
/** 返回 false，或 { text }（要求填写内容时）。 */
export function ask({ title, body = [], yes, danger, input }) {
  return new Promise((resolve) => {
    const field = input && h('input', { id: 'ask-input', maxLength: 60, autocomplete: 'off', placeholder: input.placeholder });
    const d = dialog(title, h('form', { method: 'dialog' },
      [].concat(body).map((t) => h('p', {}, t)),
      field && [h('label', { htmlFor: 'ask-input' }, input.label), field],
      h('div', { className: 'row end' },
        h('button', { value: 'no', className: 'btn', formNoValidate: true }, '取消'),
        h('button', { value: 'yes', className: danger ? 'btn danger' : 'btn primary' }, yes))));
    d.addEventListener('close', () => resolve(d.returnValue === 'yes' && { text: field?.value.trim() ?? '' }));
  });
}

let onExpired = () => {};
export const whenExpired = (f) => (onExpired = f);
/** 执行一次请求；失败时提示原因并返回 undefined。登录过期则回到登录页。 */
export async function attempt(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e.status === 401) onExpired();
    else toast(e.message, true);
    return undefined;
  }
}
/** 防止连点：执行期间按钮不可用。 */
export async function busy(button, fn) {
  button.disabled = true;
  try {
    return await attempt(fn);
  } finally {
    button.disabled = false;
  }
}

export const num = (n) => h('span', { className: 'n' }, typeof n === 'number' ? n.toLocaleString('zh-CN') : n);
export function ago(t) {
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 1) return '刚刚';
  if (m < 60) return `${m} 分钟前`;
  return m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`;
}
const pad = (n) => String(n).padStart(2, '0');
export const clock = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
export function day(t) {
  const d = new Date(t);
  const diff = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
  return diff === 0 ? '今天' : diff === 1 ? '昨天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}
export function copy(text, what) {
  return h('button', { className: 'link', type: 'button', 'aria-label': `复制${what} ${text}`, onclick: async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`${what}已复制`);
    } catch {
      toast('浏览器不允许复制，请手动选中', true);
    }
  } }, '复制');
}
export const heading = (title, ...rest) => h('div', { className: 'title' }, h('h1', {}, title), rest);
export const empty = (title, hint) => h('div', { className: 'empty' }, h('strong', {}, title), hint && h('p', {}, hint));
export const ROLES = { owner: '群主', admin: '管理员', member: '' };
export const nameOf = (m) => m.card || m.nickname || '昵称未知';
