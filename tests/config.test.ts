/**
 * 配置加载与校验的测试。
 *
 * 两个必须守住的点：
 * ① **优先级**：环境变量 > config.json > 默认值。搞反了会出现「改了 config.json
 *    不生效」这种最难查的问题——因为被环境变量压着。
 * ② **缓存**：`loadConfig()` 第二次直接返回同一对象。测试之间必须 resetConfig()，
 *    否则后一条会读到前一条的结果，测试就变成互相污染。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, validateConfig, resetConfig } from '../src/core/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'qqh-cfg-'));
const cfgPath = (name: string) => join(dir, name);

const ENV_KEYS = [
  'QQH_ONEBOT_URL',
  'QQH_ONEBOT_TOKEN',
  'QQH_ONEBOT_SELF_ID',
  'QQH_OFFICIAL_APP_ID',
  'QQH_OFFICIAL_SECRET',
  'QQH_OFFICIAL_INTENTS',
  'QQH_LOG_LEVEL',
] as const;

/** 每个测试前后都清干净：缓存 + 环境变量，任何残留都会让下一条失真。 */
function clean() {
  resetConfig();
  for (const k of ENV_KEYS) delete process.env[k];
}

test.after(() => {
  clean();
  rmSync(dir, { recursive: true, force: true });
});

test('配置文件不存在时用默认值', () => {
  clean();
  const cfg = loadConfig(cfgPath('does-not-exist.json'));
  // 默认 WS 地址是协议端的 3001，不是 6700（6700 是 kakake 独占的）
  assert.equal(cfg.onebot.url, 'ws://127.0.0.1:3001/');
  assert.ok(cfg.official.intents > 0, '默认 intents 不能是 0，否则收不到事件');
  // 三个位缺一不可：
  //   1<<24 GROUP_MEMBER_EVENT —— 群成员进出 + 用户申请入群。少了它
  //         GROUP_JOIN_REQUEST 永远收不到，而且表现是「完全没有日志」，最难查。
  //   1<<25 GROUP_AND_C2C_EVENT —— 群消息 / 单聊消息
  //   1<<26 INTERACTION —— 按钮、快捷菜单等互动
  assert.equal(cfg.official.intents, (1 << 24) | (1 << 25) | (1 << 26));
  assert.equal(cfg.official.intents, 117440512);
  clean();
});

test('配置文件覆盖默认值', () => {
  clean();
  const p = cfgPath('basic.json');
  writeFileSync(p, JSON.stringify({ onebot: { url: 'ws://127.0.0.1:9999/' } }), 'utf8');
  const cfg = loadConfig(p);
  assert.equal(cfg.onebot.url, 'ws://127.0.0.1:9999/');
  clean();
});

test('配置是深合并，不是整段替换', () => {
  clean();
  const p = cfgPath('deep.json');
  // 只写 onebot.token，onebot.url 必须还保留默认值
  writeFileSync(p, JSON.stringify({ onebot: { token: 'abc' } }), 'utf8');
  const cfg = loadConfig(p);
  assert.equal(cfg.onebot.token, 'abc');
  assert.equal(cfg.onebot.url, 'ws://127.0.0.1:3001/', '没写的键不能被整段覆盖掉');
  clean();
});

test('环境变量优先级高于配置文件', () => {
  clean();
  const p = cfgPath('env.json');
  writeFileSync(p, JSON.stringify({ onebot: { token: 'from-file' } }), 'utf8');
  process.env.QQH_ONEBOT_TOKEN = 'from-env';
  const cfg = loadConfig(p);
  assert.equal(cfg.onebot.token, 'from-env', '环境变量必须赢');
  clean();
});

test('环境变量名是 QQH_OFFICIAL_SECRET，不是 CLIENT_SECRET', () => {
  clean();
  process.env.QQH_OFFICIAL_SECRET = 'secret-from-env';
  const cfg = loadConfig(cfgPath('none1.json'));
  assert.equal(cfg.official.clientSecret, 'secret-from-env');
  // 写成 QQH_OFFICIAL_CLIENT_SECRET 是不生效的（踩过这个坑）
  clean();
  process.env.QQH_OFFICIAL_CLIENT_SECRET = 'wrong-name';
  const cfg2 = loadConfig(cfgPath('none2.json'));
  assert.equal(cfg2.official.clientSecret, '', '错误的环境变量名不该被读取');
  delete process.env.QQH_OFFICIAL_CLIENT_SECRET;
  clean();
});

test('intents 环境变量会转成数字', () => {
  clean();
  // 环境变量天生是字符串，不转数字会导致位运算和比较全部失效
  process.env.QQH_OFFICIAL_INTENTS = String((1 << 25) | (1 << 26));
  const cfg = loadConfig(cfgPath('none3.json'));
  assert.equal(typeof cfg.official.intents, 'number');
  assert.equal(cfg.official.intents, (1 << 25) | (1 << 26));
  clean();
});

test('配置文件 JSON 坏了要抛错，不能静默用默认值', () => {
  clean();
  const p = cfgPath('broken.json');
  writeFileSync(p, '{ this is not json', 'utf8');
  // 静默退回默认值会让「配置写错了」表现成「配置没生效」，极难排查
  assert.throws(() => loadConfig(p), /配置文件解析失败/);
  clean();
});

test('loadConfig 有缓存：两次返回同一个对象', () => {
  clean();
  const p = cfgPath('cache.json');
  writeFileSync(p, JSON.stringify({ onebot: { token: 'first' } }), 'utf8');
  const a = loadConfig(p);
  // 中途改文件，不 reset 就读不到
  writeFileSync(p, JSON.stringify({ onebot: { token: 'second' } }), 'utf8');
  const b = loadConfig(p);
  assert.equal(a, b, '同一对象引用');
  assert.equal(b.onebot.token, 'first', '缓存没失效，读到的还是旧值');
  clean();
});

test('resetConfig 之后重新读文件', () => {
  clean();
  const p = cfgPath('reset.json');
  writeFileSync(p, JSON.stringify({ onebot: { token: 'first' } }), 'utf8');
  assert.equal(loadConfig(p).onebot.token, 'first');
  writeFileSync(p, JSON.stringify({ onebot: { token: 'second' } }), 'utf8');
  resetConfig();
  assert.equal(loadConfig(p).onebot.token, 'second');
  clean();
});

test('validateConfig：四项齐全返回空数组', () => {
  const cfg = {
    onebot: { url: 'ws://x/', token: 't', selfId: '1' },
    official: { appId: 'a', clientSecret: 's', intents: 1, sandbox: false },
    mapping: { file: 'data/x.json', pairWindowMs: 5000, queueSize: 200 },
    log: { level: 'info' as const },
  };
  assert.deepEqual(validateConfig(cfg as never), []);
});

test('validateConfig：逐项报出缺失字段', () => {
  const cfg = {
    onebot: { url: '', token: '', selfId: '1' },
    official: { appId: '', clientSecret: '', intents: 1, sandbox: false },
    mapping: { file: 'data/x.json', pairWindowMs: 5000, queueSize: 200 },
    log: { level: 'info' as const },
  };
  const missing = validateConfig(cfg as never);
  assert.deepEqual(missing, [
    'onebot.url',
    'onebot.token',
    'official.appId',
    'official.clientSecret',
  ]);
});

test('validateConfig 不检查 selfId（可选）', () => {
  const cfg = {
    onebot: { url: 'ws://x/', token: 't', selfId: '' },
    official: { appId: 'a', clientSecret: 's', intents: 1, sandbox: false },
    mapping: { file: 'data/x.json', pairWindowMs: 5000, queueSize: 200 },
    log: { level: 'info' as const },
  };
  // selfId 空着能跑（只是 isSelf 判断会退化成看 ev.self_id），不该拦住启动
  assert.deepEqual(validateConfig(cfg as never), []);
});
