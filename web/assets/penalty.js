// 预览用的处罚推算，对应插件 v0.3.3 的 planPenalty：
// 不同违规逐条结算，不含处罚间隔内的合并，也不含刷屏。只用于页面预览，真正的处罚由插件决定。
import { LEVELS, toActions } from './fields.js';

export const fresh = () => ({ score: 100, count: 0, strikes: 0 });

export function judge(cfg, level, before) {
  const s = { ...before, count: before.count + 1 };
  const L = LEVELS[level];
  let actions = new Set(toActions(cfg[L.act]));
  let zeroed = false;
  let after = s.score;
  if (cfg.credit) {
    const cost = Number(cfg[L.cost]);
    after = Math.max(0, s.score - cost);
    zeroed = cost > 0 && after === 0;
    if (zeroed) {
      s.strikes++;
      actions = new Set(toActions(cfg.creditZeroAction));
    } else if (after < cfg.creditBanBelow) actions.add('ban');
    s.score = zeroed ? 100 : after;
  } else if (Number(cfg.warnToKick) && s.count >= cfg.warnToKick) actions.add('kick');
  else if (Number(cfg.warnToBan) && s.count >= cfg.warnToBan) actions.add('ban');
  const nth = zeroed ? s.strikes : s.count;
  const minutes = Math.min(+cfg.banMaxMinutes, +cfg.banMinutes + Math.max(0, nth - 1) * +cfg.banStep);
  return { state: s, before: before.score, after, zeroed, actions, minutes };
}
export function duration(min) {
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const d = Math.floor(h / 24);
  const parts = [d && `${d} 天`, h % 24 && `${h % 24} 小时`, min % 60 && `${min % 60} 分钟`];
  return parts.filter(Boolean).join(' ');
}
