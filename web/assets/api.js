// 页面与后端之间唯一的一层，页面其余部分不直接发请求。
// 每个接口的字段、出错方式和安全要求见 docs/project/console-api.md。
import * as demo from './demo.js';

export class ApiError extends Error {
  constructor(message, status, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
async function call(method, path, body) {
  let res;
  try {
    res = await fetch('/api/console' + path, {
      method,
      credentials: 'same-origin',
      headers: method === 'GET' ? {} : { 'X-Console': '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new ApiError('连不上控制台后端，请确认服务正在运行', 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error ?? `后端返回错误 ${res.status}`, res.status, Number(res.headers.get('Retry-After')) || 0);
  return data;
}
const e = encodeURIComponent;
const query = (o) => { const q = new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString(); return q ? '?' + q : ''; };

const live = {
  session: () => call('GET', '/session'),
  login: (account, password) => call('POST', '/session', { account, password }),
  logout: () => call('DELETE', '/session'),
  overview: () => call('GET', '/overview'),
  groups: () => call('GET', '/groups'),
  startBind: (g) => call('POST', `/groups/${e(g)}/bind`),
  bindState: (g) => call('GET', `/groups/${e(g)}/bind`),
  confirmBind: (g, openid) => call('PUT', `/groups/${e(g)}/bind`, { openid }),
  groupMembers: (g, f) => call('GET', `/groups/${e(g)}/members` + query(f)),
  manageMember: (g, qq, what) => call('POST', `/groups/${e(g)}/members/${e(qq)}`, what),
  muteAll: (g, on) => call('POST', `/groups/${e(g)}/mute-all`, { on }),
  sendMessage: (g, text) => call('POST', `/groups/${e(g)}/messages`, { text }),
  groupPlugins: (g) => call('GET', `/groups/${e(g)}/plugins`),
  runPlugin: (g, id, say) => call('POST', `/groups/${e(g)}/plugins/${e(id)}`, { say }),
  requests: () => call('GET', '/requests'),
  review: (id, approve, reason) => call('POST', `/requests/${e(id)}`, { approve, reason }),
  plugins: () => call('GET', '/plugins'),
  setPlugin: (id, enabled) => call('PATCH', `/plugins/${e(id)}`, { enabled }),
  pluginSettings: (id) => call('GET', `/plugins/${e(id)}/settings`),
  savePlugin: (id, patch) => call('PATCH', `/plugins/${e(id)}/settings`, patch),
  scopes: () => call('GET', '/filter/scopes'),
  rules: (s) => call('GET', `/filter/${e(s)}/settings`),
  saveRules: (s, patch) => call('PATCH', `/filter/${e(s)}/settings`, patch),
  words: (s) => call('GET', `/filter/${e(s)}/words`),
  editWord: (s, op, bucket, word) => call('POST', `/filter/${e(s)}/words`, { op, bucket, word }),
  test: (s, text, draft) => call('POST', `/filter/${e(s)}/test`, { text, draft }),
  members: (s) => call('GET', `/filter/${e(s)}/members`),
  setScore: (s, id, score) => call('PATCH', `/filter/${e(s)}/members/${e(id)}`, { score }),
  violations: (f) => call('GET', '/violations' + query(f)),
  audit: (before) => call('GET', '/audit' + query({ before })),
  logs: (f) => call('GET', '/logs' + query(f)),
  runtime: () => call('GET', '/runtime'),
  restart: () => call('POST', '/restart'),
  settings: () => call('GET', '/settings'),
  saveSettings: (patch) => call('PATCH', '/settings', patch),
  admins: () => call('GET', '/admins'),
  addAdmin: (qq) => call('POST', '/admins', { qq }),
  removeAdmin: (qq) => call('DELETE', `/admins/${e(qq)}`),
};
export const isDemo = document.querySelector('meta[name="console-mode"]')?.content !== 'live';
export const api = isDemo ? demo.api : live;
