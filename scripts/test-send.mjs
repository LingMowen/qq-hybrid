/**
 * 发送测试：用已经学到的映射，把「群号」翻成 openid 发一条真消息。
 *
 * 这一步验证的是框架的最终目的：业务层只说群号，发送层自己查 openid。
 *
 * 用法：node --experimental-strip-types --no-warnings scripts/test-send.mjs [群号] [文字]
 */

import { loadConfig } from '../src/core/config.ts';
import { TokenManager } from '../src/core/token.ts';
import { MappingStore } from '../src/route/mapping.ts';
import { OfficialSender } from '../src/send/official.ts';

const groupId = process.argv[2] ?? '1106748379';
const text = process.argv[3] ?? `框架发送测试 ${new Date().toLocaleTimeString('zh-CN')}`;

const cfg = loadConfig();

const tokens = new TokenManager(cfg.official.appId, cfg.official.clientSecret);
const mapping = new MappingStore({
  file: cfg.mapping.file,
  windowMs: cfg.mapping.pairWindowMs,
  queueSize: cfg.mapping.queueSize,
});
const sender = new OfficialSender({ tokens, mapping });

console.log('已知映射：', mapping.all().map((g) => `${g.group_id} → ${g.group_openid} (${g.capability})`));

const link = mapping.byGroupId(groupId);
if (!link) {
  console.error(`✗ 没有群 ${groupId} 的映射，发不出去。先让这个群收到一条消息，两路看到就会自动学会。`);
  process.exit(1);
}

console.log(`用群号 ${groupId} 发送，框架自动查出 openid=${link.group_openid}，档位=${link.capability}`);
console.log('内容：', text);

const result = await sender.sendGroup(groupId, text);
console.log('发送结果：', JSON.stringify(result, null, 2));
