/**
 * 往测试群发一条「富文本 + 全部交互组件」的消息。
 *
 * 走框架真实的 OfficialSender，不手搓 fetch——这样发得出去就说明框架本身
 * 也能发这种形态（`sendGroupMarkdown` 原先没有 keyboard 参数，已补）。
 *
 * 官方约束（决定为什么只能是这个形态）：
 *   - `msg_type` 单选：0 文本 / 2 Markdown / 7 富媒体 / 8 图文卡片。
 *   - `msg_type=2` 时 `content`/`ark` 必须为空，但 `keyboard` 照旧生效。
 *   - 所以「富文本 + 按钮」= msg_type 2 + keyboard；图文卡片与 Markdown 互斥。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { TokenManager } from '../src/core/token.ts';
import { MappingStore } from '../src/route/mapping.ts';
import { OfficialSender } from '../src/send/official.ts';
import { initLog } from '../src/core/log.ts';

initLog({ level: 'info' });

/** 测试群「2」。 */
const GROUP_ID = '1106748379';

/** 读 .env 的一个键；读不到返回 undefined。 */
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

/**
 * Markdown 正文。
 *
 * 刻意把官方文档里列出的元素都用上：标题 / 加粗 / 斜体 / 行内代码 / 链接 /
 * 引用 / 有序列表 / 无序列表 / 分割线 / 指令芯片。哪些真能渲染出来，
 * 看群里那条消息的样子就知道。
 */
const markdown = [
  '# 富文本渲染校验 v2',
  '',
  '上一版把分割线写成 `---`，官方文档写的是 `***`，这次逐项对照支持列表。',
  '',
  '**加粗** / __下划线加粗__ / *星号斜体* / _下划线斜体_ / ***加粗斜体*** / ~~删除线~~',
  '',
  '链接两种写法：[文字链接](https://bot.q.qq.com/wiki/) 与裸链接 <https://doc.qq.com>',
  '',
  '> 引用第一行',
  '> 引用第二行',
  '',
  '1. 有序列表第一项',
  '2. 有序列表第二项',
  '    - 嵌套无序（前面 4 个空格）',
  '    - 嵌套第二项',
  '',
  '- 无序列表 A',
  '- 无序列表 B',
  '',
  '***',
  '',
  '图片（带尺寸）：',
  '',
  '![QQ头像 #120px #120px](https://q1.qlogo.cn/g?b=qq&nk=10001&s=640)',
  '',
  '下一行是指令芯片，渲染成可点的胶囊才算生效：',
  '',
  '<qqbot-cmd-input text="/帮助" reference="false"/>',
  '',
  '结束。',
].join('\n');

/** 每个按钮都必须有 `unsupport_tips`，客户端不支持时拿它当提示。 */
const tips = '当前客户端版本不支持这个按钮';

/**
 * 键盘。`rows` 每行最多 5 个按钮。
 *
 * 这一组把各个正交维度都覆盖到：
 *   action.type  0 跳转 / 1 回调（推 INTERACTION_CREATE）/ 2 指令
 *   style        0 灰线框 / 1 蓝线框 / 3 白底红字 / 4 蓝底白字
 *   permission   1 管理员 / 2 所有人 / 0 指定用户
 *   附加          modal 弹窗确认、group_id 同组互斥、visited_label 已点击文案
 */
const keyboard = {
  content: {
    rows: [
      {
        buttons: [
          {
            id: 'btn_link',
            render_data: { label: '打开文档', visited_label: '已打开', style: 1 },
            action: {
              type: 0,
              data: 'https://bot.q.qq.com/wiki/',
              permission: { type: 2 },
              unsupport_tips: tips,
            },
          },
          {
            id: 'btn_callback',
            render_data: { label: '回调按钮', visited_label: '已点击', style: 4 },
            action: {
              type: 1,
              data: 'demo:callback:payload',
              permission: { type: 2 },
              unsupport_tips: tips,
            },
            group_id: 'demo_group',
          },
          {
            id: 'btn_cmd_send',
            render_data: { label: '指令直发', style: 3 },
            action: {
              type: 2,
              data: '/帮助',
              reply: true,
              permission: { type: 2 },
              unsupport_tips: tips,
            },
          },
        ],
      },
      {
        buttons: [
          {
            id: 'btn_cmd_enter',
            render_data: { label: '指令入框', style: 0 },
            action: {
              type: 2,
              data: '/签到',
              enter: true,
              reply: false,
              permission: { type: 2 },
              unsupport_tips: tips,
            },
          },
          {
            id: 'btn_modal',
            render_data: { label: '弹窗确认', style: 1 },
            action: {
              type: 1,
              data: 'demo:modal',
              permission: { type: 2 },
              unsupport_tips: tips,
              modal: {
                content: '确认要执行这个演示操作吗？',
                confirm_text: '确认',
                cancel_text: '取消',
              },
            },
          },
          {
            id: 'btn_callback_2',
            render_data: { label: '同组按钮B', visited_label: '已选', style: 1 },
            action: {
              type: 1,
              data: 'demo:callback:second',
              permission: { type: 2 },
              unsupport_tips: tips,
            },
            group_id: 'demo_group',
          },
        ],
      },
      {
        buttons: [
          {
            id: 'btn_admin',
            render_data: { label: '仅管理员', style: 3 },
            action: {
              type: 1,
              data: 'demo:admin-only',
              permission: { type: 1 },
              unsupport_tips: tips,
            },
          },
          {
            id: 'btn_specify',
            render_data: { label: '指定用户', style: 0 },
            action: {
              type: 1,
              data: 'demo:specify-user',
              permission: { type: 0, specify_user_ids: ['B57B86BCB83230DD07A7B63D481B6961'] },
              unsupport_tips: tips,
            },
          },
        ],
      },
    ],
  },
};

async function main() {
  const tokens = new TokenManager(APP_ID, SECRET);
  const mapping = new MappingStore({
    file: fileURLToPath(new URL('../data/group-links.json', import.meta.url)),
    windowMs: 5000,
    queueSize: 200,
  });

  const link = mapping.byGroupId(GROUP_ID);
  console.log(`[目标] 群 ${GROUP_ID} -> openid ${link?.group_openid?.slice(0, 8) ?? '(无映射)'}...`);
  if (!link) {
    console.error('FAIL: 该群没有 openid 映射，拒绝发送');
    process.exit(1);
  }

  const sender = new OfficialSender({ tokens, mapping });
  console.log(`[发送] markdown ${markdown.length} 字符，按钮 ${keyboard.content.rows.flatMap((r) => r.buttons).length} 个`);

  const t0 = Date.now();
  const res = await sender.sendGroupMarkdown(GROUP_ID, markdown, undefined, keyboard);
  const ms = Date.now() - t0;

  console.log(`[结果] ${ms}ms ok=${res.ok}${res.messageId ? ` id=${res.messageId}` : ''}`);
  if (!res.ok) {
    console.error(`[失败] ${res.error}`);
    process.exit(2);
  }
}

await main();
