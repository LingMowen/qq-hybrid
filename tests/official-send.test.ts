/**
 * 官方发送端的响应处理与重试策略。
 *
 * 这里测的两条都是「静默错误」，出错时不报异常、只是行为错：
 *
 *   1. 网关/WAF 返回 `200 + HTML` 时，如果按成功处理，调用方以为发出去了，
 *      日志也写「OK」，但群里一个字节都没到。
 *   2. 主动消息（不带 msg_id）在网络层重试，会让同一句话上屏两次。
 *      被动回复有 msg_id + msg_seq 联合防重所以安全，主动消息没有。
 *
 * 两条都只能靠真实 HTTP 响应才能验出来，所以用本地服务器把 apiBase 指过去。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { OfficialSender } from '../src/send/official.ts';
import type { TokenManager } from '../src/core/token.ts';
import type { MappingStore } from '../src/route/mapping.ts';
import { initLog } from '../src/core/log.ts';

initLog({ level: 'error' });

const GROUP_ID = '1106748379';
const GROUP_OPENID = 'C647DE8F888E91E0F59AF15719946A7B';

/** 只提供 `authHeader()`，`request()` 只用到这一个方法。 */
const fakeTokens = {
  authHeader: async () => 'QQBot fake-token-for-test',
} as unknown as TokenManager;

const fakeMapping = {
  byGroupId: (id: string) =>
    id === GROUP_ID
      ? { group_id: GROUP_ID, group_openid: GROUP_OPENID, capability: 'L1' as const }
      : undefined,
} as unknown as MappingStore;

interface Harness {
  apiBase: string;
  /** 已收到的请求数。 */
  count: () => number;
  close: () => Promise<void>;
}

/**
 * 起一个本地服务器，每个请求都交给 handler 决定怎么回。
 *
 * `destroy` 用来模拟「请求到了服务端、响应在路上丢了」——fetch 会抛
 * `TypeError: fetch failed`，这正是 `fetchWithTimeout` 会重试的那一类。
 */
async function startServer(
  handler: (n: number, res: import('node:http').ServerResponse) => void | 'destroy'
): Promise<Harness> {
  let n = 0;
  const server: Server = createServer((req, res) => {
    n += 1;
    // 把请求体读掉，否则连接不会正常结束
    req.resume();
    const verdict = handler(n, res);
    if (verdict === 'destroy') {
      req.socket.destroy();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    apiBase: `http://127.0.0.1:${port}`,
    count: () => n,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

function makeSender(apiBase: string, onSent?: (g: string, t: string) => void): OfficialSender {
  return new OfficialSender({ tokens: fakeTokens, mapping: fakeMapping, apiBase, onSent });
}

test('正常 JSON 响应：ok 且带 messageId', async () => {
  const h = await startServer((_n, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'MSG123', timestamp: '2026-12-11T12:00:00Z' }));
  });
  try {
    const sender = makeSender(h.apiBase);
    const r = await sender.sendGroup(GROUP_ID, '你好');
    assert.equal(r.ok, true);
    assert.equal(r.messageId, 'MSG123');
    assert.equal(h.count(), 1);
  } finally {
    await h.close();
  }
});

test('204 无响应体：按成功处理（撤回等接口就是这个形态）', async () => {
  const h = await startServer((_n, res) => {
    res.writeHead(204);
    res.end();
  });
  try {
    const sender = makeSender(h.apiBase);
    const r = await sender.sendGroup(GROUP_ID, '你好');
    assert.equal(r.ok, true);
    assert.equal(r.messageId, undefined);
  } finally {
    await h.close();
  }
});

test('200 + HTML 错误页：必须判失败，不能假装发出去了', async () => {
  const sent: string[] = [];
  const h = await startServer((_n, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>');
  });
  try {
    const sender = makeSender(h.apiBase, (g) => sent.push(g));
    const r = await sender.sendGroup(GROUP_ID, '你好');
    assert.equal(r.ok, false, '非 JSON 响应不能返回 ok:true');
    assert.match(String(r.error), /响应不是 JSON/);
    // 没真发出去，就不能上报 onSent（上层会据此抑制回声、记配额）
    assert.deepEqual(sent, []);
  } finally {
    await h.close();
  }
});

test('业务错误码 err_code 非 0：判失败', async () => {
  const h = await startServer((_n, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 0, err_code: 40034024, message: 'msg_id 无效或越权' }));
  });
  try {
    const sender = makeSender(h.apiBase);
    const r = await sender.sendGroup(GROUP_ID, '你好');
    assert.equal(r.ok, false);
  } finally {
    await h.close();
  }
});

test('主动消息网络层失败：只请求 1 次，绝不重试', async () => {
  const h = await startServer(() => 'destroy');
  try {
    const sender = makeSender(h.apiBase);
    const r = await sender.sendGroup(GROUP_ID, '主动消息');
    assert.equal(r.ok, false);
    // 重发一次就是同一句话在群里出现两次
    assert.equal(h.count(), 1, '主动消息不能重试');
  } finally {
    await h.close();
  }
});

test('被动回复网络层失败：重试 1 次（msg_id 联合防重，重发安全）', async () => {
  const h = await startServer(() => 'destroy');
  try {
    const sender = makeSender(h.apiBase);
    const r = await sender.sendGroup(GROUP_ID, '被动回复', { msgId: 'PARENT_MSG_ID' });
    assert.equal(r.ok, false);
    assert.equal(h.count(), 2, '被动回复应重试 1 次');
  } finally {
    await h.close();
  }
});


test('bot_state 明确非群成员会撤销旧在群状态，服务故障保留原状态', async () => {
  const { GroupAccess } = await import('../src/route/group-access.ts');
  for (const scenario of [
    { status: 400, body: { code: 11293, message: '鉴权失败，机器人非群成员' }, allowed: false },
    { status: 400, body: { code: 40034101, message: '机器人非群成员' }, allowed: false },
    { status: 503, body: { code: 11293, message: '服务故障' }, allowed: true },
    { status: 401, body: { code: 11244, message: 'token 失效' }, allowed: true },
  ]) {
    const h = await startServer((_n, res) => {
      res.writeHead(scenario.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(scenario.body));
    });
    try {
      const sender = makeSender(h.apiBase);
      const access = new GroupAccess(fakeMapping, async (openid) => {
        const state = await sender.getBotState(openid);
        return state ? Boolean(state.memberOpenid) : undefined;
      });
      access.observe(GROUP_OPENID, true);
      (access as any).states.get(GROUP_OPENID).expires = 0;
      assert.equal(await access.allows(GROUP_ID), scenario.allowed, JSON.stringify(scenario));
    } finally { await h.close(); }
  }
});


test('指令面板 HTTP 200 的业务错误必须返回失败并保留原因', async () => {
  const h = await startServer((_n, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 30013, err_code: 40030013, message: '面板元素名称不能超过 14 个字符' }));
  });
  try {
    const sender = makeSender(h.apiBase);
    const r = await sender.createCommandPanel({ scope: 'group', targetType: 'all', items: [{ type: 'command', name: '设置' }] });
    assert.equal(r.ok, false);
    assert.match(r.error!, /30013.*面板元素名称/);
    const updated = await sender.updateCommandPanel('p_test', [{ type: 'command', name: '设置' }]);
    assert.equal(updated.ok, false);
  } finally { await h.close(); }
});

test('指令面板非 JSON 和缺 panel_id 的响应不能报告注册成功', async () => {
  for (const body of ['<html>Bad Gateway</html>', '{}']) {
    const h = await startServer((_n, res) => { res.writeHead(200); res.end(body); });
    try {
      const r = await makeSender(h.apiBase).createCommandPanel({ scope: 'group', targetType: 'all', items: [{ type: 'command', name: '设置' }] });
      assert.equal(r.ok, false, body);
      assert.ok(r.error);
    } finally { await h.close(); }
  }
});


test('官方指令面板列表从实测 records 字段返回已注册面板', async () => {
  const h = await startServer((_n, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ records: [{ panel_id: 'p_registered', scope: 'group', target_type: 'specific', panel: { items: [{ type: 'command', name: '设置' }] } }], is_end: true }));
  });
  try {
    const panels = await makeSender(h.apiBase).listCommandPanels('group');
    assert.equal(panels.length, 1);
    assert.equal(panels[0].panel_id, 'p_registered');
    assert.equal(panels[0].panel?.items?.[0].name, '设置');
  } finally { await h.close(); }
});
