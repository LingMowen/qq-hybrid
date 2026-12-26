/**
 * 往新群发一条「请群主开权限」的指引。
 *
 * 为什么不是按钮：
 *   官方 v2 只有频道版的权限授权接口 `POST /guilds/{guild_id}/api_permission/demand`，
 *   群聊侧没有对应端点（`server-inter/group/api_permissions/` 请求回来是 SPA 兜底页）。
 *   OlivOS 的 QQGroupAuthorize 插件试过发回调按钮，作者最后把调用注释掉了、改为发说明图，
 *   因为点了也不会真的授予权限——群主必须自己在手机 QQ 的机器人资料页里改。
 *
 * 为什么要 mapping 桩：
 *   这个群只有 openid（GROUP_ADD_ROBOT 带过来的），还没有 QQ 群号，
 *   data/group-links.json 里没有它的记录，OfficialSender 会拒绝发送。
 */
import { readFileSync } from 'node:fs';

import { TokenManager } from '../src/core/token.ts';
import { OfficialSender } from '../src/send/official.ts';
import { initLog } from '../src/core/log.ts';

initLog({ level: 'info' });

/** 新群的 group_openid，来自 15:05:25 的 GROUP_ADD_ROBOT 事件。 */
const OPENID = '62BA100348E52A202C00D53F15F93510';

/** 只用来给 limiter 记账的占位群号。 */
const FAKE_GID = 'group-openid-' + OPENID.slice(0, 8);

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

const APP_ID = readEnvKey('QQH_OFFICIAL_APP_ID');
const SECRET = readEnvKey('QQH_OFFICIAL_SECRET');
if (!APP_ID || !SECRET) {
  console.error('FAIL: .env 缺少 QQH_OFFICIAL_APP_ID 或 QQH_OFFICIAL_SECRET');
  process.exit(1);
}

const mapping = {
  byGroupId: () => ({
    groupId: FAKE_GID,
    group_openid: OPENID,
    capability: 'L1',
    source: 'manual',
    confidence: 'low',
  }),
  byOpenid: () => undefined,
};

const sender = new OfficialSender({ tokens: new TokenManager(APP_ID, SECRET), mapping });

const info = await sender.getGroupInfoByOpenid(OPENID);
console.log(`[群信息] ${info ? JSON.stringify(info) : '(取不到，openid 可能无效)'}`);

const md = [
  '## 机器人还看不到群里的消息',
  '',
  '现在我只能收到 **@我** 的消息。要收全群消息，需要群主做一次授权。',
  '',
  '**仅群主可设置，手机 QQ 9.2.90 以上，电脑端没有这个入口。**',
  '',
  '1. 群成员列表里找到我，点开我的资料页',
  '2. 右上角齿轮',
  '3. 消息范围选 **获取群内全部消息**',
  '4. 打开 **机器人主动在群聊内发言**',
  '5. 点 **同意授权**',
  '',
  '授权完成后我就能看到全群消息了。',
].join('\n');

const t0 = Date.now();
const res = await sender.sendGroupMarkdown(FAKE_GID, md);
console.log(`[发送] ${Date.now() - t0}ms ok=${res.ok}${res.messageId ? ` id=${res.messageId}` : ''}`);
if (!res.ok) console.error(`[失败] ${res.error}`);
