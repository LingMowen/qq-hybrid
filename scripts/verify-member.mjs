/** 验证 v2.4.2 的成员接口：拿真实 QQ 号。 */
import { readFileSync } from 'node:fs';

const url = 'ws://127.0.0.1:3001/';

// token 只从 .env 读原始值，在代码里才拼成 Authorization 头。
//
// 别把带 "Bearer " 的整串存进配置：这里拼头的时候会再补一次，
// 结果变成 "Bearer Bearer xxx"，握手直接被拒（踩过——重启后连不上，
// 排查半天以为是 token 换了，实际是前缀被拼了两次）。
const envText = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const rawToken = envText.match(/^\s*QQH_ONEBOT_TOKEN\s*=\s*(.+)$/m)?.[1]?.trim();
if (!rawToken) throw new Error('.env 里没有 QQH_ONEBOT_TOKEN');
if (rawToken.startsWith('Bearer ')) {
  throw new Error('.env 的 QQH_ONEBOT_TOKEN 不该带 "Bearer " 前缀，这里会自己拼');
}

const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${rawToken}` } });

let seq = 0;
const pending = new Map();
function call(action, params) {
  return new Promise((res, rej) => {
    const echo = 'e' + (++seq);
    pending.set(echo, { res, rej });
    ws.send(JSON.stringify({ action, params, echo }));
    setTimeout(() => { if (pending.has(echo)) { pending.delete(echo); rej(new Error('timeout ' + action)); } }, 15000);
  });
}
ws.onmessage = (e) => {
  const d = JSON.parse(e.data);
  if (d.echo && pending.has(d.echo)) {
    const p = pending.get(d.echo); pending.delete(d.echo);
    d.status === 'ok' ? p.res(d.data) : p.rej(new Error(JSON.stringify(d)));
  }
};
ws.onopen = async () => {
  try {
    const info = await call('get_version_info', {});
    console.log('版本:', JSON.stringify(info));
    const groups = await call('get_group_list', {});
    const g = groups.find((x) => String(x.group_id) === '2167053582') || groups[0];
    const t0 = Date.now();
    const members = await call('get_group_member_list', { group_id: g.group_id });
    console.log(`群 ${g.group_id}(${g.group_name}) 成员 ${members.length} 人，耗时 ${Date.now() - t0}ms`);
    const owners = members.filter((m) => m.role === 'owner');
    console.log('群主:', owners.map((m) => `${m.nickname}(${m.user_id})`).join(',') || '(无)');
    console.log('前 5:');
    for (const m of members.slice(0, 5)) console.log(`  ${m.user_id} ${m.card || m.nickname} [${m.role}]`);
    const one = await call('get_group_member_info', { group_id: g.group_id, user_id: members[0].user_id });
    console.log('单个查询:', JSON.stringify(one).slice(0, 220));
  } catch (err) {
    console.error('失败:', err.message);
  } finally { ws.close(); process.exit(0); }
};
ws.onerror = (e) => { console.error('连接错误', e.message || ''); process.exit(1); };
