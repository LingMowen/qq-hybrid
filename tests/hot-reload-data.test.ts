/**
 * 热重载的两个判据：**插件的 data/ 是状态不是代码**。
 *
 * 背景：command-panel 把面板状态写在 `<插件>/data/panels.json`，而旧实现的
 * `computeDirSig` 会把插件目录下所有 .json 都算进指纹。结果群消息一更新面板，
 * 指纹就变，防抖后判定「代码真的改了」，于是重载插件 —— 实测几分钟内自激上百次，
 * 日志被 [hot] 刷满，插件自己的定时器也被反复重置。
 *
 * 这里锁住三条：data/ 写入不改指纹、代码改动照旧改指纹、data/ 事件不排重载。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { computeDirSig, PluginHotReloader } = await import('../src/plugin/hot-reload.ts');

/** 造一个插件目录：代码 + 一个 data 状态文件。 */
function fixture(t: { after(fn: () => void): void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-hotdata-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'demo');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'plugin.json'), '{"id":"demo"}\n');
  fs.writeFileSync(path.join(dir, 'data', 'panels.json'), '{"count":1}\n');
  return root;
}

test('插件 data/ 里的状态写入不改变目录指纹', (t) => {
  const root = fixture(t);
  const before = computeDirSig(root, 'demo');
  fs.writeFileSync(path.join(root, 'demo', 'data', 'panels.json'), '{"count":2}\n');
  assert.equal(computeDirSig(root, 'demo'), before, '状态文件变化不该被当成代码变更');
});

test('data/ 里新增文件同样不影响指纹', (t) => {
  const root = fixture(t);
  const before = computeDirSig(root, 'demo');
  fs.mkdirSync(path.join(root, 'demo', 'data', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(root, 'demo', 'data', 'cache', 'x.json'), '{"k":1}\n');
  assert.equal(computeDirSig(root, 'demo'), before);
});

test('插件代码改动仍然改变指纹', (t) => {
  const root = fixture(t);
  const before = computeDirSig(root, 'demo');
  fs.writeFileSync(path.join(root, 'demo', 'index.mjs'), 'export const a = 2;\n');
  assert.notEqual(computeDirSig(root, 'demo'), before);
});

test('plugin.json 改动仍然改变指纹', (t) => {
  const root = fixture(t);
  const before = computeDirSig(root, 'demo');
  fs.writeFileSync(path.join(root, 'demo', 'plugin.json'), '{"id":"demo","v":2}\n');
  assert.notEqual(computeDirSig(root, 'demo'), before);
});

test('data/ 的事件不排入重载，代码事件才排', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-hotev-'));
  try {
    fs.mkdirSync(path.join(root, 'demo', 'data'), { recursive: true });
    const r = new PluginHotReloader({
      root,
      plugins: [],
      makeCtx: () => ({}) as never,
      userConfig: {},
      debounceMs: 10_000,
    });
    const internals = r as unknown as {
      onFsEvent(file: string, ev?: string): void;
      timers: Map<string, unknown>;
    };

    internals.onFsEvent('demo/data/panels.json', 'change');
    assert.equal(internals.timers.size, 0, '状态写入不该排队重载');

    internals.onFsEvent('demo/index.mjs', 'change');
    assert.equal(internals.timers.size, 1, '代码改动必须排队重载');

    r.stop();
    assert.equal(internals.timers.size, 0, 'stop 后不留定时器');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
