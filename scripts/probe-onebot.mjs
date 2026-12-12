// 最小 OneBot WS 连通性测试：连 ws://127.0.0.1:3001/
//
// token 只从 .env 读取原始值，Authorization 头在这里才拼。
// 别把带 "Bearer " 的整串存进 .env：这里会再补一次，
// 结果变成 "Bearer Bearer xxx"，握手直接被拒。
import { readFileSync } from 'node:fs';

function readEnvKey(key) {
  let envText;
  try {
    envText = readFileSync(new URL('../.env', import.meta.url), 'utf8');
  } catch {
    return undefined;
  }
  const m = envText.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm'));
  if (!m) return undefined;
  // 去掉可能存在的行内注释与包裹引号
  return m[1].trim().replace(/^["'](.*)["']$/, '$1').trim();
}

const URL_ = readEnvKey('QQH_ONEBOT_URL') || 'ws://127.0.0.1:3001/';
const TOKEN = readEnvKey('QQH_ONEBOT_TOKEN');

if (!TOKEN) {
  console.error('FAIL: .env 里没有 QQH_ONEBOT_TOKEN');
  process.exit(1);
}
if (/^Bearer\s+/i.test(TOKEN)) {
  console.error('FAIL: .env 的 QQH_ONEBOT_TOKEN 不该带 "Bearer " 前缀（这里会自己拼）');
  process.exit(1);
}

const ws = new WebSocket(URL_, {
  headers: { Authorization: `Bearer ${TOKEN}` },
});

const timer = setTimeout(() => {
  console.log('TIMEOUT: 10 秒内没有收到任何数据');
  process.exit(1);
}, 10000);

ws.addEventListener('open', () => {
  console.log('OPEN: WS 已连接');
  // 发一次 get_login_info
  ws.send(JSON.stringify({ action: 'get_login_info', params: {}, echo: 'probe-1' }));
  // 再发一次 get_status
  ws.send(JSON.stringify({ action: 'get_status', params: {}, echo: 'probe-2' }));
});

ws.addEventListener('message', (ev) => {
  const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
  console.log('RECV:', raw.slice(0, 400));
  try {
    const j = JSON.parse(raw);
    if (j.echo === 'probe-1' || j.echo === 'probe-2') {
      console.log('>> 这可能是最后一次探测响应');
    }
  } catch {}
});

ws.addEventListener('error', (e) => {
  console.log('ERROR:', e.message || e.type || String(e));
});

ws.addEventListener('close', (ev) => {
  console.log(`CLOSE: code=${ev.code} reason=${ev.reason}`);
  clearTimeout(timer);
  process.exit(0);
});

setTimeout(() => {
  console.log('--- 5 秒后主动关闭 ---');
  ws.close();
}, 5000);
