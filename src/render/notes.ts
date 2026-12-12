/**
 * 更新日志的语言裁剪。
 *
 * DSH-go 的 release notes 是「中文 + 英文」双段结构：
 *
 *     ### 中文 / Chinese
 *
 *     这一版迎来重磅升级……
 *
 *     ### English
 *
 *     This release brings...
 *
 * 群里发图只要中文，英文段纯属占版面——它会把图拉高一倍，而且没人看。所以渲染前
 * 先切掉英文段。
 *
 * ## 为什么按标题切而不是按字符数
 *
 * 中文段和英文段的长度比例每次都不同（有的版本中文长、有的英文长），按字数猜会切
 * 在句子中间。标题是明确的分界线，切在标题处永远不会破坏正文。
 *
 * ## 匹配规则
 *
 * 中文标题认 `中文` / `汉化` / `简体`；英文标题认 `English` / `英文` / `EN`。
 * 都按行首 `#` 数量不限地匹配——不同版本用过 `##` 和 `###` 两种层级。
 */

export interface PickedNotes {
  /** 裁剪后的 markdown。 */
  notes: string;
  /** 是否真的裁掉了内容。 */
  trimmed: boolean;
  /** 裁掉的字符数，用于日志。 */
  droppedChars: number;
  /** 裁剪依据，如 `按 English 标题截断`；没裁就是空串。 */
  reason: string;
}

/** 中文段标题。 */
const CN_HEADING = /^#{1,6}\s*(中文|汉化|简体)/;
/** 英文段标题。 */
const EN_HEADING = /^#{1,6}\s*(english|英文|English|EN)\b/i;

/**
 * 只保留中文段。
 *
 * 抓取点（按可靠性排序）：
 * 1. **有 `### 中文` 标题** → 从它**之后**开始取（最可靠）。这一版把安装说明和
 *    「⭐ 喜欢就给个 Star」放在中文标题之前，那些是中英混排的，截英文标题拦不住。
 * 2. 没有中文标题但有英文标题 → 截断到英文标题之前。
 * 3. 两种标题都没有 → 原样返回（老版本或格式变了，别乱动）。
 */
export function pickChineseNotes(md: string): PickedNotes {
  const original = md;
  const lines = md.replace(/\r\n?/g, '\n').split('\n');

  let cnAt = -1;
  let enAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (cnAt < 0 && CN_HEADING.test(line)) {
      cnAt = i;
      continue;
    }
    // 只在中文标题之后找英文标题；中文标题之前的 English 字样不算分界
    if (EN_HEADING.test(line) && (cnAt < 0 || i > cnAt)) {
      enAt = i;
      break;
    }
  }

  let kept: string[];
  let reason: string;

  if (cnAt >= 0) {
    // 情况 1：从中文标题的下一行开始，到英文标题（若有）为止
    const end = enAt > cnAt ? enAt : lines.length;
    kept = lines.slice(cnAt + 1, end);
    // 中文标题本身没有信息量，前面那段安装说明也不要了
    while (kept.length > 0 && !(kept[0] ?? '').trim()) kept.shift();
    while (kept.length > 0 && !(kept[kept.length - 1] ?? '').trim()) kept.pop();
    reason = '从中文章节标题开始截取';
  } else if (enAt > 0) {
    // 情况 2：没有中文标题，截到英文标题之前
    kept = lines.slice(0, enAt);
    while (kept.length > 0 && !(kept[kept.length - 1] ?? '').trim()) kept.pop();
    reason = '按英文标题截断';
  } else {
    kept = lines.slice();
    reason = '';
  }

  const notes = kept.join('\n').trim();
  const trimmed = notes.length < original.trim().length;

  return {
    notes,
    trimmed,
    droppedChars: Math.max(0, original.length - notes.length),
    reason: trimmed ? reason || '裁剪了首尾空白' : '',
  };
}
