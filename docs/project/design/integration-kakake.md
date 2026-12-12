# 落地路径：挂在 kakake 上，还是自己起进程

> **⚠ 本方案已被否决，不要照它落地。**
>
> 实际采用的是**自建独立 Node 进程**（`node src/main.ts`），不挂 kakake。
> 架构见 [architecture.md](./architecture.md)，决策理由见
> [decisions.md](../decisions.md) 里「我们要自己写框架」那一条。
>
> 本文保留只作参考，它还有用的部分是：
>
> - kakake 的插件目录命名规则（`sssx-plugin-` 前缀，§2.1）
> - 一个账号一份实例时的双目录复制结构（§2.2）
> - 当时评估过的三个映射存储取舍（§4）
>
> 文中出现的 `data/sssx-plugins.json`、`data/connection-plugins.json`、
> `data/hybrid-shared/group-links.json` 都是**假设方案里的路径，从未创建**。

---

## 1. 两种形态对比

| | 自建独立进程 | kakake 双生插件 |
|---|---|---|
| 启动方式 | 自己 `node main.mjs` | 宿主加载，`plugin_init` |
| 连 OneBot | 自己写 WS 客户端 | 宿主已连好，事件直接派发 |
| 连官方 | 自己拿 token、自己维持 | 宿主已管理连接，`actions.call` 自动路由 |
| 依赖 | 只要 Node | 必须装 kakake |
| 崩溃影响 | 只挂自己 | 可能影响整个宿主 |
| 部署 | 到处都能跑 | 只能跑在有 kakake 的机器 |
| 后台界面 | 自己做 | 宿主自带（`ctx.router`） |
| 脱离成本 | 无 | 中等（事件层要重写） |

### 现在选哪个

**选 kakake 双生插件。** 三个理由：

1. 宿主已经同时连着 OneBot（NapCat `127.0.0.1:6700`）和官方机器人（AppID `1904990250`），连接、重连、token 刷新全都是现成的
2. `sssx-plugin-` 这个前缀就是为「一份代码挂两条协议」design的，`ctx.frameworkEnv.protocol` 直接告诉你是哪边
3. 现有投票插件已经跑在 kakake 上，共用宿主省一套运维

---

## 2. 双生插件的硬规则（必须遵守）

### 2.1 目录名必须以 `sssx-plugin-` 开头

```
✅ sssx-plugin-hybrid
❌ sssx-hybrid        ← 被当普通目录忽略
❌ SS-plugin-hybrid   ← 被判成 KOOK 插件
❌ ss-plugin-hybrid   ← 同上
```

### 2.2 一个账号一份实例

```
plugins/sssx-plugin-hybrid/              ← 你的安装源
      │ 框架复制
      ├──► plugins_two/3444282004/sssx-plugin-hybrid/    ← OneBot 账号（QQ 号）
      └──► plugins_two/1904990250/sssx-plugin-hybrid/    ← 官方账号（AppID）
```

**不是**一个实例同时收两边。是两边各开一份，`plugin_init` 各调一次，`ctx.dataPath` 各存各的。

> 这一点直接决定映射表放哪：**不能放在插件私有数据目录**，否则两边各存一份、互相看不到。
> 见 §4。

### 2.3 两个开关都要开

- 总开关：`data/sssx-plugins.json`
- 连接级：`data/connection-plugins.json`

两个都开，插件才会在那个账号下真正加载。

---

## 3. 协议判别与分流

### 3.1 判别

```js
// 首选
const isOfficial = ctx.frameworkEnv.protocol === 'qq_official';
// 或
const isOfficial = event.qq_official === true;
const isOneBot  = event.onebot === true;
```

三种读法等价，挑一个用，别写两套互相打架的分支。

### 3.2 发送分流

`ctx.actions.call` 是同一个函数，框架按连接类型自动路由：

```js
// OneBot：动作名
await ctx.actions.call('send_group_msg', { group_id: 888888, message: '你好' });

// 官方：REST 路径
await ctx.actions.call(`/v2/groups/${groupOpenid}/messages`, {
  content: '你好', msg_type: 0, msg_id: triggerId, msg_seq: nextSeq(triggerId),
});
```

**鉴别诀窍**：官方的 action 一律以 `/` 开头，OneBot 的是下划线动作名。

### 3.3 事件结构差异

```js
if (event.qq_official) {
  // event.t            事件名，如 GROUP_AT_MESSAGE_CREATE
  // event.id           被动回复当 msg_id 用
  // event.content      纯文本（含 @ 标记，要全局剥）
  // event.group_openid 群 openid
  // event.author.member_openid / .username / .member_role / .bot
} else if (event.onebot) {
  // event.post_type    message / notice / meta_event
  // event.group_id     数字群号
  // event.user_id      数字 QQ 号
  // event.message      消息段数组
  // event.sender.card / .nickname / .role
}
```

---

## 4. 映射表放在哪（关键）

因为两侧是**两个独立实例**，插件私有目录（`ctx.dataPath`）互相看不见。映射表必须放到两边都能读的地方。

三个选项：

| 方案 | 做法 | 优缺点 |
|---|---|---|
| A. 宿主共享目录 | 写到 `data/hybrid-shared/group-links.json` | 简单；但要确认宿主允许插件写 `data/` 根下 |
| B. 只由一侧持有 | 只有 OneBot 实例学映射，官方实例通过宿主 API 问它 | 多一跳；但职责清晰 |
| C. 外部小服务 | 起一个本地 HTTP，两边都读写它 | 最灵活；多一个进程 |

**推荐 A**，先用最简单的。若宿主不允许，退到 B。

> 无论哪种，都必须**原子写**（临时文件 + rename），两个实例可能同时写。

---

## 5. 最小可运行骨架

```js
// plugins/sssx-plugin-hybrid/index.mjs
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

let shared = null;   // { links: Map<number,string>, rev: Map<string,number> }

export async function plugin_init(ctx) {
  ctx.logger.info(`init protocol=${ctx.frameworkEnv.protocol} dataPath=${ctx.dataPath}`);

  const dir = join(ctx.dataPath, '..', '..', 'hybrid-shared');
  mkdirSync(dir, { recursive: true });
  shared = { dir, file: join(dir, 'group-links.json') };

  // 载入已有映射
  try {
    const raw = JSON.parse(readFileSync(shared.file, 'utf8'));
    ctx.logger.info(`loaded ${raw.length} group links`);
  } catch {
    ctx.logger.info('no existing group links');
  }
}

export async function plugin_onmessage(ctx, event) {
  if (event.qq_official) {
    const text = stripAt(event.content || '');
    ctx.logger.info(`official msg group=${event.group_openid} text=${text}`);
    // 这里交给业务层
  } else if (event.onebot) {
    const text = (event.raw_message || '').replace(/\[CQ:[^\]]+\]/g, '').trim();
    ctx.logger.info(`onebot msg group=${event.group_id} text=${text}`);
  }
}

export async function plugin_onevent(ctx, event) {
  // 学映射：进群事件
  if (event.qq_official && event.t === 'GROUP_ADD_ROBOT') {
    await onOfficialGroupAdd(ctx, event);
  }
  if (event.onebot && event.post_type === 'notice' && event.notice_type === 'group_increase') {
    await onOneBotGroupIncrease(ctx, event);
  }
}

export async function plugin_cleanup(ctx) {
  shared = null;
}

const RE_AT_OLD = /<@!?[A-Za-z0-9_]+>/g;
const RE_AT_NEW = /<qqbot-at-user[^>]*\/>/g;
function stripAt(s) {
  return String(s).replace(RE_AT_OLD, '').replace(RE_AT_NEW, '').trim();
}
```

> 注意：**两个实例都会调 `plugin_init`**，所以 `shared.dir` 必须算到同一个位置，不能用 `ctx.dataPath` 直接拼。

---

## 6. 从自建进程迁到插件，需要改什么

如果以后要脱离 kakake：

| 保留 | 重写 |
|---|---|
| `docs/` 全部 | WS 客户端（OneBot 连接） |
| 映射逻辑 | token 管理（官方 AccessToken 刷新） |
| 信封与投递决策 | 事件订阅（改成主动订阅 intents） |
| 频控预算 | 插件生命周期（`plugin_init` → 进程启动） |

映射、信封、投递这三块是**与宿主无关的纯逻辑**，写成独立模块就能两边复用。

---

## 7. 和现有投票插件的关系

现有 `kakake-plugin-vote` 是 `kakake-` 前缀，只能挂 OneBot。**不改它。**

新框架并行存在：

```
kakake
├── kakake-plugin-vote     ← 现有投票，继续跑 OneBot
└── sssx-plugin-hybrid     ← 新框架，收 OneBot 发官方
```

若以后要把投票迁到官方发送，做法是新建 `sssx-plugin-vote`，把 `dispatch.ts` 直接搬过去，发送层换掉即可——业务逻辑不用动。
