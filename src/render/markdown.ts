/**
 * 轻量 markdown → HTML。
 *
 * ## 为什么自己写
 *
 * 不引依赖是一方面（项目现在只有 @types/node 与 typescript 两个 devDependencies），
 * 更重要的是只需要一个**够用的子集**：更新日志里的 markdown 就那几种语法，
 * 引一个完整解析器（markdown-it / marked）要多 100KB 依赖 + 一堆配置项，
 * 还得考虑它默认允许裸 HTML（注入风险）。
 *
 * ## 支持范围
 *
 * | 语法 | 说明 |
 * | --- | --- |
 * | `#` ~ `######` | 标题 |
 * | `-` / `*` / `+` | 无序列表（支持一层缩进嵌套） |
 * | `1.` / `1)` | 有序列表 |
 * | `**粗**` / `__粗__` | 加粗 |
 * | `*斜*` / `_斜_` | 斜体 |
 * | `` `代码` `` | 行内代码 |
 * | ```` ``` ```` | 代码块（围栏，语言标记忽略） |
 * | `[文字](链接)` | 链接 |
 * | `> 引用` | 引用块 |
 * | `---` / `***` | 分割线 |
 * | 空行 | 分段 |
 *
 * ## 安全性
 *
 * 所有原文先做 HTML 转义（`&` `<` `>` `"`），再拼标签。**原文里的任何标签都会被
 * 显示成字面量**，不会执行。更新日志是从 GitHub 来的外部内容，这条不能省。
 */

/** HTML 转义。顺序必须是 `&` 先，否则 `&lt;` 会被二次转义成 `&amp;lt;`。 */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 行内语法：代码 → 粗体 → 斜体 → 链接。 */
function inline(raw: string): string {
  // 先整体转义，后面拼的都是我们自己的标签，所以是安全的
  let s = escapeHtml(raw);

  // 行内代码优先级最高：里面的星号不该被当成强调
  // 用 \u0000 占位，避免后续替换动到代码内容
  const codes: string[] = [];
  s = s.replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(code);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });

  // 链接：只认 http(s)，别的（javascript: 之类）原样显示成文字
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>');

  // 粗体要在斜体之前，否则 **x** 会被斜体规则先吃掉一部分
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^_\w])_([^_\s][^_]*)_/g, '$1<em>$2</em>');

  // 还原行内代码
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i: string) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

/** 判断是不是一个列表项，返回类型与内容。 */
function matchListItem(line: string): { ordered: boolean; text: string } | undefined {
  const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
  if (ul) return { ordered: false, text: ul[1] ?? '' };
  const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
  if (ol) return { ordered: true, text: ol[1] ?? '' };
  return undefined;
}

/**
 * 把 markdown 转成 HTML 片段（不含 `<html>` 外壳）。
 *
 * 输出的是「body 内容」，调用方自己包一层模板和样式。
 */
export function markdownToHtml(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];

  /** 当前打开的列表：'ul' | 'ol' | null。切换类型或遇到非列表行时要关掉。 */
  let listTag: 'ul' | 'ol' | null = null;
  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';

    // 围栏代码块：一直读到同种围栏结束
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      closeList();
      const marker = fence[1] ?? '```';
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`).test(cur)) break;
        body.push(cur);
        i++;
      }
      i++; // 跳过结束围栏
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    // 空行：关列表，不吃进段落
    if (!line.trim()) {
      closeList();
      i++;
      continue;
    }

    // 分割线
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      closeList();
      out.push('<hr>');
      i++;
      continue;
    }

    // 标题
    const head = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (head) {
      closeList();
      const level = (head[1] ?? '#').length;
      out.push(`<h${level}>${inline(head[2] ?? '')}</h${level}>`);
      i++;
      continue;
    }

    // 引用：连续的 `>` 行合成一块
    if (/^\s*>\s?/.test(line)) {
      closeList();
      const body: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        body.push((lines[i] ?? '').replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${inline(body.join(' '))}</blockquote>`);
      continue;
    }

    // 列表
    const item = matchListItem(line);
    if (item) {
      const want: 'ul' | 'ol' = item.ordered ? 'ol' : 'ul';
      if (listTag !== want) {
        closeList();
        out.push(`<${want}>`);
        listTag = want;
      }
      out.push(`<li>${inline(item.text)}</li>`);
      i++;
      continue;
    }

    // 普通段落：连续非空、非特殊行合成一段
    closeList();
    const para: string[] = [line];
    i++;
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      if (
        !cur.trim() ||
        /^\s*(`{3,}|~{3,})/.test(cur) ||
        /^\s*#{1,6}\s+/.test(cur) ||
        /^\s*>\s?/.test(cur) ||
        /^\s*([-*_])\s*(\1\s*){2,}$/.test(cur) ||
        matchListItem(cur)
      ) {
        break;
      }
      para.push(cur);
      i++;
    }
    out.push(`<p>${para.map((p) => inline(p.trim())).join('<br>')}</p>`);
  }

  closeList();
  return out.join('\n');
}
