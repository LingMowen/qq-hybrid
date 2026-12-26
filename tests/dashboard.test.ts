import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { snapshot, dashboardServer } from '../src/dashboard/index.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'qq-dashboard-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  function put(file: string, value: unknown) {
    const path = join(root, file);
    mkdirSync(dirname(path), {recursive:true});
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return {root, put};
}

test('只输出展示字段，按目录名读停用名单，按群合并设置', async t => {
  const {root, put} = fixture(t);
  put('config.json', {plugin:{disabled:['demo'], config:{private:'SENSITIVE'}}, mapping:{file:'data/map.json'}});
  put('plugins/demo/plugin.json', {displayName:'示例',version:'1.0', defaults:{value:'SENSITIVE'}});
  put('plugins/_ignore/plugin.json', {displayName:'SENSITIVE'});
  put('data/map.json', {groups:{123456:{group_id:'123456',group_openid:'SENSITIVE', capability:'L2',evidence:'SENSITIVE'}},users:{SENSITIVE:true}});
  put('data/version-monitor-settings.json', {groups:{123456:{menu:false,mentionAll:true,renderMode:'image'}, 234567:{}}});
  const s = await snapshot(root);
  assert.equal(s.plugins.length,1);
  assert.equal(s.plugins[0].enabled,false);
  assert.equal(s.plugins[0].name,'示例');
  assert.deepEqual(s.groups, [
    {id:'123456',level:'L2',mapped:true,menu:false,mentionAll:true,mode:'image'},
    {id:'234567',level:null,mapped:false,menu:true,mentionAll:false,mode:'text'},
  ]);
  assert.doesNotMatch(JSON.stringify(s),/SENSITIVE/);
});

test('按文件顺序跨午夜覆盖通道状态，忽略普通消息和连接细节', async t => {
  const {root, put} = fixture(t);
  put('config.json', {log:{file:'other.log'}});
  put('other.log', [
    '23:59:54.005 INFO  [ob] 已连接 ws://SENSITIVE',
    '23:59:58.000 INFO  [core] 状态 {"onebot":"disconnected","official":"ready"}',
    '00:00:02.000 INFO  [ob] 已连接 ws://SENSITIVE',
    '00:00:03.000 WARN  [off] WS 断开 (code=1000)',
    '00:00:04.012 INFO  [ob] 收到 群 123456: SENSITIVE',
  ].join('\n'));
  const s = await snapshot(root);
  assert.equal(s.channels.onebot.state,'connected');
  assert.equal(s.channels.onebot.time,'00:00:02');
  assert.deepEqual(
    {inbound5:s.channels.onebot.inbound5, inbound60:s.channels.onebot.inbound60, last:s.channels.onebot.last},
    {inbound5:1, inbound60:1, last:'00:00:04'},
  );
  assert.equal(s.channels.official.state,'disconnected');
  assert.equal(s.channels.official.time,'00:00:03');
  assert.equal(s.channels.official.inbound60,0);
  assert.equal(s.logSpanMinutes,0);
  assert.equal(s.events.length,5);
  assert.doesNotMatch(JSON.stringify(s),/SENSITIVE|123456/);
});

test('配置缺失或破损时保留未知状态与提示', async t => {
  const {root,put} = fixture(t);
  put('plugins/demo/plugin.json',{name:'demo'});
  put('data/group-links.json',{groups:{12345:{group_id:'12345',group_openid:'private',capability:'L1'}}});
  put('data/version-monitor-settings.json','{');
  const s = await snapshot(root);
  assert.equal(s.plugins[0].enabled,null);
  assert.equal(s.channels.official.state,'unknown');
  assert.equal(s.groups[0].menu,null);
  assert.ok(s.warnings.length >= 3);
});

test('只读服务提供页面与快照，拒绝其他文件和写请求',async t => {
  const {root,put} = fixture(t);
  put('web/index.html','<title>QQ Hybrid</title>');
  put('config.json',{});
  const server = dashboardServer(root);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {server.close();});
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  assert.match(await (await fetch(url)).text(),/QQ Hybrid/);
  const res = await fetch(url+'/api/snapshot');
  assert.equal(res.status,200);
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.equal((await res.json()).channels.onebot.state,'unknown');
  for (const path of ['/config.json','/.env','/assets/..%2fconfig.json','/src/main.ts']) {
    assert.equal((await fetch(url+path)).status,404);
  }
  assert.equal((await fetch(url+'/api/snapshot',{method:'POST'})).status,405);
  assert.equal((await fetch(url+'/api/snapshot',{headers:{Origin:'https://example.org'}})).status,403);
});
