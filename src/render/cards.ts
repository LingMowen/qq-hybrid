/**
 * 卡片模板：把版本信息 + markdown 日志拼成一张整页长图的 HTML。
 *
 * 为什么高度不限：更新日志是 markdown，长度完全跟着上游走（短的几百字，长的
 * 上万字）。整页截图由 CDP 的 `captureBeyondViewport` 负责，这里只负责让
 * `body` 自然长高，**任何一处写死 `height` 都会把下半截裁掉**。
 *
 * 视觉上刻意做成「阅读页」而不是「消息卡片」：720 宽、16px 正文、1.78 行高。
 * 因为最终是发到 QQ 群里，用户点开图看的是长篇内容，字号太小等于不能读。
 */

import { markdownToHtml } from './markdown.ts';

export interface ReleaseCardData {
  /** 版本号，如 `v1.8.2`。 */
  version: string;
  /** 是否预发布（stacking tag 显示成「测试版」）。 */
  prerelease?: boolean;
  /** 发布时间，已格式化好的字符串。 */
  publishedAt?: string;
  /** 标题，缺省用版本号。 */
  title?: string;
  /** markdown 正文。 */
  notes: string;
}

/** 卡片页脚右侧的页码，如 `1 / 3`；不传就不显示。 */
export interface CardPaging {
  index: number;
  total: number;
  /** 页脚左侧文字，默认「DSH 更新日志」。 */
  footer?: string;
}

/** 把正文里超长的单行（比如没有换行的 URL）压住，否则会把整页撑宽。 */
const CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: auto; }
  body {
    width: 720px;
    padding: 34px 32px 26px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI",
                 "Microsoft YaHei", "PingFang SC", sans-serif;
    background: #fff;
    color: #1a1a1a;
    -webkit-font-smoothing: antialiased;
  }
  .head { margin-bottom: 6px; }
  .title {
    font-size: 27px; font-weight: 650; letter-spacing: -0.4px;
    line-height: 1.3; word-break: break-word;
  }
  .tag {
    display: inline-block; margin-left: 10px; padding: 3px 11px;
    border-radius: 999px; background: #e8f6ee; color: #12885a;
    font-size: 12px; font-weight: 600; vertical-align: 5px;
    letter-spacing: 0.2px;
  }
  .tag.pre { background: #fff4e5; color: #b26a00; }
  .meta { margin-top: 9px; font-size: 14px; color: #8a8a8a; }

  .body { margin-top: 24px; font-size: 16px; line-height: 1.78; color: #2f2f2f; }
  .body > *:first-child { margin-top: 0; }
  .body h1, .body h2, .body h3, .body h4, .body h5, .body h6 {
    margin: 26px 0 10px; font-weight: 650; line-height: 1.4; color: #111;
  }
  .body h1 { font-size: 22px; }
  .body h2 { font-size: 20px; }
  .body h3 { font-size: 17.5px; }
  .body h4, .body h5, .body h6 { font-size: 16px; }
  .body p { margin: 12px 0; }
  .body ul, .body ol { margin: 12px 0 12px 24px; }
  .body li { margin: 6px 0; }
  .body li > ul, .body li > ol { margin: 6px 0 6px 20px; }
  .body strong { font-weight: 650; color: #111; }
  .body a { color: #0f7a52; text-decoration: none; border-bottom: 1px solid #cfe8dd; }
  .body code {
    padding: 2px 6px; border-radius: 5px; background: #f2f3f5;
    font-family: Consolas, "Courier New", monospace;
    font-size: 14px; word-break: break-all;
  }
  .body pre {
    margin: 14px 0; padding: 13px 15px; border-radius: 9px;
    background: #f6f7f9; border: 1px solid #eceef1;
    overflow-wrap: anywhere;
  }
  .body pre code {
    padding: 0; background: none; font-size: 13px; line-height: 1.62;
    white-space: pre-wrap; word-break: break-all;
  }
  .body blockquote {
    margin: 14px 0; padding: 2px 0 2px 14px;
    border-left: 3px solid #d8dde3; color: #5c6370;
  }
  .body hr { margin: 22px 0; border: 0; border-top: 1px solid #eef0f2; }

  .foot {
    margin-top: 28px; padding-top: 15px; border-top: 1px solid #eee;
    font-size: 12px; color: #aaa;
    display: flex; justify-content: space-between; align-items: center;
  }
`;

/** 拼出整页 HTML。宽度固定 720，高度交给内容。 */
export function renderReleaseCard(data: ReleaseCardData, paging?: CardPaging): string {
  const tag = data.prerelease
    ? '<span class="tag pre">测试版</span>'
    : '<span class="tag">正式版</span>';

  const metaBits = [data.publishedAt, data.title && data.title !== data.version ? data.title : '']
    .filter(Boolean)
    .join(' · ');

  const body = markdownToHtml(data.notes);

  const footLeft = paging?.footer ?? 'DSH 更新日志';
  const footRight = paging ? `${paging.index} / ${paging.total}` : '';

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeTitle(data.version)}</title>
<style>${CSS}</style></head>
<body>
  <div class="head">
    <div class="title">${escapeTitle(data.version)}${tag}</div>
    ${metaBits ? `<div class="meta">${escapeTitle(metaBits)}</div>` : ''}
  </div>
  <div class="body">${body}</div>
  <div class="foot"><span>${escapeTitle(footLeft)}</span><span>${escapeTitle(footRight)}</span></div>
</body></html>`;
}

function escapeTitle(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
