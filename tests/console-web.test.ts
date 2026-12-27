import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dashboardServer } from '../src/dashboard/index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function list(dir: string): string[] {
  return readdirSync(join(root, 'web', dir), { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? list(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
}
const files = list('');

test('控制台的每个文件都能由面板服务发出，互相引用的文件都存在', async (t) => {
  const server = dashboardServer(root);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  for (const file of files) {
    const res: Response = await fetch(`http://127.0.0.1:${address.port}${file}`);
    assert.equal(res.status, 200, file);
    await res.arrayBuffer();
  }
  for (const file of files.filter((f) => f.endsWith('.js'))) {
    const source = readFileSync(join(root, 'web', file), 'utf8');
    for (const [, ref] of source.matchAll(/from '(\.[^']+)'/g)) {
      assert.ok(files.includes(posix.join(posix.dirname(file), ref!)), `${file} 引用了不存在的 ${ref}`);
    }
  }
});

test('控制台默认是演示模式，不会在没有后端时假装连上真机器人', () => {
  assert.match(readFileSync(join(root, 'web/index.html'), 'utf8'), /name="console-mode" content="demo"/);
});
