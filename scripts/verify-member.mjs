/** 验证成员接口；凭据遵循统一 env/config 优先级，不输出认证内容。 */
import { loadConfig } from '../src/core/config.ts';

const { onebot } = loadConfig();
const rawToken = onebot.token;
if (!rawToken) throw new Error('请通过 QQH_ONEBOT_TOKEN 或 config.json 配置 OneBot 认证');
if (rawToken.startsWith('Bearer ')) throw new Error('OneBot token 不应带 Bearer 前缀');
const ws = new WebSocket(onebot.url, { headers: { Authorization: `Bearer ${rawToken}` } });
let seq = 0;
let finished = false;
const pending = new Map();
function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(connectTimer);
  for (const p of pending.values()) { clearTimeout(p.timer); p.rej(new Error('连接已结束')); }
  pending.clear();
  process.exitCode = code;
  ws.close();
}
const connectTimer = setTimeout(() => { console.error('连接超时'); finish(1); }, 15000);
function call(action, params) {
  return new Promise((res, rej) => {
    const echo = 'e' + (++seq);
    const timer = setTimeout(() => { pending.delete(echo); rej(new Error('调用超时: ' + action)); }, 15000);
    pending.set(echo, { res, rej, timer });
    try { ws.send(JSON.stringify({ action, params, echo })); }
    catch (e) { clearTimeout(timer); pending.delete(echo); rej(e); }
  });
}
ws.onmessage = (e) => {
  let d;
  try { d = JSON.parse(String(e.data)); } catch { return; }
  const p = pending.get(d.echo);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(d.echo);
  if (d.status === 'ok' || d.retcode === 0) p.res(d.data);
  else p.rej(new Error('接口调用失败'));
};
ws.onopen = async () => {
  clearTimeout(connectTimer);
  try {
    const info = await call('get_version_info', {});
    console.log('版本:', JSON.stringify(info));
    const groups = await call('get_group_list', {});
    if (!Array.isArray(groups) || groups.length === 0) throw new Error('没有可查询的群');
    const g = groups[0];
    const t0 = Date.now();
    const members = await call('get_group_member_list', { group_id: g.group_id });
    if (!Array.isArray(members) || members.length === 0) throw new Error('群成员列表为空');
    console.log(`群 ${g.group_id}(${g.group_name}) 成员 ${members.length} 人，耗时 ${Date.now() - t0}ms`);
    const owners = members.filter((m) => m.role === 'owner');
    console.log('群主:', owners.map((m) => `${m.nickname}(${m.user_id})`).join(',') || '(无)');
    console.log('前 5:');
    for (const m of members.slice(0, 5)) console.log(`  ${m.user_id} ${m.card || m.nickname} [${m.role}]`);
    const one = await call('get_group_member_info', { group_id: g.group_id, user_id: members[0].user_id });
    console.log('单个查询:', JSON.stringify(one).slice(0, 220));
    finish(0);
  } catch {
    console.error('成员接口验证失败');
    finish(1);
  }
};
ws.onerror = () => { console.error('连接错误'); finish(1); };
ws.onclose = () => { if (!finished) { console.error('连接提前关闭'); finish(1); } };
