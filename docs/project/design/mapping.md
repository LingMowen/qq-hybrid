# 群号 ↔ group_openid 映射

> 这是整个框架**最难、最容易做错**的一块。做不对，框架连一条消息都发不出去。

---

## 1. 问题本质

两套体系用不同的东西标识同一个群：

| 体系 | 群的标识 | 例子 |
|---|---|---|
| OneBot 11 | `group_id`，**数字群号** | `888888` |
| QQ 官方 | `group_openid`，**32 位字符串** | `A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4` |

收端给的是群号，发端要的是 openid。**必须有映射表，否则发不出去。**

---

## 2. 致命的地方：官方不提供「群号查 openid」

我查遍了 `bot.q.qq.com` 的 v2 文档，**没有任何接口能用群号换取 group_openid**。唯一来源是事件下发。

而且 `GROUP_ADD_ROBOT`（机器人被拉进群）的事件体是这样的——**只有 openid，没有群号**：

```json
{
  "group_openid": "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4",
  "op_member_openid": "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4",
  "timestamp": 1784570534
}
```

Intent 是 `GROUP_AND_C2C_EVENT (1<<25)`。

> 也就是说：官方**知道**机器人进了哪个群（openid），但**不告诉你**那是什么群（群号）。
> 而 OneBot 那边恰好反过来——知道群号，不知道 openid。

**两条路各自只有半个答案。这就是本框架必须做「双路取证」的根本原因。**

---

## 3. 三种取证手段

### 手段 A：进群事件时间配对（首次建立，最可靠）

机器人被拉进群时，**两个通道会几乎同时各收到一条事件**：

```
官方通道：GROUP_ADD_ROBOT
          group_openid = C1A2...
          op_member_openid = <拉人者>
          timestamp = 1784570534

OneBot 通道：notice / group_increase
          group_id = 888888
          user_id = 4013264757      ← 官方机器人的 QQ 号，就是它「进群」了
          time = 1784570534
```

**配对规则**：`user_id === 官方机器人QQ号` 且两侧时间戳相差 ≤ `PAIR_WINDOW`（建议 120 秒）。

- 命中唯一 → 写入映射，置信度 `high`
- 窗口内命中多条 → 不写，转人工确认（记 `AMBIGUOUS_PAIR`）
- 只有一侧 → 挂起，等另一侧到达（`PENDING` 队列，超时丢弃）

### 手段 B：@ 消息双路比对（补学，覆盖遗漏）

如果手段 A 没赶上（比如机器人早就在群里了），用群里的 @ 消息补：

```
官方：GROUP_AT_MESSAGE_CREATE
      group_openid = C1A2...
      content = " 投票 开始"
      timestamp = ...

OneBot：message / group
      group_id = 888888
      raw_message = "投票 开始"
      time = ...
```

匹配 `content` 归一化后相等 + 时间差在窗口内 + 该群尚未建映射。

> ⚠ 这个手段**有误配风险**：群里两个人同时发相同内容会撞。所以只在该群**尚未建立映射**时用，且置信度记 `medium`，一旦后续有 `GROUP_ADD_ROBOT` 覆盖就以 `high` 为准。

### 手段 C：人工标注（兜底）

配置文件里手工写死：

```json
{
  "manualMappings": [
    { "groupId": 888888, "groupOpenid": "C1A2..." }
  ]
}
```

适用于：群固定、机器人早已在群里、错过所有事件。**这是唯一 100% 可靠的手段**，建议长期群里都手工标一遍。

---

## 4. 优先级与覆盖规则

| 来源 | 置信度 | 能否被覆盖 |
|---|---|---|
| 人工标注 `manual` | `high`（最高） | **不可被自动覆盖** |
| 进群配对 `pair` | `high` | 可被 `manual` 覆盖 |
| @ 消息比对 `at-msg` | `medium` | 可被 `pair` / `manual` 覆盖 |

规则：**只允许更高置信度覆盖更低置信度，同级不覆盖**（避免抖动）。

---

## 5. 反向映射（openid → 群号）

发端有时只有 openid（比如官方事件先到），需要反查群号去做 OneBot 侧的操作（查群成员、禁言等）。

同一个表双向索引即可，但注意：

- **openid 是唯一键**，群号也是唯一键，一对一双向映射
- 若发现同一 openid 对应两个群号（异常），标记 `CONFLICT`，停止自动使用，转人工

---

## 6. 数据结构

```ts
interface GroupLink {
  /** OneBot 数字群号 */
  groupId: number;
  /** 官方 openid */
  groupOpenid: string;
  /** 跨应用关联 id，绑定三方应用时才有 */
  unionGroupOpenid?: string;
  /** 怎么学到的 */
  source: 'manual' | 'pair' | 'at-msg';
  /** 置信度 */
  confidence: 'high' | 'medium';
  /** 学到的时间（毫秒） */
  learnedAt: number;
  /** 学到的证据，排障用 */
  evidence?: {
    officialTs?: number;
    onebotTs?: number;
    opMemberOpenid?: string;
    matchedContent?: string;
  };
}
```

持久化到 `data/group-links.json`，原子写（先写临时文件再 rename），进程启动时加载。

---

## 7. 冷启动的实际操作流程

新部署一个群，必须按这个顺序，否则映射学不到：

```
1. 确保 NapCat / SnowLuma 已连上，OneBot 侧能看到这个群
   └─ 验证：发一条群消息，收端日志里应出现 group_id

2. 把官方机器人（QQ 4013264757）拉进这个群
   └─ 官方侧立刻下发 GROUP_ADD_ROBOT（带 openid）
   └─ OneBot 侧立刻下发 notice/group_increase（带群号）
   └─ 两侧时间差通常 < 5 秒，远在 120 秒窗口内

3. 检查映射是否建立
   └─ 日志应有：group-link paired groupId=888888 openid=C1A2... source=pair

4. 若第 3 步没有，检查
   ├─ 官方连接是否真的收到了 GROUP_ADD_ROBOT（intents 是否含 1<<25）
   ├─ OneBot 是否上报了 group_increase（部分实现默认不上报 notice）
   └─ 都正常但仍失败 → 直接手工标注（手段 C）

5. 发一条测试消息验证
   └─ 日志应有：deliver ok groupId=888888 mode=passive
```

> **最常见的失败**：官方机器人早就被拉进群了，部署框架时事件早就过去了。
> 这种情况下 `GROUP_ADD_ROBOT` 永远不会再来——只能走手段 C 手工标注，或让机器人在群里被 @ 一次走手段 B。

---

## 8. intents 必须开对

`GROUP_ADD_ROBOT` 的 Intent 是 `GROUP_AND_C2C_EVENT (1<<25)`。

当前 kakake 里那个官方机器人连接配置是 `"intents": 0` —— **这意味着它收不到任何官方侧事件，映射永远学不到。**

必须改成包含群事件的组合。常用的几项：

| Intent | 位移 | 管什么 |
|---|---|---|
| `GUILDS` | `1<<0` | 频道 |
| `GUILD_MEMBERS` | `1<<1` | 频道成员 |
| `GROUP_AND_C2C_EVENT` | `1<<25` | **群 @ 消息、C2C 消息、进群退群、群成员增减** |
| `INTERACTION` | `1<<26` | 按钮点击回调 |

只做群聊的话，`1<<25` 是必须的；要用按钮再加 `1<<26`。

---

## 9. 排错对照表

| 现象 | 最可能的原因 | 处理 |
|---|---|---|
| 收端正常收到消息，发端报「群不存在」 | openid 拼错或群未映射 | 查 `group-links.json` 是否有该群号 |
| 映射表里始终只有手工标注的条目 | intents=0，收不到 `GROUP_ADD_ROBOT` | 改 intents 加 `1<<25` |
| 配对日志出现 `AMBIGUOUS_PAIR` | 窗口内多个群同时进机器人 | 缩小 `PAIR_WINDOW` 或改人工标注 |
| 映射学对了但发送 403/404 | 机器人已不在该群 | 重新拉进群，或清理映射 |
| openid 变了 | 群解散重建 / 绑定关系变更 | 旧映射标记 `STALE`，重新取证 |
| `union_group_openid` 为空 | 未绑定三方应用 | 正常现象，不影响单应用使用 |

---

## 10. 一个必须接受的现实

**这个映射天然是不完整的。**

官方给的信息比 OneBot 少一截（不给群号），所以框架永远只能「在事件发生后」才知道对应关系。任何声称能主动查询的方案都是错的——没有这个接口。

工程上的应对：

1. 首次部署一定走手段 A（重新拉一次机器人进群，最省事也最准）
2. 长期群一律手工标注（手段 C），一劳永逸
3. 映射缺失时**明确报错并告警**，绝不猜、绝不用第一个群顶替

第 3 条是底线。猜错群号意味着把消息发到别人的群里——比发不出去严重得多。
