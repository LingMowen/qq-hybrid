/**
 * 热重载目录指纹测试。
 *
 * 背景：热重载上线后出现过「没有任何插件文件 mtime 变化，却在 30 秒内连续热重载
 * 4 次」。危害不是日志刷屏 —— `version-monitor` 每被重载一次就重置自己的 30 分钟
 * 轮询定时器，持续自激时它永远走不到真正检查那一步，**功能静默失效**。
 *
 * 根因是判据用错了：原来「收到 fs.watch 事件就重载」，而文件系统事件不等于内容变了
 * （Windows 上杀软扫描、索引服务、只改属性都会发事件）。改成比对目录指纹后，
 * 判据变成确定性的「磁盘上的东西到底变没变」。
 *
 * 所以这里断言两件事，缺一不可：
 *   ① 没有改动时指纹必须稳定 —— 这是挡住杂散事件的根本；
 *   ② 任何真实改动都必须让指纹变 —— 不能把真改动挡掉。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeDirSig } from '../src/plugin/hot-reload.ts';

function withTempDir(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'dirsig-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('目录不存在或为空 → 空指纹', () => {
  withTempDir((root) => {
    assert.equal(computeDirSig(root, 'nope'), '', '不存在的目录应返回空串');
    mkdirSync(join(root, 'empty'));
    assert.equal(computeDirSig(root, 'empty'), '', '空目录应返回空串');
  });
});

test('没有改动时指纹稳定（挡住杂散事件的根本）', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'p1'));
    writeFileSync(join(root, 'p1', 'index.mjs'), 'export const a = 1;\n');
    writeFileSync(join(root, 'p1', 'plugin.json'), '{"id":"p1"}\n');

    const s1 = computeDirSig(root, 'p1');
    const s2 = computeDirSig(root, 'p1');
    const s3 = computeDirSig(root, 'p1');

    assert.equal(s1, s2, '同一状态两次调用必须相同');
    assert.equal(s2, s3, '第三次仍应相同');
    assert.ok(s1.length > 0, '非空目录的指纹不能是空串');
    assert.ok(s1.includes('index.mjs'), '指纹应包含文件名');
    assert.ok(s1.includes('plugin.json'), '指纹应包含第二个文件名');
  });
});

test('真实改动都让指纹变（不能把真改动挡掉）', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'p1'));
    writeFileSync(join(root, 'p1', 'index.mjs'), 'export const a = 1;\n');
    const base = computeDirSig(root, 'p1');

    writeFileSync(join(root, 'p1', 'index.mjs'), 'export const a = 2;\n');
    const changed = computeDirSig(root, 'p1');
    assert.notEqual(changed, base, '改文件内容必须变');

    writeFileSync(join(root, 'p1', 'extra.js'), '// new\n');
    const added = computeDirSig(root, 'p1');
    assert.notEqual(added, changed, '新增文件必须变');

    unlinkSync(join(root, 'p1', 'extra.js'));
    const removed = computeDirSig(root, 'p1');
    assert.notEqual(removed, added, '删除文件必须变');
    assert.equal(removed, changed, '删回原样应回到改动后的指纹');
  });
});

test('touch 不改指纹（只改 mtime 不算改动）', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'p1'));
    writeFileSync(join(root, 'p1', 'index.mjs'), 'x\n');
    const before = computeDirSig(root, 'p1');

    const later = new Date(Date.now() + 5000);
    utimesSync(join(root, 'p1', 'index.mjs'), later, later);
    const after = computeDirSig(root, 'p1');

    // 判据是内容哈希，不是 mtime：只动时间戳而内容一字未改时不该重载。
    // 这条断言锁住的就是「touch 不触发重载」——早期用 size+mtime 时会误触发。
    assert.equal(after, before, '只改 mtime 不应改变指纹');

    // 而且内容哈希必须仍然对真实改动敏感：改一个字节就要变
    writeFileSync(join(root, 'p1', 'index.mjs'), 'y\n');
    assert.notEqual(computeDirSig(root, 'p1'), before, '改内容必须变（同长度也要变）');
  });
});

test('子目录计入，点开头的隐藏项忽略', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'p1'));
    writeFileSync(join(root, 'p1', 'index.mjs'), 'x\n');
    const base = computeDirSig(root, 'p1');

    mkdirSync(join(root, 'p1', 'lib'), { recursive: true });
    writeFileSync(join(root, 'p1', 'lib', 'util.js'), 'y\n');
    const withSub = computeDirSig(root, 'p1');
    assert.ok(withSub.includes('lib/util.js'), '子目录文件应计入指纹');
    assert.notEqual(withSub, base, '子目录新增必须变');

    mkdirSync(join(root, 'p1', '.cache'), { recursive: true });
    writeFileSync(join(root, 'p1', '.cache', 'junk.bin'), 'zzz\n');
    assert.equal(computeDirSig(root, 'p1'), withSub, '点开头目录应被忽略');

    writeFileSync(join(root, 'p1', '.env'), 'SECRET=1\n');
    assert.equal(computeDirSig(root, 'p1'), withSub, '点开头文件应被忽略');
  });
});

test('目录被删掉不抛错', () => {
  withTempDir((root) => {
    mkdirSync(join(root, 'p2'));
    assert.equal(typeof computeDirSig(root, 'p2'), 'string');
    rmSync(join(root, 'p2'), { recursive: true, force: true });
    assert.equal(computeDirSig(root, 'p2'), '', '目录删除后应静默返回空串');
  });
});
