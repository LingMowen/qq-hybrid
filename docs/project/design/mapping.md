# 群号 ↔ group_openid 映射

当前实现以 `src/route/mapping.ts`、`src/core/index.ts` 和 `src/types/index.ts` 为准。2026-12-13 已停用双路同文自动绑定。

## 1. 标识与证据

OneBot 提供数字群号字符串 `groupId`，官方提供 `groupOpenid`。官方接口没有群号换 openid 的查询接口；`GROUP_ADD_ROBOT` 也不给群号。

**同文、相近时间和随机挑战均只提供线索，不自动建立群或用户映射。** 相同文本可能出现在多个群；nonce 也能被复制转发。`MappingStore.feed()` 记录证据与诊断候选，始终返回 `undefined`，不写路由。

进群事件只更新官方机器人在该 openid 群中的成员关系，不能单凭时间接近推导出数字群号。

## 2. 实际可调用的确认入口

这些是受信任宿主/运维代码的方法，当前没有对应的群聊指令或命令行子命令：

| HybridCore 方法 | MappingStore 方法 | 结果 |
|---|---|---|
| `issueMappingChallenge(groupId, ttlMs?)` | `issueChallenge(groupId, ttlMs?)` | 返回 `{nonce, expiresAt}`，不发送消息、不建绑定 |
| `pendingMappingChallenges()` | `pendingChallenges()` | 返回待核对的 `ChallengeCandidate[]`，不改变路由 |
| `confirmMapping(input, {force?})` | `confirmMapping(input, {force?})` | 显式写入群映射，返回 `{ok, reason?}` |

`confirmGroup` 是 MappingStore 的兼容别名。业务插件不负责创建映射。

在同一个已运行的 `core` 实例上，操作顺序如下；代码中的候选须先由操作者核对，再执行确认：

```ts
const challenge = core.issueMappingChallenge('1106748379');
// 操作者将 challenge.nonce 原样发到目标群；需要时 @ 官方机器人。
const candidates = core.pendingMappingChallenges();
// 人工核对 nonce、目标群号、实际投递群与 group_openid，再选定 candidate。
const result = core.confirmMapping({
  group_id: candidate.group_id,
  group_openid: candidate.group_openid,
  capability: candidate.capability,
  evidence: { nonce: candidate.nonce },
});
if (!result.ok) console.error(result.reason);
```

这段代码说明宿主 API 的调用次序，不能直接粘贴到群里运行；其中 `candidate` 必须是人工选定的候选。

挑战默认有效 120 秒，最多保留 32 条。官方侧认领后，候选至少留存到认领时刻之后 30 分钟。OneBot 在其它群发现同一 nonce 时，整条挑战作废；多个官方 openid 认领同一串时保留第一条并告警，操作者必须检查冲突日志。候选中的 `seen_onebot` 是观测线索，不能作为自动确认的许可。

## 3. 写入、优先级与冲突

首次人工确认写 `source: 'manual'`，缺省 `confidence: 'manual'`，缺省档位 L1。群号与 openid 双向一对一，不能用同一 openid 同时给两个群发送。

当前代码的来源等级为 `manual: 3`、`pair: 2`、`at-msg: 2`。后两种用于兼容历史记录，**当前观测流程不会创建它们**。低等级不能覆盖高等级；openid 已属于另一个群时，同级写入也拒绝。对同一群号的同级更新可生效，具体冲突原因在 `WriteResult.reason` 中。

`force: true` 是可信操作者明确接管冲突映射的入口，不应来自候选自动选择。`upsert` 是内部写入接口；不能据此绕过人工核对。用户映射只通过显式 `upsertUser` 写入，已确认群内的同文也不自动证明 QQ 号与用户 openid 的对应关系。

## 4. 落盘格式与恢复

默认文件 `data/group-links.json`，`groups` 和 `users` 都是**对象**，键分别是群号和 QQ 号：

```json
{
  "version": 1,
  "groups": {
    "1106748379": {
      "group_id": "1106748379",
      "group_openid": "C647DE8F888E91E0F59AF15719946A7B",
      "capability": "L1",
      "source": "manual",
      "confidence": "manual",
      "createdAt": 1700000000000,
      "updatedAt": 1700000000000
    }
  },
  "users": {}
}
```

写入先创建 `.tmp` 再 rename。读取失败时保留 `.corrupt-<时间戳>`；结构不合法时备份 `.invalid-<时间戳>`，逐条保留有效记录。备份失败则本次运行禁止写盘，内存仍可使用。内存写入成功不能代替磁盘持久化检查；处于只读模式时重启会丢失本轮内存更改。

手工编辑前停服并备份，保持对象结构；启动时才读入，运行中改文件会被后续整体写盘覆盖。不要删表来尝试“重新学习”，当前版本不会同文自动重建。

## 5. 能力与业务放行

L1 表示官方全量消息，L2 表示提及/上下文消息，L3 表示无事件。`getBotState` 的 `recvMsgSetting` 可提供接收设置，候选的 `atOnly` 也提供观测线索。能力档位和“机器人现在是否在群”是两件事。

`GroupAccess` 通过官方事件及 `bot_state` 查询确认成员关系。只有旧映射、连接在线、OneBot 仍在群，均不足以放行业务。退群后该群消息、群管及 QQ 号回退暂停；映射缺失不能靠 OneBot 回退绕过检查。

## 6. 排查

| 现象 | 核对点 |
|---|---|
| 两路收到同文但映射没增加 | 当前设计如此；签发挑战、人工核对、显式确认 |
| 候选始终没有 | 挑战是否在同一实例、是否过期、官方是否收到 nonce、是否需要 @、intents 是否正确 |
| 挑战突然消失 | 检查是否在非目标群出现过 nonce，或已过期/被确认清理 |
| 映射确认失败 | 读取 `reason`，核对 openid 是否已有归属，禁止自动 force |
| 映射存在但业务暂停 | 查官方在群状态，旧映射不代表仍在群 |
| 重启丢失新记录 | 检查只读保护、备份失败与写盘错误日志 |

默认订阅 `(1<<24) | (1<<25) | (1<<26)`；具体权限仍由平台与群管理员控制。修订接口前同步 [接口契约](../interface-contract.md)，运维步骤见 [运维手册](../ops-manual.md)。
