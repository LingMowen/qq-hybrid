// 显式运行才连接真实协议端；假消息回复只写入本地，不向群发消息。
import { loadConfig } from '../src/core/config.ts';
const mod = await import('../plugins/self-check/index.mjs');
const { onebot } = loadConfig();
if (!onebot.token || onebot.token.startsWith('Bearer ')) throw new Error('请配置原始 OneBot token');
const ws = new WebSocket(onebot.url, { headers: { Authorization: `Bearer ${onebot.token}` } });
const pending = new Map(); let seq = 0;
let rejectReady;
let connectTimer;
const ready = new Promise((resolve, reject) => {
  rejectReady = reject;
  connectTimer = setTimeout(() => reject(new Error('连接超时')), 15000);
  ws.addEventListener('open', () => { clearTimeout(connectTimer); resolve(); }, { once: true });
});
function disconnect() {
  clearTimeout(connectTimer);
  rejectReady(new Error('连接结束'));
  for (const done of pending.values()) done({ status: 'failed' });
  pending.clear();
}
ws.addEventListener('error', disconnect);
ws.addEventListener('close', disconnect);
ws.addEventListener('message', ev => {
  let d; try { d = JSON.parse(String(ev.data)); } catch { return; }
  if (pending.has(d.echo)) { const done = pending.get(d.echo); pending.delete(d.echo); done(d); }
});
function act(action, params = {}, timeout = 20000) {
  return new Promise(resolve => {
    const echo = `s${++seq}`;
    const timer = setTimeout(() => { pending.delete(echo); resolve({ ok: false, data: null, error: 'timeout' }); }, timeout);
    pending.set(echo, d => { clearTimeout(timer); resolve({ ok: d.status === 'ok' || d.retcode === 0, data: d.data, error: '接口调用失败' }); });
    try { ws.send(JSON.stringify({ action, params, echo })); }
    catch { const done = pending.get(echo); pending.delete(echo); done({ status: 'failed' }); }
  });
}
const replies = [];
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  config: {},
  reply: async (_msg, text) => { replies.push(text); },
  getLoginInfo: async () => { const r = await act('get_login_info'); return r.ok ? { userId: String(r.data.user_id), nickname: r.data.nickname } : undefined; },
  getStatus: async () => { const r = await act('get_status'); return r.ok ? { online: r.data.online, good: r.data.good, uptimeSec: r.data.time } : undefined; },
  getVersionInfo: async () => { const r = await act('get_version_info'); return r.ok ? { appName: r.data.app_name, appVersion: r.data.app_version, protocolVersion: r.data.protocol_version } : undefined; },
  canSendImage: async () => { const r = await act('can_send_image'); return r.ok ? { ok: true, yes: Boolean(r.data?.yes) } : { ok: false }; },
  canSendRecord: async () => { const r = await act('can_send_record'); return r.ok ? { ok: true, yes: Boolean(r.data?.yes) } : { ok: false }; },
  getFriendList: async () => { const r = await act('get_friend_list'); return r.ok ? r.data : []; },
  getRecentContact: async (n = 10) => { const r = await act('get_recent_contact', { count: n }); return r.ok ? r.data : []; },
  getUnidirectionalFriendList: async () => { const r = await act('get_unidirectional_friend_list'); return r.ok ? r.data : []; },
  getDoubtFriendsAddRequest: async () => { const r = await act('get_doubt_friends_add_request'); return r.ok ? r.data : []; },
  getGroupInfo: async g => { const r = await act('get_group_info_ex', { group_id: Number(g) }); return r.ok ? r.data : undefined; },
  getGroupMemberList: async g => { const r = await act('get_group_member_list', { group_id: Number(g), no_cache: false }); return r.ok ? r.data : []; },
  getGroupHonorInfo: async g => { const r = await act('get_group_honor_info', { group_id: Number(g), type: 'all' }); return r.ok ? r.data : undefined; },
  getGroupFileSystemInfo: async g => { const r = await act('get_group_file_system_info', { group_id: Number(g) }); return r.ok ? r.data : undefined; },
  getGroupAtAllRemain: async g => { const r = await act('get_group_at_all_remain', { group_id: Number(g) }); return r.ok ? r.data : undefined; },
  getGroupShutList: async g => { const r = await act('get_group_shut_list', { group_id: Number(g) }); return r.ok ? r.data : []; },
  getGroupMsgHistory: async (g, n = 20) => { const r = await act('get_group_msg_history', { group_id: Number(g), count: n }); return r.ok ? r.data : { messages: [] }; },
  getPendingRequests: async g => {
    const r = await act('get_group_system_msg');
    const f = r.ok ? (r.data?.join_requests ?? []).filter(j => String(j.group_id) === String(g)) : [];
    return { requests: f.map(j => ({ userId: String(j.invitor_uin ?? j.requester_uin ?? ''), flag: j.flag, comment: j.message, checked: j.checked, actionable: Boolean(j.flag), subType: 'add' })), invitedRequests: [] };
  },
  getGroupNotice: async g => { const r = await act('_get_group_notice', { group_id: Number(g) }); return r.ok ? r.data : []; },
  getCredentials: async () => { const r = await act('get_credentials'); return r.ok ? { cookies: r.data?.cookies, token: r.data?.token, csrfToken: r.data?.csrf_token } : undefined; },
};
try {
  await ready;
  const msg = { kind: 'group', groupId: '1106748379', userId: '778741648', nickname: '凌墨问', role: 'owner', text: '自检' };
  await mod.plugin_init(ctx);
  const handled = await mod.plugin_onmessage(ctx, msg);
  console.log('插件返回值:', handled);
  console.log('回复条数:', replies.length);
  for (const r of replies) console.log(r);
} catch {
  console.error('self-check 模拟失败');
  process.exitCode = 1;
} finally { disconnect(); ws.close(); }
