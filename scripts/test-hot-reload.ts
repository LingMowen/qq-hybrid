/**
 * 插件热重载的集成测试。
 *
 * 这不是单元测试——它真的在临时目录里创建插件、真的改文件、真的等 fs.watch
 * 事件到达。热重载的正确性几乎全在时序上（防抖窗口、cleanup 与新 load 的先后、
 * 失败时保留旧版），用桩把这些都屏蔽掉就什么都没测到。
 *
 * 四个必须成立的场景：
 *   1. 改了代码 → 用的是新代码，不是缓存
 *   2. 新代码有语法错误 → **旧插件继续跑**，线上功能不消失
 *   3. 目录被删 → 插件从列表里摘掉，且 plugin_cleanup 被调过
 *   4. stop() 之后文件再变也不触发（否则进程退不干净）
 *
 * 用的是真实计时：每个场景等 700ms（防抖 300ms + 文件写入 + 模块加载余量）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginHotReloader } from '../src/plugin/hot-reload.ts';
import type { LoadedPlugin } from '../src/plugin/loader.ts';
import type { PluginContext } from '../src/plugin/context.ts';

let pass = 0;
let fail = 0;

function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name}`, detail ?? '');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 造一个最小可用的 ctx，插件用不到里面的东西。 */
function stubCtx(name: string): PluginContext {
  return {
    name,
    log: () => {},
    sendToGroup: async () => ({ ok: true }),
    sendToPrivate: async () => ({ ok: true }),
  } as unknown as PluginContext;
}

/**
 * 插件源码模板。`v` 写进导出的常量，测试靠它判断加载的是哪一版。
 *
 * 每一版都导出 plugin_cleanup：测试要断言「旧版被清理过」，
 * 如果某个版本没导出这个钩子，那一次替换的计数器就不会涨，
 * 断言失败却跟热重载无关——这种自造假失败最误导人。
 */
function pluginSource(v: number): string {
  return `
export const VERSION = ${v};
export async function plugin_init(ctx) {
  globalThis.__INITED__ = (globalThis.__INITED__ ?? 0) + 1;
  globalThis.__INITED_VERSION__ = ${v};
}
export async function plugin_onmessage() { return false; }
export async function plugin_cleanup(ctx) {
  // 真实插件会在这里清定时器；测试只要能把「被调过」记下来
  globalThis.__CLEANED__ = (globalThis.__CLEANED__ ?? 0) + 1;
  globalThis.__CLEANED_VERSION__ = ${v};
}
`;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-test-'));
const id = 'probe';
const dir = path.join(root, id);

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  path.join(dir, 'plugin.json'),
  JSON.stringify({ name: 'probe', entry: 'index.mjs' })
);
fs.writeFileSync(path.join(dir, 'index.mjs'), pluginSource(1));

const plugins: LoadedPlugin[] = [];

const reloader = new PluginHotReloader({
  root,
  plugins,
  makeCtx: (name: string) => stubCtx(name),
  userConfig: {},
  debounceMs: 200,
});

console.log('=== 1. 首次加载与热重载 ===');
{
  // 先手工装一次（模拟框架启动时的初次加载），再开监听
  const { loadPlugin } = await import('../src/plugin/loader.ts');
  const first = await loadPlugin(root, id, (n: string) => stubCtx(n), {});
  if (first) plugins.push(first);

  check('首次加载成功', plugins.length === 1, plugins.length);
  check('版本是 1', (plugins[0]?.hooks as { VERSION?: number })?.VERSION === 1);

  reloader.start();
  await sleep(50);

  // 改成 v2
  fs.writeFileSync(path.join(dir, 'index.mjs'), pluginSource(2));
  await sleep(700);

  check('仍然只有一个插件（是替换不是追加）', plugins.length === 1, plugins.length);
  check('拿到的是新代码 v2', (plugins[0]?.hooks as { VERSION?: number })?.VERSION === 2);
  check('旧版本被 cleanup 过', (globalThis as { __CLEANED__?: number }).__CLEANED__ === 1);
}

console.log('=== 2. 新代码写坏：保留旧版，不能把功能弄没 ===');
{
  // 记下写坏之前的 init 次数：只有「次数涨了」才能证明旧插件被重新拉起来，
  // 光看版本号或列表长度区分不出「revive 成功」和「压根没动」。
  const beforeInit = (globalThis as { __INITED__?: number }).__INITED__ ?? 0;

  // 故意写语法错误
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export function {{{ 这不是合法代码');
  await sleep(700);

  check('插件还在（没被摘掉）', plugins.length === 1, plugins.length);
  check('仍然是能跑的 v2', (plugins[0]?.hooks as { VERSION?: number })?.VERSION === 2);
  // 关键：不是「列表里还留着」就算数——旧插件先被 cleanup 过（定时器已停），
  // 必须被重新 init 才算真的还在工作。只看 plugins.length 会把僵尸插件当活的。
  check(
    '旧版被重新 init（不是僵尸）',
    ((globalThis as { __INITED__?: number }).__INITED__ ?? 0) > beforeInit,
    { beforeInit, after: (globalThis as { __INITED__?: number }).__INITED__ }
  );

  // 修好后应该能正常重载
  fs.writeFileSync(path.join(dir, 'index.mjs'), pluginSource(3));
  await sleep(700);

  check('修好后重载成 v3', (plugins[0]?.hooks as { VERSION?: number })?.VERSION === 3);
}

console.log('=== 3. 目录被删除：插件卸载 ===');
{
  const before = (globalThis as { __CLEANED__?: number }).__CLEANED__ ?? 0;
  fs.rmSync(dir, { recursive: true, force: true });
  await sleep(700);

  check('插件已从列表移除', plugins.length === 0, plugins.length);
  check(
    'cleanup 被调用过',
    ((globalThis as { __CLEANED__?: number }).__CLEANED__ ?? 0) > before
  );
}

console.log('=== 4. stop() 之后不再响应 ===');
{
  reloader.stop();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ entry: 'index.mjs' }));
  fs.writeFileSync(path.join(dir, 'index.mjs'), pluginSource(4));
  await sleep(700);

  check('停止后不会自己冒出来', plugins.length === 0, plugins.length);
}

console.log('=== 5. 忽略不该管的文件 ===');
{
  const r2 = new PluginHotReloader({
    root,
    plugins,
    makeCtx: (name: string) => stubCtx(name),
    userConfig: {},
    debounceMs: 100,
  });
  r2.start();
  await sleep(50);

  // 先装回去，_handle 里能观察是否被重载
  const { loadPlugin } = await import('../src/plugin/loader.ts');
  const p = await loadPlugin(root, id, (n: string) => stubCtx(n), {});
  if (p) plugins.push(p);
  check('装回来了', plugins.length === 1, plugins.length);

  // 这些都不该触发重载
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'hello');
  fs.writeFileSync(path.join(dir, '.index.mjs.swp'), 'vim 临时文件');
  fs.writeFileSync(path.join(dir, 'index.mjs.tmp'), '写盘中间产物');
  await sleep(400);

  check('txt/swp/tmp 都不触发', plugins.length === 1, plugins.length);

  r2.stop();
}

// 收尾
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录，删不掉也无所谓 */
}

console.log('');
console.log('='.repeat(56));
if (fail === 0) {
  console.log(`全部通过：${pass} 项断言`);
} else {
  console.log(`失败 ${fail} 项 / 共 ${pass + fail} 项`);
  process.exitCode = 1;
}
