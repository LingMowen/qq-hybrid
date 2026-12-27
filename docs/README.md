# 文档索引

`qq-hybrid` 的全部文档。三个文件夹对应三种用途。

---

## 📁 reference — 外部信息

### `reference/official-api/`
从 [bot.q.qq.com/wiki](https://bot.q.qq.com/wiki/develop/api-v2/) 抓取的离线快照，17 篇（另有 README 作索引）。

需要查字段名、请求体结构、事件体、错误码时看这里。带 ⚠ 的条目是 SPA 兜底页，URL 需复核。

主要篇目：
- [发群消息](./reference/official-api/send-group-message.md) — `POST /v2/groups/{group_openid}/messages`，全部请求体字段
- [发单聊消息](./reference/official-api/send-c2c-message.md)
- [事件-群消息](./reference/official-api/event-group-message.md) — `GROUP_MESSAGE_CREATE` 事件体
- [事件-群内@](./reference/official-api/event-group-at.md) — `GROUP_AT_MESSAGE_CREATE`
- [WebSocket事件订阅](./reference/official-api/websocket-events.md) — OP 码、心跳、Identify
- [接口调用与鉴权](./reference/official-api/auth.md) — AccessToken 获取
- [变更记录](./reference/official-api/changelog.md) — 平台改动时间线

### `reference/notes/`
自己整理的速查，不是官方原文。
- `constraints.md` — 频控、时效、权限的硬数字
- `qq-official-api.md` — 接口速查

---

## 📁 project — 我们做了什么

### [审计修复验收（2026-12-13）](./project/repair-acceptance-20261213.md)
按原审计与架构评审编号查修复结果、回归测试、保留行为及上线前待确认事项。

### `project/interface-contract.md`
**实现与文档的唯一真相**：两条腿分工、ID 三层、六个钩子的签名、`ctx` 的每个方法、msg/req/notice 结构、必须守住的规则、群能力三档。改接口先改这里。

### `project/ops-manual.md`
运维手册：怎么起、怎么停、日志在哪怎么滚、四类常见故障（OneBot 连不上 / 官方 token / 群发不出去 / 插件没反应）、外部依赖与端口、上线检查表。

### `project/plugin-guide.md`
插件开发指南涵盖最小可运行插件、`ctx` 速查、身份字段和调试方法。普通业务与官方专属接口使用 openid 的区别见[接口契约](./project/interface-contract.md)。

### `project/console-api.md`
网页控制台（`web/`）需要的后端接口：部署方式、安全要求、每个接口的字段和对应的框架函数。

### `project/decisions.md`
按时间倒序的决定记录。每条写「决定了什么 + 为什么 + 代价」。改需求、换方案、放弃某条路之前先看这个，避免重复踩坑。

### `project/interface-coverage.md`
**接了多少接口、还差哪些**。OneBot 34/38 标准 + 17/18 扩展，官方 6/100 接口 + 12/24 事件。逐项标了状态、缺口原因和补齐成本。问「这个能力有没有」先查这里。

### `project/design/`
详细design文档，按主题分。
- `architecture.md` — 架构总览、模块划分、实现顺序
- `mapping.md` — 群号 ↔ openid 映射方案（最难的一块）
- `protocol.md` — 统一信封、投递决策、正文清洗
- `capability-tiers.md` — 三档群权限（L1/L2/L3）与降级策略
- `integration-kakake.md` — 接入现有 kakake 宿主的方式（**已被否决**，保留供参考）

---

## 📁 memory — 下次直接要用的

### `memory/key-facts.md`
凭据、地址、拓扑图、硬性技术约束、环境坑。

新会话开始时先读这个，能省掉大量重新探测。包含：
- 官方机器人 AppID/AppSecret/Bot ID
- OneBot WS 地址与 Token
- 已实测的群号 ↔ openid 映射
- 「官方接口只认 openid，没有反查接口」这个核心限制
- 中文路径、日志 UTC 时间戳等环境陷阱
- **账号能力模块在哪**（§十一）：改群管理 / 审核 / 群文件 / 消息 / 发送 / 资料
  / 媒体时分别该动哪个文件
- **测试怎么跑**（§十二）：`npm test` 跑 13 个文件 184 项；为什么不能写通配符
- **`--experimental-strip-types` 的两条硬约束**（§十三）：不能用构造函数参数属性、
  import 必须写 `.ts` 后缀。这两条 `tsc` 查不出来，只有真跑才炸

---

## 快速上手

1. 读 `memory/key-facts.md` 了解环境和凭据
2. 读 `project/decisions.md` 了解为什么是现在的样子
3. 写插件前读 `project/plugin-guide.md`，要动接口就查 `project/interface-contract.md`
4. 要部署或排障读 `project/ops-manual.md`
5. 实现前查 `reference/official-api/` 确认字段
6. 做design取舍时读 `project/design/`

---

## 维护

- 官方文档会更新，`reference/official-api/` 是快照不是真相，关键字段实现前对一遍线上
- 每次做方案取舍，往 `project/decisions.md` 补一条
- 探测到新的映射或环境事实，往 `memory/key-facts.md` 补
- 接口变了先改 `project/interface-contract.md`，再同步 `ops-manual.md` 与 `plugin-guide.md`
