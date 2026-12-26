/**
 * 用个人号（OneBot）在群里发"权限设置指引"。
 *
 * 为什么走个人号：官方机器人通道在这个群是 40034105（主动消息无权限），
 * 只有被动回复能发。个人号没有"机器人主动发言"这个开关，是眼下唯一能主动触达的路。
 *
 * 用法：
 *   node scripts/send-guide-via-onebot.mjs            # 只列群，不发
 *   node scripts/send-guide-via-onebot.mjs --send     # 找到目标群就发
 *   node scripts/send-guide-via-onebot.mjs --send --group 123456789
 *
 * 找不到群不会瞎发：个人号不在那个群里时，任何"猜一个群号"的做法都会发错群。
 */

import { readFileSync } from 'node:fs';

const ENV_PATH = new URL('../.env', import.meta.url);

function readEnv(key) {
  try {
    const text = readFileSync(ENV_PATH, 'utf8');
    const m = text.match(new RegExp(`^${key}=(.+)$`, 'm'));
    if (!m) return '';
    return m[1].trim().replace(/^["'](.*)["']$/, '$1');
  } catch {
    return '';
  }
}

/** NapCat 的 OneBot WS。.env 里那个是框架自己监听的端口，别混用。 */
const ONEBOT_WS = process.env.ONEBOT_WS || 'ws://127.0.0.1:6700/ws';
const TOKEN = readEnv('QQH_ONEBOT_TOKEN');
const SELF_ID = readEnv('QQH_ONEBOT_SELF_ID');

const argv = process.argv.slice(2);
const DO_SEND = argv.includes('--send');
const FIXED_GROUP = (() => {
  const i = argv.indexOf('--group');
  return i >= 0 ? String(argv[i + 1] ?? '').trim() : '';
})();

/** 目标群名特征。官方侧查到的群名是「DSH-GO!!!!!!!!!!!!!!（14）」。 */
const NAME_HINTS = ['DSH-GO', 'DSH GO', 'DSHGO'];

const GUIDE = [
  '【机器人需要群主开两个开关】',
  '',
  '开了之后我才能看到群消息、才能主动说话。现在是"只能说、不能听"的状态。',
  '',
  '入口只有手机 QQ 9.2.90 以上有，电脑端没有：',
  '1. 群成员列表里找到我 → 点开我的资料页',
  '2. 右上角齿轮 → 消息范围选「获取群内全部消息」',
  '3. 打开「机器人主动在群聊内发言」',
  '4. 点「同意授权」',
  '',
  '弄完在群里随便说句话，我这边会立刻收到。',
].join('\n');

/**
 * 连上 WS 后按 echo 收结果。
 * OneBot 正连只保证顺序回，不保证 action 与响应一一配对，所以必须靠 echo 分辨。
 */
function withOneBot(fn) {
  return new Promise((resolve, reject) => {
    const opts = TOKEN ? { headers: { Authorization: `Bearer ${TOKEN}` } } : undefined;
    const ws = new WebSocket(ONEBOT_WS, opts);
    const pending = new Map();
    let seq = 0;

    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('OneBot 超时（15 秒没完成）。NapCat 可能还没恢复。'));
    }, 15000);

    const done = (v) => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(v);
    };
    const fail = (e) => {
      clearTimeout(timer);
      try { ws.close(); } catch {}
      reject(e);
    };

    function call(action, params = {}) {
      return new Promise((res, rej) => {
        const echo = `c${++seq}`;
        pending.set(echo, { res, rej });
        ws.send(JSON.stringify({ action, params, echo }));
      });
    }

    ws.addEventListener('open', () => {
      // 有些实现不认 echo 之外的关联，先握手一次登录信息，拿到就说明通了
      call('get_login_info')
        .then((info) => fn(call, info))
        .then(done)
        .catch(fail);
    });

    ws.addEventListener('message', (ev) => {
      let data;
      try { data = JSON.parse(String(ev.data)); } catch { return; }
      if (!data?.echo) return;
      const slot = pending.get(data.echo);
      if (!slot) return;
      pending.delete(data.echo);
      if (data.status === 'ok' || data.retcode === 0) slot.res(data.data ?? data);
      else slot.rej(new Error(`${data.status ?? 'failed'} retcode=${data.retcode} ${data.wording ?? data.message ?? ''}`.trim()));
    });

    ws.addEventListener('error', () => fail(new Error(`连不上 ${ONEBOT_WS}`)));
  });
}

withOneBot(async (call, info) => {
  console.log(`[登录] ${info?.user_id ?? SELF_ID}  ${info?.nickname ?? ''}`);

  const groups = await call('get_group_list', {});
  const list = Array.isArray(groups) ? groups : [];
  console.log(`[群数] ${list.length}`);

  if (list.length === 0) {
    console.log('个人号一个群都没有——NapCat 那边可能还没恢复登录，或账号被踢。19:00 之后再试。');
    return;
  }

  for (const g of list) console.log(`  ${g.group_id}  ${g.group_name}`);

  let target = null;
  if (FIXED_GROUP) {
    target = list.find((g) => String(g.group_id) === FIXED_GROUP) ?? null;
    if (!target) {
      console.log(`\n[停止] 个人号不在群 ${FIXED_GROUP} 里，不发。`);
      return;
    }
  } else {
    target = list.find((g) => NAME_HINTS.some((h) => String(g.group_name ?? '').toUpperCase().includes(h.toUpperCase()))) ?? null;
  }

  if (!target) {
    console.log('\n[停止] 上面这些群里没有名字像「DSH-GO」的。');
    console.log('      个人号可能没被邀请进新群；确认后可以带 --group <群号> 手动指定。');
    return;
  }

  console.log(`\n[目标] ${target.group_id}  ${target.group_name}`);

  if (!DO_SEND) {
    console.log('\n[预览] 没加 --send，只显示要发的内容：\n');
    console.log(GUIDE);
    return;
  }

  const r = await call('send_group_msg', { group_id: target.group_id, message: GUIDE });
  console.log(`\n[已发送] message_id=${r?.message_id ?? '(无)'}`);
  console.log(GUIDE);
}).catch((e) => {
  console.error(`[失败] ${e?.message ?? e}`);
  process.exitCode = 1;
});
