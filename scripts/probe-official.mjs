// 官方机器人 WS 连通性测试：token → gateway → identify → READY
//
// appId / clientSecret 只从 .env 读，不在脚本里写死。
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

const APP_ID = readEnvKey('QQH_OFFICIAL_APP_ID');
const SECRET = readEnvKey('QQH_OFFICIAL_SECRET');
if (!APP_ID || !SECRET) {
  console.error('FAIL: .env 缺少 QQH_OFFICIAL_APP_ID 或 QQH_OFFICIAL_SECRET');
  process.exit(1);
}

// GROUP_AND_C2C_EVENT | INTERACTION，允许被 .env 覆盖。
const INTENTS = Number(readEnvKey('QQH_OFFICIAL_INTENTS')) || ((1 << 25) | (1 << 26));

const log = (...a) => console.log(...a);

async function main() {
  log('=== 步骤 1：换取 access_token ===');
  const tokRes = await fetch('https://api.bot.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: APP_ID, clientSecret: SECRET }),
  });
  const tokText = await tokRes.text();
  log(`HTTP ${tokRes.status}`);
  let tok;
  try {
    tok = JSON.parse(tokText);
  } catch {
    log('响应不是 JSON：' + tokText.slice(0, 300));
    process.exit(1);
  }
  if (!tok.access_token) {
    log('未拿到 access_token，响应：' + tokText.slice(0, 400));
    process.exit(1);
  }
  log(`access_token 前 8 位: ${String(tok.access_token).slice(0, 8)}…`);
  log(`expires_in: ${tok.expires_in}`);

  log('\n=== 步骤 2：获取 WebSocket 网关 ===');
  const gwRes = await fetch('https://api.bot.qq.com/gateway', {
    headers: { Authorization: qqbotAuth(tok.access_token) },
  });
  const gwText = await gwRes.text();
  log(`HTTP ${gwRes.status}`);
  let gw;
  try {
    gw = JSON.parse(gwText);
  } catch {
    log('响应不是 JSON：' + gwText.slice(0, 300));
    process.exit(1);
  }
  if (!gw.url) {
    log('未拿到网关地址，响应：' + gwText.slice(0, 400));
    process.exit(1);
  }
  log(`网关: ${gw.url}`);

  log('\n=== 步骤 3：连接 WebSocket ===');
  const ws = new WebSocket(gw.url);
  let identified = false;

  const timer = setTimeout(() => {
    log('\n[超时] 15 秒内未完成握手，退出');
    try { ws.close(); } catch {}
    process.exit(1);
  }, 15000);

  ws.addEventListener('open', () => log('WS 已建立'));

  ws.addEventListener('message', (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
    let pkt;
    try {
      pkt = JSON.parse(raw);
    } catch {
      log('  非 JSON 帧: ' + raw.slice(0, 200));
      return;
    }

    if (pkt.op === 10) {
      const hb = pkt.d?.heartbeat_interval;
      log(`收到 OP 10 Hello，heartbeat_interval = ${hb} ms`);

      log('\n=== 步骤 4：发送 OP 2 Identify ===');
      log(`intents = ${INTENTS} (GROUP_AND_C2C_EVENT|INTERACTION)`);
      ws.send(JSON.stringify({
        op: 2,
        d: {
          token: qqbotAuth(tok.access_token),
          intents: INTENTS,
          shard: [0, 1],
        },
      }));
      identified = true;

      // 心跳
      if (hb) {
        const iv = setInterval(() => {
          if (ws.readyState === 1) ws.send(JSON.stringify({ op: 1, d: 0 }));
        }, hb);
        iv.unref?.();
      }
      return;
    }

    if (pkt.op === 0) {
      log(`\n✓✓✓ 收到 OP 0 事件：t=${pkt.t}`);
      log('  内容: ' + JSON.stringify(pkt.d).slice(0, 600));
      if (pkt.t === 'READY') {
        log('\n=== 连接成功 ===');
        log(`bot: ${pkt.d?.user?.username} (id=${pkt.d?.user?.id})`);
        log(`session_id: ${pkt.d?.session_id}`);
        log(`shard: ${JSON.stringify(pkt.d?.shard)}`);
        clearTimeout(timer);
        setTimeout(() => {
          try { ws.close(); } catch {}
          process.exit(0);
        }, 800);
      }
      return;
    }

    if (pkt.op === 9) {
      log('\n[OP 9] intents 无效或权限不足！');
      log('  原始: ' + raw.slice(0, 300));
      clearTimeout(timer);
      try { ws.close(); } catch {}
      process.exit(1);
    }

    if (pkt.op === 7) {
      log('[OP 7] 服务端要求重连');
      return;
    }

    log(`[OP ${pkt.op}] ` + raw.slice(0, 200));
  });

  ws.addEventListener('error', (e) => {
    log('WS 错误: ' + (e.message || e.type));
  });

  ws.addEventListener('close', (ev) => {
    log(`WS 关闭 code=${ev.code} reason=${String(ev.reason || '').slice(0, 200)}`);
    if (!identified) {
      clearTimeout(timer);
      process.exit(1);
    }
  });
}

main().catch((e) => {
  log('异常: ' + (e?.stack || e));
  process.exit(1);
});
