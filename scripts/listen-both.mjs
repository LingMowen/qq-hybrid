// 双路监听：OneBot(3001) + 官方 WS，打印所有群消息与事件
//
// 凭据只从 .env 读，不在脚本里写死。
import { readFileSync } from 'node:fs';

/** 从项目根 .env 读一个键的原始值；读不到返回 undefined。 */
function readEnvKey(key) {
  let envText;
  try {
    envText = readFileSync(new URL('../.env', import.meta.url), 'utf8');
  } catch {
    return undefined;
  }
  const m = envText.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm'));
  return m ? m[1].trim().replace(/^["'](.*)["']$/, '$1').trim() : undefined;
}

/** 官方网关要求 "QQBot <token>"，token 本身若是裸值这里补齐，避免重复前缀。 */
function qqbotAuth(token) {
  return /^QQBot\s+/i.test(token) ? token : `QQBot ${token}`;
}

const OB_URL = readEnvKey('QQH_ONEBOT_URL') || 'ws://127.0.0.1:3001/';
const OB_TOKEN = readEnvKey('QQH_ONEBOT_TOKEN');
const APP_ID = readEnvKey('QQH_OFFICIAL_APP_ID');
const SECRET = readEnvKey('QQH_OFFICIAL_SECRET');
const INTENTS = Number(readEnvKey('QQH_OFFICIAL_INTENTS')) || ((1 << 25) | (1 << 26));
const DURATION_MS = Number(process.argv[2] || 120000);

if (!OB_TOKEN) {
  console.error('FAIL: .env 缺少 QQH_ONEBOT_TOKEN');
  process.exit(1);
}
if (/^Bearer\s+/i.test(OB_TOKEN)) {
  console.error('FAIL: .env 的 QQH_ONEBOT_TOKEN 不该带 "Bearer " 前缀（这里会自己拼）');
  process.exit(1);
}
const OFFICIAL_ENABLED = Boolean(APP_ID && SECRET);
if (!OFFICIAL_ENABLED) console.log('提示: .env 缺少 QQH_OFFICIAL_APP_ID/SECRET，官方路将跳过');

const ts = () => new Date().toISOString().slice(11, 19);
const log = (...a) => console.log(`[${ts()}]`, ...a);

let officialSeq = 0;

// ---------- OneBot ----------
function connectOneBot() {
  const ws = new WebSocket(OB_URL, { headers: { Authorization: `Bearer ${OB_TOKEN}` } });
  ws.addEventListener('open', () => log('ONE  ✓ 已连接'));
  ws.addEventListener('error', (e) => log('ONE  ✗ 错误 ' + (e.message || e.type)));
  ws.addEventListener('close', (ev) => log(`ONE  ✗ 断开 ${ev.code}`));
  ws.addEventListener('message', (ev) => {
    const s = typeof ev.data === 'string' ? ev.data : String(ev.data);
    let p;
    try { p = JSON.parse(s); } catch { return; }

    if (p.post_type === 'message' && p.message_type === 'group') {
      const text = Array.isArray(p.message)
        ? p.message.map((m) => (m.type === 'text' ? m.data.text : `<${m.type}>`)).join('')
        : String(p.message);
      log(`ONE  📩 group=${p.group_id} "${p.group_name || ''}" user=${p.user_id} self=${p.self_id}`);
      log(`       内容: ${text.slice(0, 120)}`);
    } else if (p.post_type === 'notice') {
      log(`ONE  🔔 notice/${p.notice_type} group=${p.group_id || '-'} user=${p.user_id || '-'}`);
    } else if (p.post_type === 'meta_event' && p.meta_event_type === 'lifecycle') {
      log(`ONE  ♻ lifecycle/${p.sub_type} self=${p.self_id}`);
    }
  });
  return ws;
}

// ---------- 官方 ----------
async function connectOfficial() {
  if (!OFFICIAL_ENABLED) return null;
  const tok = await (await fetch('https://api.bot.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: APP_ID, clientSecret: SECRET }),
  })).json();
  if (!tok.access_token) { log('OFF  ✗ 取 token 失败 ' + JSON.stringify(tok).slice(0, 200)); return null; }

  const gw = await (await fetch('https://api.bot.qq.com/gateway', {
    headers: { Authorization: qqbotAuth(tok.access_token) },
  })).json();
  if (!gw.url) { log('OFF  ✗ 取网关失败 ' + JSON.stringify(gw).slice(0, 200)); return null; }

  const ws = new WebSocket(gw.url);
  ws.addEventListener('open', () => log('OFF  ✓ WS 已连接'));
  ws.addEventListener('error', (e) => log('OFF  ✗ 错误 ' + (e.message || e.type)));
  ws.addEventListener('close', (ev) => log(`OFF  ✗ 断开 ${ev.code}`));

  ws.addEventListener('message', (ev) => {
    const s = typeof ev.data === 'string' ? ev.data : String(ev.data);
    let p;
    try { p = JSON.parse(s); } catch { return; }

    if (p.op === 10) {
      const hb = p.d?.heartbeat_interval || 41250;
      log(`OFF  Hello hb=${hb}`);
      ws.send(JSON.stringify({
        op: 2,
        d: { token: qqbotAuth(tok.access_token), intents: INTENTS, shard: [0, 1] },
      }));
      if (ws.__iv) clearInterval(ws.__iv);
      ws.__iv = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ op: 1, d: officialSeq })); }, hb);
      ws.__iv.unref?.();
      return;
    }

    if (p.op === 0) {
      officialSeq = p.s || officialSeq;
      if (p.t === 'READY') {
        log(`OFF  ✓ READY bot=${p.d?.user?.username}`);
        return;
      }
      log(`OFF  🔔 事件 t=${p.t} seq=${p.s}`);
      log('       ' + JSON.stringify(p.d).slice(0, 700));
      return;
    }

    if (p.op === 9) log('OFF  ✗ OP9 intents 无效');
    else if (p.op === 7) log('OFF  ↻ OP7 要求重连');
  });

  return ws;
}

const ob = connectOneBot();
const offPromise = connectOfficial();

log(`开始监听 ${DURATION_MS / 1000} 秒…`);

setTimeout(async () => {
  log('=== 监听结束 ===');
  try { ob?.close(); } catch {}
  try { const o = await offPromise; o?.close(); } catch {}
  process.exit(0);
}, DURATION_MS);
