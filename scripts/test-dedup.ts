// 验证 DualPathDedup 的两个方向：跨来源重复要拦，同来源连发不能误杀。
import { DualPathDedup } from '../src/core/dedup.ts';

let pass = 0, fail = 0;
function check(label: string, got: boolean, want: boolean) {
  const ok = got === want;
  if (ok) pass++; else fail++;
  console.log(`${ok ? '✓' : '✗'} ${label} → ${got}（预期 ${want}）`);
}

const base = { groupId: '1106748379', senderId: '778741648' };

// ① 跨来源：OneBot 先来，官方后到 → 第二条应判重复
{
  const d = new DualPathDedup();
  const first = d.isDuplicate('onebot', { ...base, text: '你好' });
  const second = d.isDuplicate('official', { ...base, text: '你好' });
  check('跨来源同内容：第一条放行', first, false);
  check('跨来源同内容：第二条拦截', second, true);
}

// ② 同来源连发两条相同内容 → 都不能拦（刷屏场景）
{
  const d = new DualPathDedup();
  const a = d.isDuplicate('onebot', { ...base, text: '666' });
  const b = d.isDuplicate('onebot', { ...base, text: '666' });
  check('同来源连发：第一条放行', a, false);
  check('同来源连发：第二条也放行', b, false);
}

// ③ 不同人发相同内容 → 不算重复
{
  const d = new DualPathDedup();
  d.isDuplicate('onebot', { ...base, text: '收到' });
  const other = d.isDuplicate('official', { ...base, senderId: '999999', text: '收到' });
  check('不同人同内容：不算重复', other, false);
}

// ④ 不同群同内容 → 不算重复
{
  const d = new DualPathDedup();
  d.isDuplicate('onebot', { ...base, text: '在吗' });
  const other = d.isDuplicate('official', { ...base, groupId: '834442880', text: '在吗' });
  check('不同群同内容：不算重复', other, false);
}

// ⑤ 缺 groupId 或缺发送者 → 一律不去重（宁可放过也不误杀）
{
  const d = new DualPathDedup();
  check('缺群号：不判重', d.isDuplicate('onebot', { senderId: '1', text: 'x' }), false);
  check('缺发送者：不判重', d.isDuplicate('onebot', { groupId: '1', text: 'x' }), false);
  check('空正文：不判重', d.isDuplicate('onebot', { ...base, text: '' }), false);
}

// ⑥ 窗口过期后同内容再来 → 应放行
{
  const d = new DualPathDedup({ windowMs: 50 });
  d.isDuplicate('onebot', { ...base, text: '过期测试' });
  await new Promise((r) => setTimeout(r, 80));
  const later = d.isDuplicate('official', { ...base, text: '过期测试' });
  check('窗口过期后：放行', later, false);
}

// ⑦ 空白差异应被归一化（"你好 世界" vs " 你好   世界 "）
{
  const d = new DualPathDedup();
  d.isDuplicate('onebot', { ...base, text: '你好 世界' });
  const dup = d.isDuplicate('official', { ...base, text: '  你好   世界  ' });
  check('空白差异归一化后判为重复', dup, true);
}

console.log(`\n通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
