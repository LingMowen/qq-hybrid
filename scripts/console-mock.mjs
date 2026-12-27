// 参考后端：按 docs/project/console-api.md 应答，数据来自页面自带的演示数据，不连机器人。
// 用法：npm run console:mock，或 node scripts/console-mock.mjs [端口]，打开后账号随意，密码填 demo-owner 或 demo-admin。
// 只用来对照接口格式。登录、限速都是示意，不能当正式后端用。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
const { api } = await import('../web/assets/demo.js');
const TYPE = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const ROLE = { 'demo-owner': 'botAdmin', 'demo-admin': 'admin' };
let signedIn = false, failures = 0, lockedUntil = 0;

const routes = [
  ['GET', '/overview', () => api.overview()],
  ['GET', '/groups', () => api.groups()],
  ['POST', '/groups/:id/bind', (p) => api.startBind(p.id)],
  ['GET', '/groups/:id/bind', (p) => api.bindState(p.id)],
  ['PUT', '/groups/:id/bind', (p, b) => api.confirmBind(p.id, b.openid)],
  ['GET', '/groups/:id/members', (p, b, q) => api.groupMembers(p.id, q)],
  ['POST', '/groups/:id/members/:qq', (p, b) => api.manageMember(p.id, p.qq, b)],
  ['POST', '/groups/:id/mute-all', (p, b) => api.muteAll(p.id, b.on)],
  ['POST', '/groups/:id/messages', (p, b) => api.sendMessage(p.id, b.text)],
  ['GET', '/groups/:id/plugins', (p) => api.groupPlugins(p.id)],
  ['POST', '/groups/:id/plugins/:pid', (p, b) => api.runPlugin(p.id, p.pid, b.say)],
  ['GET', '/logs', (p, b, q) => api.logs(q)],
  ['GET', '/runtime', () => api.runtime()],
  ['POST', '/restart', () => api.restart()],
  ['GET', '/requests', () => api.requests()],
  ['POST', '/requests/:id', (p, b) => api.review(p.id, b.approve, b.reason)],
  ['GET', '/plugins', () => api.plugins()],
  ['PATCH', '/plugins/:id', (p, b) => api.setPlugin(p.id, b.enabled)],
  ['GET', '/plugins/:id/settings', (p) => api.pluginSettings(p.id)],
  ['PATCH', '/plugins/:id/settings', (p, b) => api.savePlugin(p.id, b)],
  ['GET', '/filter/scopes', () => api.scopes()],
  ['GET', '/filter/:id/settings', (p) => api.rules(p.id)],
  ['PATCH', '/filter/:id/settings', (p, b) => api.saveRules(p.id, b)],
  ['GET', '/filter/:id/words', (p) => api.words(p.id)],
  ['POST', '/filter/:id/words', (p, b) => api.editWord(p.id, b.op, b.bucket, b.word)],
  ['POST', '/filter/:id/test', (p, b) => api.test(p.id, b.text, b.draft)],
  ['GET', '/filter/:id/members', (p) => api.members(p.id)],
  ['PATCH', '/filter/:id/members/:mid', (p, b) => api.setScore(p.id, p.mid, b.score)],
  ['GET', '/violations', (p, b, q) => api.violations(q)],
  ['GET', '/audit', (p, b, q) => api.audit(q.before)],
  ['GET', '/settings', () => api.settings()],
  ['PATCH', '/settings', (p, b) => api.saveSettings(b)],
  ['GET', '/admins', () => api.admins()],
  ['POST', '/admins', (p, b) => api.addAdmin(b.qq)],
  ['DELETE', '/admins/:qq', (p) => api.removeAdmin(p.qq)],
].map(([method, pattern, run]) => ({ method, run, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') }));

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const send = (status, data, headers = {}) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(data ?? null));
  if (!url.pathname.startsWith('/api/console')) {
    const file = path.join(web, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(web + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    let body = fs.readFileSync(file);
    if (file.endsWith('index.html')) body = String(body).replace('content="demo"', 'content="live"');
    return res.writeHead(200, { 'Content-Type': TYPE[path.extname(file)] ?? 'application/octet-stream', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'" }).end(body);
  }
  const at = url.pathname.slice('/api/console'.length);
  if (req.method !== 'GET' && req.headers['x-console'] !== '1') return send(403, { error: '缺少 X-Console 请求头' });
  try {
    let raw = '';
    for await (const c of req) if ((raw += c).length > 65536) return send(413, { error: '内容太长' });
    const body = raw ? JSON.parse(raw) : {};
    if (at === '/session' && req.method === 'POST') {
      if (Date.now() < lockedUntil) return send(429, { error: '尝试次数过多' }, { 'Retry-After': String(Math.ceil((lockedUntil - Date.now()) / 1000)) });
      if (!ROLE[body.password]) {
        if (++failures >= 5) { lockedUntil = Date.now() + 60000; failures = 0; }
        return send(401, { error: '账号或密码不对' });
      }
      failures = 0;
      signedIn = true;
      return send(200, await api.login(ROLE[body.password]));
    }
    if (!signedIn) return send(401, { error: '未登录' });
    if (at === '/session') {
      if (req.method === 'DELETE') { signedIn = false; await api.logout(); return send(200, {}); }
      return send(200, await api.session());
    }
    for (const r of routes) {
      const m = r.method === req.method && r.re.exec(at);
      if (m) return send(200, await r.run(Object.fromEntries(Object.entries(m.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)])), body, Object.fromEntries(url.searchParams)));
    }
    send(404, { error: '没有这个接口' });
  } catch (e) {
    send(e.status ?? 400, { error: e.message });
  }
}).listen(Number(process.argv[2] ?? 3298), '127.0.0.1', function () { console.log(`参考后端 http://127.0.0.1:${this.address().port}/`); });
