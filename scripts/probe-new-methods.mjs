// 逐个验证新增的 30 个能力在真实协议端上的可用性与耗时。
// 只读调用为主；写操作（禁言/改名/头衔）默认不跑。
// Node 22 内置 WebSocket（undici）

const TOKEN = 'LC3s-ggU8AdWBLu66OZNkUtmsTfzGLdfTs6tJyOgckg';
const GROUPS = ['1106748379', '834442880'];
const SELF = '3444282004';

const ws = new WebSocket(`ws://127.0.0.1:3001/?access_token=${TOKEN}`);
const pending = new Map();
let seq = 0;

ws.addEventListener('message', (ev) => {
  const raw = ev.data;
  let d;
  try { d = JSON.parse(String(raw)); } catch { return; }
  if (d.echo && pending.has(d.echo)) {
    pending.get(d.echo)(d);
    pending.delete(d.echo);
  }
});

const ready = new Promise((res, rej) => {
  ws.addEventListener('open', () => res(), { once: true });
  ws.addEventListener('error', (e) => rej(e), { once: true });
});

function call(action, params = {}, timeout = 20000) {
  return new Promise((resolve) => {
    const echo = `p${++seq}`;
    const timer = setTimeout(() => {
      pending.delete(echo);
      resolve({ ok: false, error: 'timeout' });
    }, timeout);
    pending.set(echo, (d) => {
      clearTimeout(timer);
      resolve({ ok: d.status === 'ok' || d.retcode === 0, data: d.data, error: d.message || d.wording });
    });
    ws.send(JSON.stringify({ action, params, echo }));
  });
}

const results = [];
async function probe(name, action, params, timeout) {
  const t0 = Date.now();
  const r = await call(action, params, timeout);
  const ms = Date.now() - t0;
  let summary;
  if (!r.ok) summary = `FAIL ${r.error}`;
  else {
    const d = r.data;
    if (Array.isArray(d)) summary = `array[${d.length}]` + (d.length ? ` keys=${Object.keys(d[0] ?? {}).length}` : '');
    else if (d && typeof d === 'object') {
      const ks = Object.keys(d);
      summary = `object{${ks.length}} ${ks.slice(0, 6).join(',')}`;
    } else summary = String(d);
  }
  results.push({ name, action, ms, ok: r.ok, summary });
  console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${String(ms).padStart(5)}ms  ${name.padEnd(26)} ${summary}`);
  return r;
}

await ready;
const g = GROUPS[0];

console.log('=== 元信息 ===');
await probe('getLoginInfo', 'get_login_info', {});
await probe('getStatus', 'get_status', {});
await probe('getVersionInfo', 'get_version_info', {});
await probe('canSendImage', 'can_send_image', {});
await probe('canSendRecord', 'can_send_record', {});

console.log('\n=== 社交资料 ===');
const f = await probe('getFriendList', 'get_friend_list', {});
await probe('getProfileLike', 'get_profile_like', {});
await probe('getRecentContact', 'get_recent_contact', { count: 5 });
await probe('getUnidirectionalFriendList', 'get_unidirectional_friend_list', {});
await probe('getDoubtFriendsAddRequest', 'get_doubt_friends_add_request', {});
// 陌生人资料需要真实 QQ 号：优先用好友列表第一个，否则用群主
let targetUser = null;
if (f.ok && Array.isArray(f.data) && f.data.length) targetUser = String(f.data[0].user_id);
else {
  const m = await call('get_group_member_list', { group_id: Number(g), no_cache: false }, 20000);
  if (m.ok && Array.isArray(m.data)) {
    const other = m.data.find((x) => String(x.user_id) !== SELF);
    if (other) targetUser = String(other.user_id);
  }
}
if (targetUser) {
  await probe('getStrangerInfo', 'get_stranger_info', { user_id: Number(targetUser), no_cache: false });
} else {
  console.log('SKIP getStrangerInfo（没找到可查的 QQ 号）');
}

console.log('\n=== 群数据 ===');
await probe('getGroupHonorInfo', 'get_group_honor_info', { group_id: Number(g), type: 'all' });
await probe('getGroupFileSystemInfo', 'get_group_file_system_info', { group_id: Number(g) });
await probe('getGroupAtAllRemain', 'get_group_at_all_remain', { group_id: Number(g) });
await probe('getGroupShutList', 'get_group_shut_list', { group_id: Number(g) });
await probe('getGroupInfoEx', 'get_group_info_ex', { group_id: Number(g) });

console.log('\n=== 消息操作（只读部分）===');
const hist = await probe('getGroupMsgHistory', 'get_group_msg_history', { group_id: Number(g), count: 3 });
await probe('getFriendMsgHistory', 'get_friend_msg_history', targetUser ? { user_id: Number(targetUser), count: 3 } : { user_id: Number(SELF), count: 3 });
// 展开合并转发：从历史里找 forward 段
let fwdId = null;
if (hist.ok && hist.data?.messages) {
  for (const m of hist.data.messages) {
    if (Array.isArray(m.message)) {
      const seg = m.message.find((s) => s.type === 'forward');
      if (seg?.data?.id) { fwdId = seg.data.id; break; }
    }
  }
}
if (fwdId) await probe('getForwardMsg', 'get_forward_msg', { id: fwdId });
else console.log('SKIP getForwardMsg（历史里没有合并转发消息）');

console.log('\n=== 媒体（需缓存，预期失败）===');
await probe('getRecord(假id)', 'get_record', { file: 'nonexistent.amr', out_format: 'mp3' }, 15000);
await probe('getImage(假id)', 'get_image', { file: 'nonexistent.image' }, 15000);
await probe('getCredentials', 'get_credentials', {});

// 对照组：确认这些 action 名真的存在（不存在的会报 unknown action）
console.log('\n=== 对照组（不支持的）===');
await probe('get_online_clients', 'get_online_clients', {});
await probe('get_group_notice(错名)', 'get_group_notice', { group_id: Number(g) });

console.log('\n=== 汇总 ===');
const okc = results.filter((r) => r.ok).length;
console.log(`可用 ${okc}/${results.length}`);
const slow = results.filter((r) => r.ok && r.ms > 1000).sort((a, b) => b.ms - a.ms);
if (slow.length) {
  console.log('慢调用（>1s，别放同步路径）：');
  for (const s of slow) console.log(`  ${s.ms}ms  ${s.name}`);
}
ws.close();
process.exit(0);
