import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const tick = () => new Promise(r => setImmediate(r));
const cfg = { onebot: { url: 'ws://offline.invalid', token: 'fixture-only' }, official: { appId: '', clientSecret: '' }, mapping: { file: 'missing.json' }, plugin: { dir: 'plugins' }, log: { level: 'error' } };
function source(file: string) {
  return fs.readFileSync(new URL(file, root), 'utf8').replace(/^import .*?;\r?\n/gm, '').replace(/import\.meta\.url/g, JSON.stringify(new URL(file, root).href));
}

test('status 只输出明确非实时的本地状态，不构造核心/初始化日志/联网', async () => {
  const output: string[] = [];
  let forbidden = 0;
  const fail = () => { forbidden++; throw new Error('status side effect'); };
  const context = { console: { log: (x: string) => output.push(x) }, process: { argv: ['node', 'main.ts', 'status'], env: {}, chdir() {}, on: fail, exit: fail }, existsSync: () => false, readFileSync: () => '{"groups":{"123":{"groupId":"123","groupOpenid":"fixture"}}}', dirname: () => '.', resolve: (...a: string[]) => a.join('/'), fileURLToPath: () => '.', loadConfig: () => cfg, validateConfig: () => [], initLog: fail, closeLog: fail, log: { core: { error() {} } }, HybridCore: class { constructor() { fail(); } }, setTimeout: fail, setInterval: fail };
  const js = ts.transpileModule(source('src/main.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText.replace(/^export {};?$/gm, '');
  vm.runInNewContext(js, context);
  await tick();
  assert.equal(forbidden, 0);
  const state = JSON.parse(output.join(''));
  assert.equal(state.realtime, false);
  assert.equal(state.mapping.groups, 1);
  assert.match(state.note, /静态|非实时/);
  assert(!JSON.stringify(state).includes('fixture-only'));
});

for (const file of ['scripts/probe-new-methods.mjs', 'scripts/simulate-selfcheck.mjs']) {
  test(`${file} 认证来自配置且不在 URL 中泄露`, async () => {
    let configured = false;
    let safeUrl = false;
    const stop = new Error('offline boundary');
    class Socket {
      constructor(url: string, options?: { headers?: { Authorization?: string } }) {
        safeUrl = !url.includes('access_token');
        configured = options?.headers?.Authorization === 'Bearer fixture-only';
        throw stop;
      }
    }
    const code = source(file).replace(/const mod = await import\([^;]+;/, 'const mod = {};');
    const result = vm.runInNewContext(`(async () => { ${code}\n })()`, { WebSocket: Socket, loadConfig: () => cfg, URL, console, process: { env: {} } });
    await assert.rejects(result);
    assert.equal(configured, true, 'WebSocket 应读取配置凭据');
    assert.equal(safeUrl, true, '认证信息应放在 Authorization 头');
  });
}

for (const scenario of ['success', 'business-failure', 'empty-group', 'close'] as const) {
  test(`verify-member ${scenario} 正确退出并清理全部 pending timer`, async () => {
    const timers = new Set<object>();
    const exits: number[] = [];
    const output: string[] = [];
    class Socket {
      onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void; onerror?: (e: unknown) => void;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      close() {}
      send(raw: string) {
        const request = JSON.parse(raw);
        if (scenario === 'close') { queueMicrotask(() => this.onclose?.()); return; }
        const data = request.action === 'get_group_list' ? (scenario === 'empty-group' ? [] : [{ group_id: 123, group_name: 'fixture' }]) : request.action === 'get_group_member_list' ? [{ user_id: 456, role: 'owner', nickname: 'fixture' }] : {};
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: request.echo, status: scenario === 'business-failure' ? 'failed' : 'ok', retcode: scenario === 'business-failure' ? 1 : 0, data }) }));
      }
    }
    const context = { URL, WebSocket: Socket, queueMicrotask, console: { log: (...a: unknown[]) => output.push(a.join(' ')), error: (...a: unknown[]) => output.push(a.join(' ')) }, process: { env: { QQH_ONEBOT_TOKEN: 'fixture-only' }, exitCode: 0, exit: (n: number) => exits.push(n) }, loadConfig: () => cfg, readFileSync: () => 'QQH_ONEBOT_TOKEN=fixture-only', setTimeout: () => { const t = {}; timers.add(t); return t; }, clearTimeout: (t: object) => timers.delete(t) };
    vm.runInNewContext(source('scripts/verify-member.mjs'), context);
    for (let i = 0; i < 12; i++) await tick();
    const code = exits.at(-1) ?? context.process.exitCode;
    assert.equal(code, scenario === 'success' ? 0 : 1);
    assert.equal(timers.size, 0);
    assert(!output.join('').includes('fixture-only'));
  });
}

test('停机清理失败时关闭日志并返回非零退出码', async () => {
  const exits: number[] = [];
  const errors: string[] = [];
  const signals = new Map<string, () => Promise<void>>();
  let closed = false;
  const context = {
    process: {
      argv: ['node', 'main.ts'], chdir() {},
      on: (name: string, fn: () => Promise<void>) => signals.set(name, fn),
      exit: (code: number) => { assert.equal(closed, true); exits.push(code); },
    },
    dirname: () => '.', resolve: () => '.', fileURLToPath: () => '.',
    loadConfig: () => cfg, validateConfig: () => [], initLog() {}, closeLog: () => { closed = true; },
    log: { core: { info() {}, error: (msg: string) => errors.push(msg) } },
    setInterval: () => ({ unref() {} }), clearInterval() {},
    HybridCore: class {
      onMessage_() {}
      async start() {}
      async stop() { throw new Error('cleanup fixture'); }
    },
  };
  const js = ts.transpileModule(
    source('src/main.ts').replace("const { HybridCore } = await import('./core/index.ts');", ''),
    { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } },
  ).outputText.replace(/^export {};?$/gm, '');
  await vm.runInNewContext(js, context);
  const shutdown = signals.get('SIGTERM');
  assert.ok(shutdown);
  await shutdown();
  await tick();
  assert.deepEqual(errors, ['停机失败']);
  assert.deepEqual(exits, [1]);
});
