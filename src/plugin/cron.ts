/**
 * 极简 cron 解析：5 段（分 时 日 月 周）。
 *
 * 为什么自己写而不装 node-cron：
 *   ① 我们只要「到点了没」这一个能力，不需要时区库、不需要任务对象、不需要秒级；
 *   ② 依赖越少越好维护，这个文件 130 行能全部加断言；
 *   ③ 插件热重载会反复解析同一条表达式，纯函数 + Map 缓存最省。
 *
 * 支持：`*` `5` `1-5` `* /n`（去掉空格）`1-5/2` `1,3,5`；周 0 和 7 都是周日。
 * 不支持：`@daily` 这类别名、月份/星期英文、秒级、年。**解析失败返回 null，
 * 不猜**——写错表达式时应该报错，而不是悄悄当成每分钟跑。
 */

/** 一条 cron 表达式编译出的判定函数。 */
export type CronMatcher = (d: Date) => boolean;

/**
 * 解析单段（如 `* /5`、`1-5`、`1,3`）。
 *
 * 越界一律返回 null：`0 25 * * *` 是写错了，不是「每天 25 点」。
 * `5/10` 这种「从 5 开始每 10」也支持，按 cron 惯例如是解释。
 */
function parseField(text: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  const parts = String(text).split(',');
  if (!parts.length) return null;

  for (const raw of parts) {
    const part = raw.trim();
    if (!part) return null;

    let step = 1;
    let range = part;
    const slash = part.indexOf('/');
    if (slash !== -1) {
      range = part.slice(0, slash);
      const stepText = part.slice(slash + 1);
      if (!/^\d+$/.test(stepText)) return null;
      step = Number(stepText);
      if (step <= 0) return null;
    }

    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = min;
      hi = max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      if (!/^\d+$/.test(a ?? '') || !/^\d+$/.test(b ?? '')) return null;
      lo = Number(a);
      hi = Number(b);
    } else {
      if (!/^\d+$/.test(range)) return null;
      lo = Number(range);
      // `5/10` = 从 5 到上界，每 10 一个
      hi = slash === -1 ? lo : max;
    }

    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }

  return out.size ? out : null;
}

const matcherCache = new Map<string, CronMatcher | null>();

/**
 * 编译一条 5 段 cron 表达式。
 *
 * 返回 null 表示表达式不合法；结果按字符串缓存，热重载反复调用不会重复解析。
 */
export function parseCron(expr: string): CronMatcher | null {
  const key = String(expr ?? '').trim().replace(/\s+/g, ' ');
  if (matcherCache.has(key)) return matcherCache.get(key) ?? null;

  const fields = key.split(' ');
  if (fields.length !== 5) {
    matcherCache.set(key, null);
    return null;
  }

  const [minText, hourText, domText, monText, dowText] = fields;
  const minutes = parseField(minText, 0, 59);
  const hours = parseField(hourText, 0, 23);
  const doms = parseField(domText, 1, 31);
  const months = parseField(monText, 1, 12);
  const dows = parseField(dowText, 0, 7);

  if (!minutes || !hours || !doms || !months || !dows) {
    matcherCache.set(key, null);
    return null;
  }

  // 7 和 0 都是周日：归一，不然 `0 9 * * 7` 永远匹配不上
  const dowSet = new Set<number>();
  for (const v of dows) dowSet.add(v === 7 ? 0 : v);

  // cron 的老规矩：日和周一紧一松——
  // 两者都不是 `*` 时「任一匹配」就算命中（`0 0 1 * 1` = 每月 1 号或每周一），
  // 否则必须同时满足。写成 `*` 的那一项不管。
  const domRestricted = !domText.startsWith('*');
  const dowRestricted = !dowText.startsWith('*');

  const matcher: CronMatcher = (d) => {
    if (!minutes.has(d.getMinutes())) return false;
    if (!hours.has(d.getHours())) return false;
    if (!months.has(d.getMonth() + 1)) return false;

    const domOk = doms.has(d.getDate());
    const dowOk = dowSet.has(d.getDay());
    if (domRestricted && dowRestricted) return domOk || dowOk;
    return domOk && dowOk;
  };

  matcherCache.set(key, matcher);
  return matcher;
}

/** 只为了报错时给一句人话，不参与判定。 */
export function explainCron(expr: string): string {
  const matcher = parseCron(expr);
  if (!matcher) return `「${expr}」不是合法的 5 段 cron（分 时 日 月 周）`;
  return `「${expr}」合法`;
}
