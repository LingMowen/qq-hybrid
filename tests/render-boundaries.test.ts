import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { win32 } from 'node:path';
import * as url from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../src/render/chrome.ts', import.meta.url), 'utf8');
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const png = Buffer.from('fixture-png');

/** 执行真实渲染源码；只有外部边界使用替身，不启动浏览器、联网或写真实文件。 */
function fixture(options: {
  writeError?: boolean;
  outputError?: boolean;
  mkdirError?: boolean;
  occupied?: boolean;
  spawnError?: boolean;
  spawnThrow?: boolean;
  openDelay?: number;
  captureDelay?: number;
  fetchDelay?: number;
  hang?: 'port' | 'body' | 'open' | 'capture';
  wrongPage?: boolean;
  onlyWrongPage?: boolean;
} = {}) {
  const files = new Map<string, unknown>();
  const removed: string[] = [], writes: string[] = [], errors: string[] = [];
  const launches: string[][] = [], sockets: FakeSocket[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const children: (EventEmitter & { killed: boolean; kill(): void })[] = [];
  const unhandled: unknown[] = [];
  const later = (fn: () => void, ms = 0) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer); return timer;
  };
  const clear = (timer: ReturnType<typeof setTimeout>) => { clearTimeout(timer); timers.delete(timer); };
  class FakeSocket extends EventTarget {
    closed = false;
    readonly address: string;
    constructor(address: string) {
      super(); this.address = address; sockets.push(this);
      if (options.hang !== 'open') later(() => this.dispatchEvent(new Event('open')), options.openDelay);
    }
    send(text: string) {
      const { id, method, params } = JSON.parse(text);
      assert.equal(method, 'Page.captureScreenshot');
      assert.equal(params.captureBeyondViewport, true);
      if (options.hang !== 'capture') later(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id, result: { data: png.toString('base64') } }),
      })), options.captureDelay);
    }
    close() { this.closed = true; }
  }
  const rootUrl = 'file:///C:/render%20%23%3F%25/%E4%B8%AD%E6%96%87/src/render/chrome.ts';
  const js = ts.transpileModule(source.replaceAll('import.meta.url', JSON.stringify(rootUrl)), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as { renderHtmlToPng: (html: string, out: string, opts?: Record<string, number>) => Promise<Buffer | undefined> } };
  const context = {
    module, exports: module.exports, Buffer, URL, WebSocket: FakeSocket,
    AbortController, AbortSignal, setTimeout: later, clearTimeout: clear,
    fetch: async (address: string) => {
      if (address.endsWith('/json/version')) {
        if (options.hang === 'port') return new Promise(() => {});
        if (options.occupied) return { ok: true };
        throw new Error('ECONNREFUSED fixture');
      }
      if (options.fetchDelay) await new Promise<void>(r => later(r, options.fetchDelay));
      return { ok: true, json: async () => {
        if (options.hang === 'body') return new Promise(() => {});
        const html = launches.at(-1)?.at(-1);
        const correct = { id: 'correct', type: 'page', url: html, webSocketDebuggerUrl: 'ws://fixture/correct' };
        const wrong = { id: 'wrong', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://fixture/wrong' };
        return options.onlyWrongPage ? [wrong] : options.wrongPage ? [wrong, correct] : [correct];
      } };
    },
    require: (id: string) => {
      if (id === 'node:fs') return {
        existsSync: () => true,
        mkdirSync: () => { if (options.mkdirError) throw new Error('mkdir fixture'); },
        writeFileSync: (path: string, data: unknown) => {
          writes.push(path);
          if (options.writeError) throw new Error('write fixture');
          if (options.outputError && path.endsWith('.png')) throw new Error('output fixture');
          files.set(path, data);
        },
        readFileSync: (path: string) => files.get(path),
        rmSync: (path: string) => { removed.push(path); files.delete(path); },
      };
      if (id === 'node:path') return win32;
      if (id === 'node:url') return url;
      if (id === '../core/log.ts') return { log: { render: { info() {}, error: (...args: unknown[]) => errors.push(JSON.stringify(args)) } } };
      if (id === 'node:child_process') return { spawn: (_exe: string, args: string[]) => {
        if (options.spawnThrow) throw new Error('spawn fixture');
        launches.push(args);
        const child = Object.assign(new EventEmitter(), { killed: false, kill() { this.killed = true; } });
        children.push(child);
        if (options.spawnError) later(() => {
          try { child.emit('error', new Error('ENOENT fixture')); } catch (e) { unhandled.push(e); }
        });
        return child;
      } };
      return require(id);
    },
  };
  vm.runInNewContext(js, context, { filename: 'chrome-fixture.cjs' });
  return {
    render: module.exports.renderHtmlToPng, files, removed, writes, launches, sockets, children, errors, unhandled,
    close() { for (const timer of timers) clearTimeout(timer); timers.clear(); },
  };
}

async function bounded(promise: Promise<unknown>, ms = 100): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise(r => { timer = setTimeout(() => r('hung'), ms); })]); }
  finally { clearTimeout(timer); }
}

test('特殊字符路径生成可还原的 file URL，并保存完整截图', async t => {
  const f = fixture(); t.after(() => f.close());
  assert.deepEqual(await f.render('<p>hello</p>', 'out.png', { settleMs: 0, timeoutMs: 100 }), png);
  const fileUrl = new URL(f.launches[0].at(-1)!);
  assert.equal(fileUrl.hash, ''); assert.equal(fileUrl.search, '');
  assert.equal(fileUrl.pathname.includes('%23%3F%25'), true);
  assert.equal(fileUrl.pathname.includes('%20'), true);
  assert.equal(decodeURIComponent(fileUrl.pathname).includes('render #?%'), true);
  assert.equal(f.removed.length, 1); assert.equal(f.children[0].killed, true); assert.equal(f.sockets[0].closed, true);
});

for (const kind of ['writeError', 'mkdirError', 'outputError', 'occupied', 'spawnThrow'] as const) {
  test(`${kind} 失败返回 undefined，清理临时文件`, async t => {
    const f = fixture({ [kind]: true }); t.after(() => f.close());
    assert.equal(await f.render('<p>x</p>', 'out.png', { timeoutMs: 30, settleMs: 0 }), undefined);
    assert.equal(f.errors.length > 0, true);
    assert.equal(f.files.size, 0);
  });
}

test('spawn 异步 error 被消费并返回 undefined', async t => {
  const f = fixture({ spawnError: true }); t.after(() => f.close());
  assert.equal(await f.render('<p>x</p>', 'out.png', { timeoutMs: 40, settleMs: 0 }), undefined);
  assert.deepEqual(f.unhandled, []); assert.equal(f.files.size, 0); assert.equal(f.children[0].killed, true);
});

test('只连接本次 HTML 对应的 page，忽略更早的其它页面', async t => {
  const f = fixture({ wrongPage: true }); t.after(() => f.close());
  assert.deepEqual(await f.render('<p>x</p>', 'out.png', { timeoutMs: 100, settleMs: 0 }), png);
  assert.equal(f.sockets[0].address, 'ws://fixture/correct');
});

test('只有其它页面时超时失败，不连接错误的 page', async t => {
  const f = fixture({ onlyWrongPage: true }); t.after(() => f.close());
  assert.equal(await bounded(f.render('<p>x</p>', 'out.png', { timeoutMs: 15, settleMs: 0 })), undefined);
  assert.equal(f.sockets.length, 0); assert.equal(f.files.size, 0); assert.equal(f.children[0].killed, true);
});

for (const hang of ['port', 'body', 'open', 'capture'] as const) {
  test(`timeoutMs 覆盖 ${hang} 阶段的无限等待`, async t => {
    const f = fixture({ hang }); t.after(() => f.close());
    assert.equal(await bounded(f.render('<p>x</p>', 'out.png', { timeoutMs: 15, settleMs: 0 })), undefined);
    assert.equal(f.files.size, 0); assert.equal(f.launches.length === 0 || f.children[0].killed, true);
    assert.equal(f.sockets.every(s => s.closed), true);
  });
}

test('timeoutMs 是启动、连接、稳定及截图共享的总预算', async t => {
  const f = fixture({ fetchDelay: 8, openDelay: 8, captureDelay: 8 }); t.after(() => f.close());
  assert.equal(await bounded(f.render('<p>x</p>', 'out.png', { timeoutMs: 25, settleMs: 15 })), undefined);
  await sleep(35);
  assert.equal(f.writes.filter(p => p.endsWith('.png')).length, 0);
  assert.equal(f.files.size, 0); assert.equal(f.children[0].killed, true);
});

test('失败不打断串行队列，后续请求继续使用固定 profile', async t => {
  const f = fixture(); t.after(() => f.close());
  const first = f.render('<p>timeout</p>', 'first.png', { timeoutMs: 10, settleMs: 40 });
  const second = f.render('<p>ok</p>', 'second.png', { timeoutMs: 100, settleMs: 0 });
  assert.equal(await first, undefined); assert.deepEqual(await second, png);
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[0].find(a => a.startsWith('--user-data-dir=')), f.launches[1].find(a => a.startsWith('--user-data-dir=')));
  assert.equal(f.children.every(c => c.killed), true);
});
