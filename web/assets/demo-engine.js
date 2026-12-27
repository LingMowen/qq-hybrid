// 演示用的几句固定例子，不是真正的检测规则。接上后端后，由违禁词插件判断。
const SAMPLES = [
  ['ad', 'block', /中转站|反代/],
  ['profanity', 'block', /去死吧/],
];
const RANK = { warning: 1, block: 2, severe: 3 };

export function detect(text, cfg, words) {
  const rest = words.allow.reduce((t, w) => t.replaceAll(w, ' '), text);
  let hit = null;
  const take = (bank, level, word) => { if (!hit || RANK[level] > RANK[hit.level]) hit = { bank, level, word }; };
  for (const [bank, level, re] of SAMPLES) {
    const m = cfg[bank] && re.exec(rest);
    if (m) take(bank, level, m[0]);
  }
  for (const level of Object.keys(RANK))
    for (const word of words[level].flatMap((x) => x.split('|'))) if (word && rest.includes(word)) take('custom', level, word);
  return hit;
}
