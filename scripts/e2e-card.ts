/**
 * 端到端验证：渲染卡片 → 官方分片上传 → 发图到群。
 *
 * 这个脚本存在的意义：`uploadGroupMediaLocal`（四步分片）和 `sendGroupImage`
 * 只在插件路径里跑过，插件路径外面还包了一层 ctx。这里绕过插件直接用
 * `OfficialSender`，等于单独验一次「框架自身的发图链路」。
 *
 * 用法：node --experimental-strip-types --no-warnings scripts/e2e-card.ts [群号]
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

import { loadConfig } from '../src/core/config.ts';
import { initLog, log } from '../src/core/log.ts';
import { TokenManager } from '../src/core/token.ts';
import { MappingStore } from '../src/route/mapping.ts';
import { OfficialSender } from '../src/send/official.ts';
import { renderReleaseCard } from '../src/render/cards.ts';
import { renderHtmlToPng } from '../src/render/chrome.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const groupId = process.argv[2] ?? '1106748379';

const cfg = loadConfig(join(root, 'config.json'));
initLog(cfg.log);

const mapping = new MappingStore({
  file: cfg.mapping.file,
  windowMs: cfg.mapping.pairWindowMs,
  queueSize: cfg.mapping.queueSize,
});
const tokens = new TokenManager(cfg.official.appId, cfg.official.clientSecret);
const sender = new OfficialSender({ tokens, mapping });

const link = mapping.byGroupId(groupId);
if (!link) {
  console.error(`群 ${groupId} 没有映射，发不出去（框架底线：绝不猜 openid）`);
  process.exit(1);
}
console.log(`群 ${groupId} → openid ${link.group_openid}（能力 ${link.capability}）`);

const started = Date.now();
const mark = (label: string) => console.log(`  [${Date.now() - started}ms] ${label}`);

// ① 渲染
const notes = `## 本次更新

- 版本监控改为发送图片卡片，不再发一大段文字
- 本地文件走官方分片上传四步（prepare → PUT → part_finish → files）
- 资产页拉取预算从 6 秒调整为 15 秒

## 关于这次改动

之前详情是纯文本，几十行更新日志挤在聊天气泡里，手机上看要滑很久。
现在改成一张长图：标题、版本号、正文分节、页脚页码都在图里，图文一致，
转发出去也不会因为平台折行而错位。

图片由框架内置的无头 Chrome 渲染，插件只提供 markdown。`;
const html = renderReleaseCard(
  {
    version: 'v1.8.2',
    title: 'DSH Go 1.8.2',
    publishedAt: '2026-12-11 01:43',
    notes,
  },
  { index: 1, total: 1 }
);
mkdirSync(join(root, 'tmp'), { recursive: true });
const outPng = join(root, 'tmp', 'e2e-card.png');
const png = await renderHtmlToPng(html, outPng);
if (!png) {
  console.error('渲染失败');
  process.exit(1);
}
mark(`渲染完成 ${png.byteLength} 字节 → ${outPng}`);

// ② 上传 + 发送（`sendGroupMediaLocal` 是一体化的：内部先分片上传再发 msg_type=7）
const res = await sender.sendGroupMediaLocal(groupId, png, 'DSH-Go-v1.8.2.png', 1);
mark(`发送结果 ${JSON.stringify(res)}`);
if (!res.ok) process.exit(1);

console.log(`\n总耗时 ${Date.now() - started}ms`);
log.core.info(`e2e-card 完成：群 ${groupId}`);
