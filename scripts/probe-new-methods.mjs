// 只读能力探针；仅显式运行时连接真实端点。认证使用统一配置，写操作不在本脚本中。
import { loadConfig } from '../src/core/config.ts';
const { onebot } = loadConfig();
if (!onebot.token || onebot.token.startsWith('Bearer ')) throw new Error('请配置原始 OneBot token');
const GROUPS = ['1106748379', '834442880'];
const SELF = '3444282004';
const ws = new WebSocket(onebot.url, { headers: { Authorization: `Bearer ${onebot.token}` } });
const pending = new Map();
let seq = 0;
let readyTimer;
let rejectReady;
const ready = new Promise((resolve, reject) => {
  rejectReady = reject;
  readyTimer = setTimeout(() => reject(new Error('连接超时')), 15000);
  ws.addEventListener('open', () => { clearTimeout(readyTimer); resolve(); }, { once: true });
});
function disconnect() {
  clearTimeout(readyTimer);
  rejectReady(new Error('连接结束'));
  for (const done of pending.values()) done({ status: 'failed', message: '连接结束' });
  pending.clear();
}
ws.addEventListener('error', disconnect);
ws.addEventListener('close', disconnect);
ws.addEventListener('message', ev => {
  let d;
  try { d = JSON.parse(String(ev.data)); } catch { return; }
  if (pending.has(d.echo)) { const done = pending.get(d.echo); pending.delete(d.echo); done(d); }
});
function call(action, params = {}, timeout = 20000) {
  return new Promise(resolve => {
    const echo = `p${++seq}`;
    const timer = setTimeout(() => { pending.delete(echo); resolve({ ok: false, error: 'timeout' }); }, timeout);
    pending.set(echo, d => { clearTimeout(timer); resolve({ ok: d.status === 'ok' || d.retcode === 0, data: d.data, error: '接口调用失败' }); });
    try { ws.send(JSON.stringify({ action, params, echo })); }
    catch { const done = pending.get(echo); pending.delete(echo); done({ status: 'failed' }); }
  });
}
const results = [];
async function probe(name, action, params = {}, timeout) {
  const t0 = Date.now();
  const r = await call(action, params, timeout);
  const ms = Date.now() - t0;
  const d = r.data;
  // 仅打印结构与耗时，get_credentials 等响应不得进入终端。
  const summary = !r.ok ? `FAIL ${r.error}` : Array.isArray(d) ? `array[${d.length}]` : d && typeof d === 'object' ? `object{${Object.keys(d).length}}` : typeof d;
  results.push({ name, action, ms, ok: r.ok });
  console.log(`${r.ok ? 'OK' : 'FAIL'} ${ms}ms ${name} ${summary}`);
  return r;
}
try {
  await ready;
  const g = GROUPS[0];
  for (const action of ['get_login_info', 'get_status', 'get_version_info', 'can_send_image', 'can_send_record']) await probe(action, action);
  const f = await probe('getFriendList', 'get_friend_list');
  for (const action of ['get_profile_like', 'get_recent_contact', 'get_unidirectional_friend_list', 'get_doubt_friends_add_request']) await probe(action, action, action === 'get_recent_contact' ? { count: 5 } : {});
  let targetUser = f.ok && Array.isArray(f.data) && f.data.length ? String(f.data[0].user_id) : null;
  if (!targetUser) {
    const members = await call('get_group_member_list', { group_id: Number(g), no_cache: false });
    if (members.ok && Array.isArray(members.data)) targetUser = members.data.find(x => String(x.user_id) !== SELF)?.user_id;
  }
  if (targetUser) await probe('getStrangerInfo', 'get_stranger_info', { user_id: Number(targetUser), no_cache: false });
  else console.log('SKIP getStrangerInfo（无查询对象）');
  for (const action of ['get_group_honor_info', 'get_group_file_system_info', 'get_group_at_all_remain', 'get_group_shut_list', 'get_group_info_ex']) await probe(action, action, { group_id: Number(g), ...(action === 'get_group_honor_info' ? { type: 'all' } : {}) });
  const hist = await probe('getGroupMsgHistory', 'get_group_msg_history', { group_id: Number(g), count: 3 });
  await probe('getFriendMsgHistory', 'get_friend_msg_history', { user_id: Number(targetUser ?? SELF), count: 3 });
  const fwd = hist.ok ? hist.data?.messages?.flatMap(m => Array.isArray(m.message) ? m.message : []).find(s => s.type === 'forward')?.data?.id : null;
  if (fwd) await probe('getForwardMsg', 'get_forward_msg', { id: fwd });
  else console.log('SKIP getForwardMsg（历史里没有合并转发）');
  await probe('getRecord(假id)', 'get_record', { file: 'nonexistent.amr', out_format: 'mp3' }, 15000);
  await probe('getImage(假id)', 'get_image', { file: 'nonexistent.image' }, 15000);
  await probe('getCredentials', 'get_credentials');
  await probe('get_online_clients', 'get_online_clients');
  await probe('get_group_notice(错名)', 'get_group_notice', { group_id: Number(g) });
  console.log(`可用 ${results.filter(r => r.ok).length}/${results.length}（包含预期失败的能力对照组）`);
} catch {
  console.error('探针连接或执行失败');
  process.exitCode = 1;
} finally { disconnect(); ws.close(); }
