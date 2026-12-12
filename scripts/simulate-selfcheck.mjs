// 用真实协议端 + 假消息驱动 self-check 插件：验证它能跑完并产出报告，不往群里发消息。
const mod = await import('file:///E:/编程/zibiapp/qq-hybrid/plugins/self-check/index.mjs');

const TOKEN = 'LC3s-ggU8AdWBLu66OZNkUtmsTfzGLdfTs6tJyOgckg';
const ws = new WebSocket(`ws://127.0.0.1:3001/?access_token=${TOKEN}`);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

const pending = new Map(); let seq = 0;
ws.addEventListener('message', (ev) => {
  let d; try { d = JSON.parse(String(ev.data)); } catch { return; }
  if (d.echo && pending.has(d.echo)) { pending.get(d.echo)(d); pending.delete(d.echo); }
});
function act(action, params = {}, timeout = 20000) {
  return new Promise((resolve) => {
    const echo = `s${++seq}`;
    const t = setTimeout(() => { pending.delete(echo); resolve({ ok: false, data: null, error: 'timeout' }); }, timeout);
    pending.set(echo, (d) => {
      clearTimeout(t);
      resolve({ ok: d.status === 'ok' || d.retcode === 0, data: d.data, error: d.message });
    });
    ws.send(JSON.stringify({ action, params, echo }));
  });
}

const replies = [];
const ctx = {
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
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

  getGroupInfo: async (g) => { const r = await act('get_group_info_ex', { group_id: Number(g) }); return r.ok ? r.data : undefined; },
  getGroupMemberList: async (g) => { const r = await act('get_group_member_list', { group_id: Number(g), no_cache: false }); return r.ok ? r.data : []; },
  getGroupHonorInfo: async (g) => { const r = await act('get_group_honor_info', { group_id: Number(g), type: 'all' }); return r.ok ? r.data : undefined; },
  getGroupFileSystemInfo: async (g) => { const r = await act('get_group_file_system_info', { group_id: Number(g) }); return r.ok ? r.data : undefined; },
  getGroupAtAllRemain: async (g) => { const r = await act('get_group_at_all_remain', { group_id: Number(g) }); return r.ok ? r.data : undefined; },
  getGroupShutList: async (g) => { const r = await act('get_group_shut_list', { group_id: Number(g) }); return r.ok ? r.data : []; },

  getGroupMsgHistory: async (g, n = 20) => { const r = await act('get_group_msg_history', { group_id: Number(g), count: n }); return r.ok ? r.data : { messages: [] }; },
  getPendingRequests: async (g) => {
    const r = await act('get_group_system_msg');
    if (!r.ok) return { requests: [], invitedRequests: [] };
    const f = (r.data?.join_requests ?? []).filter((j) => String(j.group_id) === String(g));
    return {
      requests: f.map((j) => ({
        userId: String(j.invitor_uin ?? j.requester_uin ?? ''),
        flag: j.flag,
        comment: j.message,
        checked: j.checked,
        actionable: Boolean(j.flag),
        subType: 'add',
      })),
      invitedRequests: [],
    };
  },
  getGroupNotice: async (g) => { const r = await act('_get_group_notice', { group_id: Number(g) }); return r.ok ? r.data : []; },

  getCredentials: async () => {
    const r = await act('get_credentials');
    return r.ok ? { cookies: r.data?.cookies, token: r.data?.token, csrfToken: r.data?.csrf_token } : undefined;
  },
};

const msg = { kind: 'group', groupId: '1106748379', userId: '778741648', nickname: '凌墨问', role: 'owner', text: '自检' };

await mod.plugin_init(ctx);
const handled = await mod.plugin_onmessage(ctx, msg);

console.log('插件返回值:', handled);
console.log('回复条数:', replies.length);
for (const r of replies) {
  console.log('---');
  console.log(r);
}
ws.close(); process.exit(0);
