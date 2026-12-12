// 验证 send_group_msg / send_private_msg / delete_msg 这几个写 action 真能用。
// 注意：会真的往群里发两条消息，测完立刻撤回。
const TOKEN = 'LC3s-ggU8AdWBLu66OZNkUtmsTfzGLdfTs6tJyOgckg';
const GROUP = 1106748379;

const ws = new WebSocket(`ws://127.0.0.1:3001/?access_token=${TOKEN}`);
const pending = new Map(); let seq = 0;
ws.addEventListener('message', (ev) => {
  let d; try { d = JSON.parse(String(ev.data)); } catch { return; }
  if (d.echo && pending.has(d.echo)) { pending.get(d.echo)(d); pending.delete(d.echo); }
});
function act(action, params = {}, timeout = 20000) {
  return new Promise((resolve) => {
    const echo = `w${++seq}`;
    const t = setTimeout(() => { pending.delete(echo); resolve({ ok: false, error: 'timeout' }); }, timeout);
    pending.set(echo, (d) => {
      clearTimeout(t);
      resolve({ ok: d.status === 'ok' || d.retcode === 0, data: d.data, error: d.message || d.wording });
    });
    ws.send(JSON.stringify({ action, params, echo }));
  });
}
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

console.log('=== send_group_msg（字符串）===');
const s1 = await act('send_group_msg', { group_id: GROUP, message: '【发送链路自测 1/2】这条用来确认 OneBot 发送可用，随后撤回' });
console.log('  ok=%s message_id=%s error=%s', s1.ok, s1.data?.message_id, s1.error ?? '-');

console.log('=== send_group_msg（消息段数组）===');
const s2 = await act('send_group_msg', {
  group_id: GROUP,
  message: [{ type: 'text', data: { text: '【发送链路自测 2/2】消息段数组形式，随后撤回' } }],
});
console.log('  ok=%s message_id=%s error=%s', s2.ok, s2.data?.message_id, s2.error ?? '-');

console.log('=== delete_msg 撤回 ===');
for (const [label, r] of [['第一条', s1], ['第二条', s2]]) {
  const id = r.data?.message_id;
  if (!id) { console.log(`  ${label}: 没有 message_id，跳过`); continue; }
  const d = await act('delete_msg', { message_id: id });
  console.log(`  ${label} ${id}: ok=${d.ok} ${d.error ?? ''}`);
}

console.log('=== send_private_msg（给自己）===');
const p1 = await act('send_private_msg', { user_id: 3444282004, message: '【发送链路自测】私聊通道，收到说明可用' });
console.log('  ok=%s message_id=%s error=%s', p1.ok, p1.data?.message_id, p1.error ?? '-');

ws.close(); process.exit(0);
