# QQ 官方机器人 API 速查

> 来源：`bot.q.qq.com/wiki/develop/api-v2/`，查阅日期 2026-12-10，文档最后更新 2026-11-27。

---

## 1. 域名与鉴权

| 项 | 值 |
|---|---|
| API 域名 | `https://api.bot.qq.com` |
| 获取 token | `POST /app/getAppAccessToken` |
| 请求头 | `Authorization: QQBot <access_token>` |
| Content-Type | `application/json` |

### 获取 AccessToken

```bash
curl -X POST https://api.bot.qq.com/app/getAppAccessToken \
  -H 'Content-Type: application/json' \
  -d '{"appId":"1904990250","clientSecret":"<APP_SECRET>"}'
```

```json
{ "access_token": "...", "expires_in": "7200" }
```

- 有效期 **7200 秒**（2 小时）
- 有效期内重复获取返回**同一个值**
- 进入过期前 **60 秒**内再获取，会拿到**新的**，旧的在这 60 秒内仍可用
- 建议服务端定时刷新，不要每次调用都去换

### 错误码（这份接口特有）

| code | 含义 |
|---|---|
| 100001 | 请求过于频繁 |
| 100007 | AppID 无效，或机器人被封禁/已删除 |
| 100016 | AppID 或 ClientSecret 不正确 |
| 10004 | 机器人不存在 |

> ⚠ **业务失败时 HTTP 仍返回 200**，必须看响应体的 `code`，不能只看 HTTP 状态码。
> 也不要用 `message` 判断错误类型（文档明说内容会随时调整）。

---

## 2. 发送消息

| 场景 | 接口 |
|---|---|
| 群聊 | `POST /v2/groups/{group_openid}/messages` |
| 单聊 | `POST /v2/users/{user_openid}/messages` |
| 频道子频道 | `POST /channels/{channel_id}/messages` |
| 频道私信 | 见 dms 文档 |

### 请求体

| 字段 | 说明 |
|---|---|
| `content` | 文本内容（`msg_type=0`） |
| `msg_type` | `0` 文本 / `2` Markdown / `7` 富媒体 |
| `msg_id` | **被动回复必填**，来自收到的消息事件 |
| `msg_seq` | 同 `msg_id` 多次回复时必须递增 |
| `markdown` | `msg_type=2` 时的内容 |
| `media` | `msg_type=7` 时，需 `file_info` |
| `keyboard` | 按钮配置 |
| `event_id` | 响应事件时的被动回复 |
| `is_wakeup` | 互动召回消息标记 |

### msg_type 对照

| 值 | 类型 | 内容字段 | 单聊 | 群聊 | 频道 |
|---|---|---|---|---|---|
| 0 | 文本 | `content` | 发✅ | 发✅ | 发✅ |
| 2 | Markdown | `markdown` | 发✅ | 发✅ | 发✅ |
| 7 | 富媒体 | `media.file_info` | 发✅ | 发✅ | 发✅ |
| 3 | 结构化卡片 | `ark_data` | ❌ | ❌ | ❌ |

### 富媒体上传

图片/视频/语音/文件必须先上传拿 `file_info`：

- **分片上传**（推荐，不需要公网 CDN）
- **整文件上传**（给 URL 让平台去拉）

注意：
- `file_info` 有 `ttl`，过期要重传
- **单聊和群聊的上传接口不互通**，群图不能拿去单聊发

### 撤回

- 只能撤回**自己发的**
- 发送超过 **2 分钟**不可撤回
- `DELETE /v2/groups/{group_openid}/messages/{message_id}`

---

## 3. 接收事件

### 3.1 群相关（Intent `GROUP_AND_C2C_EVENT` = `1<<25`）

| 事件 | 说明 | 关键字段 |
|---|---|---|
| `GROUP_ADD_ROBOT` | 机器人被拉进群 | `group_openid`、`op_member_openid`、`timestamp`、`union_group_openid` |
| `GROUP_DEL_ROBOT` | 机器人被移出群 | `group_openid` |
| `GROUP_MSG_RECEIVE` | 群消息接收开启 | — |
| `GROUP_MSG_REJECT` | 群消息接收关闭 | — |
| `GROUP_MEMBER_ADD` | 群成员加入 | — |
| `GROUP_MEMBER_REMOVE` | 群成员退出 | — |
| `GROUP_JOIN_REQUEST` | 用户申请加群 | — |

### 3.2 消息（Intent `1<<25`）

| 事件 | 说明 |
|---|---|
| `GROUP_AT_MESSAGE_CREATE` | 群里 @ 机器人 |
| `GROUP_MESSAGE_CREATE` | 群全量消息（需权限） |
| `C2C_MESSAGE_CREATE` | 单聊消息 |

事件体关键字段：

```json
{
  "t": "GROUP_AT_MESSAGE_CREATE",
  "id": "消息id（被动回复当 msg_id）",
  "content": " 你好",
  "group_openid": "32位串",
  "author": {
    "member_openid": "群内身份",
    "username": "昵称（可能没有）",
    "member_role": "owner|admin|member",
    "bot": false
  },
  "timestamp": "2026-12-10T12:00:00+08:00"
}
```

> **`member_openid` 只在群里有效，`user_openid` 只在单聊有效**，不能互相顶替。

### 3.3 按钮（Intent `INTERACTION` = `1<<26`）

- `INTERACTION_CREATE` 事件
- 收到后 **3 秒内**必须 `PUT /interactions/{interaction_id}` 响应
- 超时用户侧无反馈

---

## 4. 按钮（keyboard）

```json
{
  "keyboard": {
    "id": "keyboard_id_xxx",
    "content": {
      "rows": [
        { "buttons": [
          { "id": "button_1",
            "render_data": { "label": "确认", "visited_label": "已确认", "style": 1 },
            "action": {
              "type": 2,
              "permission": { "type": 2, "specify_role_ids": [], "specify_user_ids": [] },
              "click_limit": 1,
              "data": "/action_confirm",
              "reply": true,
              "enter": true
            }
          }
        ]}
      ]
    }
  }
}
```

- `click_limit` 可防重复点击
- `data` 是回调时带回来的内容
- 按钮点击 → `INTERACTION_CREATE` → `PUT /interactions/{id}`

---

## 5. 群管理接口

| 能力 | 接口 |
|---|---|
| 群成员列表 | `GET /v2/groups/{group_openid}/members` |
| 群成员信息 | `GET /v2/groups/{group_openid}/members/{member_openid}` |
| 批量移除成员 | `DELETE /v2/groups/{group_openid}/members` |
| 群黑名单查询 | `GET /v2/groups/{group_openid}/blacklist` |
| 群黑名单操作 | `POST /v2/groups/{group_openid}/blacklist` |
| 查询禁言状态 | `GET /v2/groups/{group_openid}/members/{member_openid}/mute` |
| 设置禁言 | `PATCH /v2/groups/{group_openid}/members/{member_openid}/mute` |
| 入群申请列表 | `GET /v2/groups/{group_openid}/join-requests` |
| 审批入群 | `POST /v2/groups/{group_openid}/join-requests` |

## 6. 用户与机器人

| 能力 | 接口 |
|---|---|
| 获取用户基本信息 | `GET /v2/users/{user_openid}/info` |
| 当前机器人信息 | `GET /users/@me` |
| 生成分享链接 | `GET /v2/generate_url_link` |

## 7. 素材管理（2026-10-21 新增）

图片可上传到平台，拿到 `qqbot-media://` 引用后在 Markdown 消息里用。

## 8. 自定义菜单与指令面板（2026-08-12 新增）

- 全局自定义菜单：查询、修改
- 指令面板：列表、创建、详情、修改、删除、修改关联对象

---

## 9. 与本框架相关的最小集合

只做「收 OneBot / 发官方」的话，实际只需要这几个：

| 用途 | 接口/事件 |
|---|---|
| 拿 token | `POST /app/getAppAccessToken` |
| 发群消息 | `POST /v2/groups/{group_openid}/messages` |
| 学 openid | `GROUP_ADD_ROBOT` 事件 |
| 补学 openid | `GROUP_AT_MESSAGE_CREATE` 事件 |
| 发图片 | 分片上传 + `msg_type=7` |
| 按钮（可选） | `keyboard` + `INTERACTION_CREATE` + `PUT /interactions/{id}` |

其余接口本框架不需要。
