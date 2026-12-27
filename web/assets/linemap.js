// 首页线路图。画的是消息真实的走法：两个账号都在收，去重后按优先级依次经过插件，
// 最后回复走官方机器人，撤回、禁言、审核走真实账号。
import { h, svg } from './ui.js';

const GAP = 7; // 两条线并行时，各自偏离中线的距离
const up = (c) => c.state === 'connected';

function line(cls, d, on, dur) {
  return svg('path', { class: `rail ${cls}${on ? '' : ' cut'}`, d, pathLength: on ? 1 : null, style: `--t:${dur}s` });
}
const label = (x, y, big, small, anchor, cls = '') => svg('text', { x, y, 'text-anchor': anchor, class: 'terminal ' + cls },
  svg('tspan', { x, class: 'big' }, big), svg('tspan', { x, dy: 19, class: 'small' }, small));
function stop(x, y, w, hh, name, i, open, vertical, side) {
  const g = svg('g', { class: 'stop', tabindex: 0, role: 'link', 'aria-label': `第 ${i + 1} 站 ${name}，查看插件`, style: `--i:${i}` },
    svg('rect', { class: 'hit', x: x - (vertical ? 22 : 34), y: y - 40, width: vertical ? 240 : 68, height: 80 }),
    svg('rect', { class: 'pill', x: x - w / 2, y: y - hh / 2, width: w, height: hh, rx: Math.min(w, hh) / 2 }),
    vertical ? svg('text', { x: x + 32, y: y + 5, class: 'name' }, name)
      : svg('text', { x, y: side < 0 ? y - 32 : y + 44, 'text-anchor': 'middle', class: 'name' }, name));
  g.addEventListener('click', open);
  g.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  return g;
}

export function lineMap({ channels: { onebot, official }, plugins, openPlugin }) {
  const box = h('div', { className: 'linemap' });
  const recv = up(onebot) ? `收到 ${onebot.received.toLocaleString('zh-CN')} 条` : '已断开';
  const recv2 = up(official) ? `收到 ${official.received.toLocaleString('zh-CN')} 条` : '已断开';
  const said = up(official) ? `发出 ${official.sent.toLocaleString('zh-CN')} 条` : '暂时发不出去';
  const does = up(onebot) ? '真实账号执行' : '暂时做不了';
  function draw(first) {
    const W = Math.max(300, box.clientWidth);
    box.classList.toggle('still', !first);
    const on = [up(onebot), up(official)];
    const cut = on.map((x) => (x ? '' : ' cut'));
    if (W < 760) {
      const step = 46, top = 118, x = 26, n = plugins.length;
      const last = top + (n - 1) * step, H = last + 128;
      const a = x - GAP, b = x + GAP;
      box.replaceChildren(svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': '消息线路图' },
        line('blue', `M${a} 22 V${last + 100}`, on[0], 1), line('teal', `M${b} 68 V${last + 54}`, on[1], 1),
        svg('circle', { class: 'end blue' + cut[0], cx: a, cy: 18, r: 7 }), svg('circle', { class: 'end teal' + cut[1], cx: b, cy: 64, r: 7 }),
        label(x + 32, 16, '真实账号', recv, 'start', 'blue' + cut[0]), label(x + 32, 62, '官方机器人', recv2, 'start', 'teal' + cut[1]),
        plugins.map((p, i) => stop(x, top + i * step, 40, 18, p.name, i, () => openPlugin(p), true)),
        svg('circle', { class: 'end teal' + cut[1], cx: b, cy: last + 54, r: 7 }), svg('circle', { class: 'end blue' + cut[0], cx: a, cy: last + 100, r: 7 }),
        label(x + 32, last + 50, '回复群消息', said, 'start', 'teal' + cut[1]), label(x + 32, last + 96, '撤回、禁言、审核', does, 'start', 'blue' + cut[0])));
      return;
    }
    const H = 236, mid = H / 2, y1 = 44, y2 = H - 44, L = 128, R = W - 150, join = 92;
    const s0 = L + join, s1 = R - join;
    const a = mid - GAP, b = mid + GAP;
    const inn = (y, to) => `M${L} ${y} C${L + join * 0.55} ${y} ${L + join * 0.45} ${to} ${s0} ${to}`;
    const out = (y, to) => `H${s1} C${s1 + join * 0.55} ${to} ${s1 + join * 0.45} ${y} ${R} ${y}`;
    const pad = 30, n = plugins.length;
    const at = (i) => (n === 1 ? (s0 + s1) / 2 : s0 + pad + (i * (s1 - s0 - pad * 2)) / (n - 1));
    const crowded = (s1 - s0 - pad * 2) / Math.max(1, n - 1) < 92;
    box.replaceChildren(svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': '消息线路图' },
      line('blue', `${inn(y1, a)} ${out(y1, a)}`, on[0], 1), line('teal', `${inn(y2, b)} ${out(y2, b)}`, on[1], 1),
      svg('circle', { class: 'end blue' + cut[0], cx: L, cy: y1, r: 8 }), svg('circle', { class: 'end teal' + cut[1], cx: L, cy: y2, r: 8 }),
      svg('circle', { class: 'end blue' + cut[0], cx: R, cy: y1, r: 8 }), svg('circle', { class: 'end teal' + cut[1], cx: R, cy: y2, r: 8 }),
      label(L - 20, y1 - 3, '真实账号', recv, 'end', 'blue' + cut[0]), label(L - 20, y2 - 3, '官方机器人', recv2, 'end', 'teal' + cut[1]),
      label(R + 20, y1 - 3, '撤回、禁言、审核', does, 'start', 'blue' + cut[0]), label(R + 20, y2 - 3, '回复群消息', said, 'start', 'teal' + cut[1]),
      plugins.map((p, i) => stop(at(i), mid, 18, 40, p.name, i, () => openPlugin(p), false, crowded && i % 2 ? 1 : -1))));
  }
  let width = 0;
  new ResizeObserver(() => {
    if (!box.clientWidth || box.clientWidth === width) return;
    const first = width === 0;
    width = box.clientWidth;
    draw(first);
  }).observe(box);
  return box;
}
