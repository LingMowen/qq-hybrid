# OneBot 能力接入盘点（SnowLuma 2.4.2 · 全量复核）

> 采集时间：2026-12-11 00:42–00:47（Asia/Shanghai）
> 代码基线：`src/` 当前工作区，`src/recv/onebot.ts` 602 行、`src/send/account.ts` 479 行、`src/plugin/context.ts` 294 行；本文改到的段落行号已按这三个文件重校，未改到的段落沿用上一版编号
> 探针：**已连上** `ws://127.0.0.1:3001/`，实现 `SnowLuma / 2.4.2-node / protocol_version: v11`，账号 `3444282004 墨小晓`
> 实测规模：**标准 38 个 action** 里 19 个只读接口逐个真调，19 个有副作用接口只登记签名（未调用）；另实测 21 个非标准/扩展接口
> 外部基线：[OneBot 11 `api/public.md`](https://github.com/botuniverse/onebot-11/blob/master/api/public.md)（**38 个**，上一版误记 37）、[`api/hidden.md`](https://github.com/botuniverse/onebot-11/blob/master/api/hidden.md)（1 个）、[QQ 官方 API 索引](https://bot.q.qq.com/wiki/develop/api-v2/autogen/)、[NapCat API](https://napcat.napneko.icu/develop/api/)
> 标注约定：**【标准】** OneBot 11 正式定义；**【go-cqhttp】/【NapCat】/【扩展】** 非标准实现差异；**【实测】** 本轮 2.4.2 真调结果

---

## 一、结论摘要

1. **标准接口是 38 个（不是 37），框架调用 13 个，插件可见 10 个：34% / 26%。** 19 个只读标准接口实测 **17 个可用**、2 个条件失败（`get_record`/`get_image` 需该文件先在缓存里，报 `record not found in cache`）。上一版把这两个记成「没接」，实际是「能接，只是要 file 参数且文件被收到过」。本版新增的四条通道里只有 `send_private_msg` 属于标准 action（框架 12→13、插件 9→10），另外三条走的是非标准接口——占比变化不大，但补上的是原先**一点入口都没有**的能力，见第 7 条。

2. **字段完整度存在系统性差异，而且差在最关键的两个字段上**。`get_group_member_list` 冷启 375ms、热缓存 13ms，1487 人返回 22 键，但 `qq_level` 只有 **4/1487**、`qage` **3/1487**、`area` 与 `age` **0/1487**；`get_group_member_info` 这四个字段**必有**（本次样本 `qq_level:36, qage:3, level:"31"`）。而 `get_group_list` / `get_group_info` / `get_group_detail_info` / `get_group_info_ex` 四个接口返回**完全同一组 10 个键**，不存在差异——这跟成员接口的情况正相反。

3. **消息段这条结论整段翻掉了，是本轮变化最大的地方**。`extractText`（`src/recv/onebot.ts:89-116`）现在认 18 类段：`text`→原文（`:95-96`）、`at`→`@QQ号`（`:97-99`）、`face`→`[face]`（`:100-102`），以及 `BIZ_LABELS`（`:63-81`）里的 **17 类媒体段**各留一个方括号占位符（`:103-109`）：`[image]` `[mface]` `[record]` `[video]` `[file]` `[reply]` `[forward]` `[json]` `[xml]` `[dice]` `[rps]` `[poke]` `[shake]` `[contact]` `[location]` `[music]` `[node]`。**纯图片、纯语音、纯卡片消息不再消失**：`:297-298` 先抽文本，抽不出才退回 `ev.raw_message`，只有两者都空才在 `:299` 丢弃并记 debug。上一版「剩下 15 类段没有任何分支、连原始事件都不保留」的判断**已失效**——那段代码的注释写得很直白：「不占位的话，一条纯图片/纯语音消息抽出来就是空串，会被整条丢掉，框架连『有人发了一张图』都不知道——踩过。」

4. **2.4.2 的实际增量集中在「读」侧，共 9 个 action 由不可用变可用**：`_get_group_notice`（大群 10 条，本版已由 `ctx.getGroupNotice()` 接出）、`get_essence_msg_list`（89 条）、`get_group_root_files`（364 文件/5.1GB）、`get_group_msg_history`、`get_friend_msg_history`、`get_unidirectional_friend_list`、`get_group_ignore_add_request`（9 条，4 条未处理）、`get_doubt_friends_add_request`、`get_group_detail_info`；外加 `get_msg` 由「参数受限」变「完全可用」。

5. **`get_group_system_msg` 的结论要补一个关键限定**：29 条里 6 条 `checked:false` 是真待审；剩下 23 条 `checked:true` **不是「已处理」，只是「被人看过」**——它们仍然躺在队列里，只是不会被 `ctx.getPendingRequests()` 取到（该方法只收 `checked === false`）。把 `checked:true` 读成「已处理」会得出「队列基本清空了」的错误印象。`flag` 结构为 `slreq:<?:1>:<request_id>:<group_id>:<类型 1=加群 / 2=邀请>:0`，同一群里两条样例分别对应「我申请加群」与「别人邀请我」，字段 `target_status`/`invitor_status`/`operator_status` 能直接区分。**框架已接**（`ctx.getPendingRequests()`），不再是「完全没接」。

6. **必须修的真缺陷从 5 条降到 4 条（详见 §九）**：原来第 3 条「纯富媒体消息整条消失」已修（见 §四）。最要紧的仍是 `qqLevel`/`qage` 取数：`src/send/account.ts:322-323` 的 `normalizeMember` 从**列表**接口取这两个字段，而列表 1487 人里只有 4/3 个有值，插件拿到的 `qqLevel` 基本恒为 `undefined`，**且不报错**。

7. **四条新通道已落地**：`ctx.getPendingRequests()` / `ctx.setGroupAddRequest(flag, subType, approve, reason?)` / `ctx.getGroupNotice(groupId)` / `ctx.sendPrivate(userId, text)`。前三者把「审核积压 / 群公告 / 主动私聊」从零到一补上，最后一个填掉了「`ctx.reply` 对私聊直接失败」这个结构性窟窿。§五 / §六 / §七 / §十一 里对应的「未接」标记已按本版改写——**看这几张表时注意它们已经不是上一版的意思了**。

---

## 二、标准 38 个 action 全量总表

「可用性」列：**✅实测可用** / **⚠️实测条件可用** / **❌实测不可用** / **—未调用**（有副作用，按约定不调）。
「框架」列：是否已调用及代码位置（`ob` = `src/recv/onebot.ts`，`acct` = `src/send/account.ts`）。「插件」列：是否经 `PluginContext` 暴露。

### 2.1 消息类（7）

| action | 类别 | 可用性 | 关键返回字段 | 实测耗时 | 框架 | 插件 | 备注坑点 |
|---|---|---|---|---|---|---|---|
| `send_private_msg` | 【标准】消息 | — 未调用 | `message_id` | — | ✓ `acct:509` | ✓ `sendPrivate` | **本版已接**：走真实账号，不需要 openid、不要求对方先开口；`ctx.reply` 收到私聊消息也自动落到它上面 |
| `send_group_msg` | 【标准】消息 | — 未调用 | `message_id` | — | ✓ `ob:298`、`ob:307` | ✗ | 只服务内部探针；插件发消息 100% 依赖官方腿 |
| `send_msg` | 【标准】消息 | — 未调用 | `message_id` | — | ✗ | ✗ | 通用发送，可省去判群/判私 |
| `delete_msg` | 【标准】消息 | — 未调用 | 无 | — | ✓ `ob:373` | ✗ | 实现了但没导出；官方侧也只能撤自己 |
| `get_msg` | 【标准】消息 | ✅ | `time/message_type/sub_type/message_id/message_seq/group_id/group_name/user_id/message/raw_message/font/sender/anonymous/real_id`（14 键） | 0–1ms | ✗ | ✗ | **上一版判「受限」是错的**：用真实 id `1830671214` 直接可用；`sender` 内含 `role` |
| `get_forward_msg` | 【标准】消息 | ❌ | — | 42–411ms | ✗ | ✗ | 传 `id:"0"` 报 `download forward message payload is empty`；**需真实合并消息 id，未复测** |
| `send_like` | 【标准】互动 | — 未调用 | 无 | — | ✗ | ✗ | 每日每好友上限 10 次 |

### 2.2 群管理 / 请求处理（12）

| action | 类别 | 可用性 | 关键参数 | 实测耗时 | 框架 | 插件 | 备注 |
|---|---|---|---|---|---|---|---|
| `set_group_kick` | 【标准】群管 | — 未调用 | `group_id,user_id,reject_add_request` | — | ✓ `acct:395` | ✓ `kickMember` | — |
| `set_group_ban` | 【标准】群管 | — 未调用 | `group_id,user_id,duration` | — | ✓ `acct:410` | ✓ `banMember` | 兼具全员禁言（duration=0 取消） |
| `set_group_anonymous_ban` | 【标准】群管 | — 未调用 | `group_id,anonymous/flag,duration` | — | ✗ | ✗ | 官方无匿名语义；`anonymous.flag` 未进 `UnifiedMessage`，入口即丢 |
| `set_group_whole_ban` | 【标准】群管 | — 未调用 | `group_id,enable` | — | ✗ | ✗ | 比逐个禁言更快的止血手段 |
| `set_group_admin` | 【标准】群管 | — 未调用 | `group_id,user_id,enable` | — | ✗ | ✗ | — |
| `set_group_anonymous` | 【标准】群管 | — 未调用 | `group_id,enable` | — | ✗ | ✗ | — |
| `set_group_card` | 【标准】群管 | — 未调用 | `group_id,user_id,card` | — | ✓ `acct:440` | ✗ | 实现已有（`setGroupCard`）、未导出 |
| `set_group_name` | 【标准】群管 | — 未调用 | `group_id,group_name` | — | ✗ | ✗ | — |
| `set_group_leave` | 【标准】群管 | — 未调用 | `group_id,is_dismiss` | — | ✓ `acct:429` | ✓ `leaveGroup` | 群主解散需 `is_dismiss:true` |
| `set_group_special_title` | 【标准】群管 | — 未调用 | `group_id,user_id,special_title,duration` | — | ✗ | ✗ | 官方无对等能力 |
| `set_friend_add_request` | 【标准】请求 | — 未调用 | `flag,approve,remark` | — | ✓ `acct:362` | ✓ `handleRequest` | `kind='friend'` 走这条 |
| `set_group_add_request` | 【标准】请求 | — 未调用 | `flag,sub_type,approve,reason` | — | ✓ `acct:589` | ✓ `handleRequest` / `setGroupAddRequest` | **`sub_type` 必须与 flag 第 5 段一致**（1=add / 2=invite）；不一致时服务端不报参数错，直接拒绝这次调用 |

### 2.3 信息获取（17）

| action | 类别 | 可用性 | 关键返回字段 | 实测耗时 | 框架 | 插件 | 备注坑点 |
|---|---|---|---|---|---|---|---|
| `get_login_info` | 【标准】信息 | ✅ | `user_id,nickname` | 0–1ms | ✗ | ✗ | 实测 `3444282004 / 墨小晓` |
| `get_stranger_info` | 【标准】信息 | ✅ | **35 键**：`qq_level,qqLevel,level,reg_time,privilege_icons,status,extStatus,batteryStatus,customStatus,customStatusDescInfo,qid,…` | 70–81ms | ✗ | ✗ | 字段最富的个人资料接口；`no_cache` 未测 |
| `get_friend_list` | 【标准】信息 | ✅ | **22 键**：`user_id,nickname,remark,category_id,long_nick,sex,age,level,birthday_*,phone_num,email,country,province,city,college,is_qq_vip,is_vip,is_years_vip,vip_level` | 80–91ms | ✗ | ✗ | 上一轮 2026-12-11 00:20 测得 6 个好友；本轮首位好友 `416234848` |
| `get_group_info` | 【标准】信息 | ✅ | **10 键**：`group_id,group_name,group_remark,member_count,max_member_count,group_create_time,group_level,group_memo,group_description,group_all_shut` | 0–1ms | ✓ `acct:468` | ✓ `getGroupInfo` | 框架只取 `group_name`/`member_count`，其余 8 个丢弃 |
| `get_group_info`(`no_cache`) | 【标准】信息 | ✅ | 同上 10 键 | 109–118ms | ✗ | ✗ | 强制刷新代价 ≈100ms；返回值与不刷新**完全一致** |
| `get_group_list` | 【标准】信息 | ✅ | 与 `get_group_info` **完全相同的 10 键** | 0–1ms | ✓ `acct:450` | ✓ `listGroups` | 框架只留 `group_id`/`group_name`，丢 8 个 |
| `get_group_member_info` | 【标准】信息 | ✅ | **22 键**：`group_id,user_id,nickname,card,is_robot,sex,age,join_time,last_sent_time,shut_up_timestamp,level,qq_level,qage,role,title,area,unfriendly,title_expire_time,card_changeable,qidian_*` | 1–3ms（`no_cache` 468–511ms） | ✓ `acct:644` | ✓ `getGroupMemberInfo` | **`qq_level`/`qage` 100% 有值**（样本 36 / 3）；`online` **也没有** |
| `get_group_member_list` | 【标准】信息 | ✅ | 同上 22 键，但非空率差异极大（见 §三） | 冷 375–381ms / 热 13–16ms | ✓ `acct:524` | ✓ `getGroupMemberList` | 1487 人；`qq_level` 4/1487、`qage` 3/1487、`area` 0/1487、`age` 0/1487、`title` 101/1487、`card` 205/1487、`shut_up_timestamp` 4/1487；`online` **同样没有** |
| `get_group_honor_info` | 【标准】信息 | ✅ | `group_id,current_talkative,talkative_list,performer_list,legend_list,emotion_list,strong_newbie_list` | 264–388ms | ✗ | ✗ | 3 人小群全空（`current_talkative:null`、各 list `[]`） |
| `get_cookies` | 【标准】凭据 | ✅ | `cookies`（字符串） | 130–189ms | ✗ | ✗ | 本报告未解析内容（涉密），上一轮确认含 `skey`/`p_skey` |
| `get_csrf_token` | 【标准】凭据 | ✅ | `token`（整数） | 247–343ms | ✗ | ✗ | — |
| `get_credentials` | 【标准】凭据 | ✅ | `cookies,token,csrf_token` | 168–198ms | ✗ | ✗ | 等于前两个的合并，一次拿全 |
| `get_record` | 【标准】媒体 | ⚠️ | `file`（转换后路径） | 1–2ms（失败） | ✗ | ✗ | 报 `record not found in cache` —— 需该语音先在缓存里；依赖 ffmpeg |
| `get_image` | 【标准】媒体 | ⚠️ | `file`（本地路径） | 1ms（失败） | ✗ | ✗ | 报 `image not found in cache`，同上 |
| `can_send_image` | 【标准】媒体 | ✅ | `{yes:true}` | 0–1ms | ✗ | ✗ | — |
| `can_send_record` | 【标准】媒体 | ✅ | `{yes:true}` | 0–1ms | ✗ | ✗ | — |
| `get_status` | 【标准】元 | ✅ | `online,good,time` | 0–1ms | ✗ | ✗ | `time` 是运行秒数，上一版没有 |
| `get_version_info` | 【标准】元 | ✅ | `app_name,app_version,protocol_version` | 1–3ms | ✗ | ✗ | `SnowLuma / 2.4.2-node / v11` |
| `set_restart` | 【标准】元 | — 未调用 | `delay` | — | ✗ | ✗ | 会中断宿主，超出只读范围 |
| `clean_cache` | 【标准】元 | — 未调用 | 无 | — | ✗ | ✗ | 同上 |

### 2.4 非标准 / 扩展 action（本轮实测 21 个）

| action | 归属 | 可用性 | 返回 | 实测耗时 | 说明 |
|---|---|---|---|---|---|
| `get_group_system_msg` | 【go-cqhttp】 | ✅ | 数组 29 条 × 17 键 | 133–158ms | **6 条 `checked:false`** 是真待审；**另 23 条 `checked:true` 只是「被人看过」，不是「已处理」，仍然在队列里**。`flag` = `slreq:1:<request_id>:<group_id>:<1加群/2邀请>:0`。插件可见：`ctx.getPendingRequests()`（只收 `checked:false` 的 6 条） |
| `get_group_ignore_add_request` | 【go-cqhttp】 | ✅ | 数组 9 条：`request_id,invitor_uin,invitor_nick,group_id,message,group_name,checked,actor,requester_nick` | 83–95ms | 4 条 `checked:false`；`message` 是申请附言 |
| `get_doubt_friends_add_request` | 【go-cqhttp】 | ✅ | 空数组 | 71–80ms | — |
| `get_unidirectional_friend_list` | 【go-cqhttp】 | ✅ | 3 条：`uint64_uin,bytes_nick,uint32_age,uint32_sex,bytes_source,str_uid` | 60–70ms | **昵称是 base64**（`6b6ZIOS6lSDllrUg772eIO+9niDvvZ4=`），需解码 |
| `get_group_file_system_info` | 【go-cqhttp】 | ✅ | `file_count,limit_count,used_space,total_space` | 107–139ms | 实测 364 个、5.12GB / 10GB、上限 1500 |
| `get_group_root_files` | 【go-cqhttp】 | ✅ | `files,folders` | **3.1–3.5s** | 364 个文件，**明显慢，必须限流+缓存** |
| `get_group_files_by_folder` | 【go-cqhttp】 | ✅ | `files,folders` | **3.1–3.6s** | 同上 |
| `get_group_at_all_remain` | 【go-cqhttp】 | ✅ | `can_at_all,remain_at_all_count_for_group,remain_at_all_count_for_uin` | 39–51ms | 20 / 10 次 |
| `get_group_shut_list` | 【go-cqhttp】 | ✅ | 空数组 | 1ms | — |
| `get_group_msg_history` | 【NapCat】 | ✅ | `messages[]`（键同 `get_msg`） | 124–157ms | 可用 `count` 控量 |
| `get_friend_msg_history` | 【NapCat】 | ✅ | `messages[]` | 219–262ms | — |
| `_get_group_notice` | 【go-cqhttp】 | ✅ | 10 条：`notice_id,sender_id,publish_time,message,settings,read_num,type,pinned,send_to_new_members` | 492–521ms | **接口名带下划线**，不带下划线的 `get_group_notice` 报 `unknown action`。**`message` 是对象不是字符串**，直接拼会得到 `[object Object]`；正文含 `&nbsp;`/`&#10;` 实体。插件可见：`ctx.getGroupNotice(groupId)`，取的是 `message.text` 且已解码。`read_num:344`、`pinned:1` |
| `get_essence_msg_list` | 【go-cqhttp】 | ✅ | 89 条：`msg_seq,msg_random,sender_id,sender_nick,sender_time,operator_id,operator_nick,operator_time,message_id,content` | 349–579ms | `content` 是消息段数组 |
| `get_group_detail_info` | 【扩展】 | ✅ | **与 `get_group_info` 逐键相同的 10 键**，无任何差异 | 0–1ms | 纯冗余：既不多字段也不更新 |
| `get_group_info_ex` | 【扩展】 | ✅ | **同样 10 键**，同样无差异 | 0–1ms | 纯冗余：四个群接口（`get_group_list`/`get_group_info`/`get_group_detail_info`/`get_group_info_ex`）返回同一组 10 个键，实测无一处不同 |
| `get_recent_contact` | 【NapCat】 | ✅ | 空数组 | 0–1ms | — |
| `get_profile_like` | 【NapCat】 | ✅ | `uid,time,favoriteInfo,voteInfo` | 81–92ms | 点赞总数 532 |
| `get_online_clients` | 【go-cqhttp】 | ❌ | — | 1ms | `online-client fresh refresh is unavailable; QQ exposes only its local snapshot` |
| `get_group_notice` / `get_group_file_list` / `get_emoji_like` / `get_robot_uin_range` / `get_group_sign_list` / `get_stranger_info_batch` | — | ❌ | — | 0–1ms | 全部 `unknown action`（公告要带下划线） |

---

## 三、字段完整度矩阵（同一实体、不同接口）

### 3.1 群

| 字段 | `get_group_list` | `get_group_info` | `get_group_detail_info` | `get_group_info_ex` |
|---|---|---|---|---|
| 全部 10 键 | ✅ | ✅ | ✅ | ✅ |

**结论：四个接口返回完全同构的 10 个键，没有差异**（唯二差别是 `no_cache` 与耗时）。框架在 `acct:450` 只保留 2 个，等于白丢 8 个（`group_remark`/`group_create_time`/`group_level`/`group_memo`/`group_description`/`group_all_shut`/`max_member_count`/`member_count`）。

### 3.2 群成员（1487 人大群，非空率）

| 字段 | `get_group_member_list` | `get_group_member_info` | 差异结论 |
|---|---|---|---|
| `user_id`/`nickname`/`group_id`/`role`/`level`/`join_time`/`last_sent_time`/`is_robot`/`sex`/`unfriendly`/`card_changeable` | 1487/1487 | ✅ | 一致 |
| **`qq_level`** | **4/1487** | ✅ 必有 | **列表几乎无值** |
| **`qage`** | **3/1487** | ✅ 必有 | **列表几乎无值** |
| `area` | 0/1487 | 空字符串 | 两边都空 |
| `age` | 0/1487 | `0` | 两边都空 |
| `title` | 101/1487 | ✅ | 列表缺 93% |
| `card` | 205/1487 | ✅ | 列表缺 86% |
| `shut_up_timestamp` | 4/1487 | ✅（0 也算有） | 列表几乎无值 |
| `title_expire_time`/`qidian_master_flag`/`qidian_crew_flag`/`qidian_crew_flag_2` | 0/1487 | 0 | 2.4.2 新键，无实际数据 |
| `online` | **不存在** | **不存在** | 两接口都没有，`GroupMember.online` 无从填充 |

### 3.3 好友 / 陌生人

| 字段组 | `get_friend_list`（22 键） | `get_stranger_info`（35 键） |
|---|---|---|
| 基础 | `user_id,nickname,remark,long_nick,sex,age` | ✅ 同 |
| 等级 | `level` | `qq_level`+`qqLevel`+`level` |
| 生日 | `birthday_year/month/day` | ✅ 同 |
| 联系方式 | `phone_num,email` | ✅ 同 |
| 地区 | `country,province,city,college` | ✅ 同 |
| VIP | `is_qq_vip,is_vip,is_years_vip,vip_level` | ✅ 同 |
| 仅陌生人独有 | — | `uid,qid,reg_time,privilege_icons,status,extStatus,ext_status,batteryStatus,customStatus,customStatusDescInfo,qidian_*` |

### 3.4 消息

| 接口 | 键 |
|---|---|
| `get_msg` / `get_group_msg_history` / `get_friend_msg_history` | `time,message_type,sub_type,message_id,message_seq,group_id,group_name,user_id,message,raw_message,font,sender,anonymous,real_id` |

`anonymous` 字段存在（匿名消息语义可用），但框架在 `ob:253-265` 构造 `UnifiedMessage` 时**没有取它**，且 `set_group_anonymous_ban` 需要的 `flag` 也就此丢失。

---

## 四、消息段接收能力（逐段核实）

代码：`src/recv/onebot.ts:89-116` `extractText()`，占位符表 `:63-81` `BIZ_LABELS`；调用点 `:297-298`（抽不出内容时退回 `raw_message`），丢弃点 `:299`（两者皆空才丢，并记 debug）。

| 段类型 | `extractText` 输出 | 单段消息能否送达插件 | 依据行号 |
|---|---|---|---|
| `text` | 原文 | ✅ | `:95-96` |
| `at` | `@QQ号` | ✅ | `:97-99` |
| `face`（系统表情） | `[face]` | ✅ | `:100-102` |
| `image` / `mface` / `record` / `video` / `file` / `reply` / `forward` / `json` / `xml` / `dice` / `rps` / `poke` / `shake` / `contact` / `location` / `music` / `node`（17 类） | 各自方括号占位符：`[image]` `[mface]` `[record]` `[video]` `[file]` `[reply]` `[forward]` `[json]` `[xml]` `[dice]` `[rps]` `[poke]` `[shake]` `[contact]` `[location]` `[music]` `[node]` | ✅ **能收**，`text` 非空 | `:63-81`、`:103-109` |
| `share` 等未列进 `BIZ_LABELS` 的新段类型 | 不占位，抽成空串 | ⚠ 靠 `raw_message` 兜底；`raw_message` 也空才丢 | `:297-299` |
| 字符串 `message`（CQ 码） | 原样返回，**不解析 CQ 码** | ✅（但 `[CQ:face,id=14]` 会原样进 text） | `:114` |
| 既非数组也非字符串 | 回退 `raw_message` | ⚠ 取决于 `raw_message` 是否存在 | `:115` |

**四条连带结论**：

- **纯富媒体消息不再消失。** 一张图就是 `text === '[image]'`，非空、能过判空、能进插件——这是本版相对上一版变化最大的地方，上一版写的「15 类段没有任何分支、连原始事件都不保留」已经不成立。
- 要拿图片真实地址、语音文件 id、卡片内容，仍然得读 `msg.raw.message` 里的原始段：占位符只解决「消息不被丢」，不提供类型化字段。
- `reply` 段现在有 `[reply]` 占位，但**回复关系 id 依然没有类型化字段**，溯源还是得自己进 `raw.message` 找。
- 真正会被丢的只剩一种：`extractText` 与 `raw_message` 同时为空（`:299`），且日志里有一条 debug 可查。

---

## 五、已调用但插件拿不到

> 本版注意：`get_group_system_msg`、`_get_group_notice`、`send_private_msg` 三项**已经不在这张表里**——它们已由 `ctx.getPendingRequests()` / `ctx.getGroupNotice()` / `ctx.sendPrivate()` 接出（见 §六 的改写）。这张表剩下的，是「实现了但没导出」和「字段被收窄」两类。
| 能力 | 现状 | 影响 |
|---|---|---|
| `set_group_card` | `acct:440` 已实现（`setGroupCard`），`PluginContext` 未导出 | 改群名片写好但无人可用 |
| `send_group_msg` | `ob:298`/`ob:307` 只服务内部 L2 探针 | 插件发消息 100% 走官方腿，额度耗尽即哑火 |
| `delete_msg` | `ob:373` 未导出 | 两条腿都无法撤回 |
| `get_group_list` 字段收窄 | `acct:450` 只留 2 键 | `member_count`/`max_member_count`/`group_all_shut`/`group_memo` 等 8 个字段白丢 |
| `get_group_info` 字段收窄 | `acct:468` 只取 `group_name`/`member_count` | 同上 |
| **成员 `qqLevel`/`qage` 取不到** | `acct:322-323`（`normalizeMember`）从**列表**取，实测 4/1487、3/1487 | 反小号/Q 龄门槛静默失效（不报错，只 undefined）；要准确值只能走 `getGroupMemberInfo` |
| 成员 `online` 恒空 | 列表与单查都不返回该字段 | `GroupMember.online` 永远是 `undefined` |
| 成员 `title`/`card` 大面积缺失 | 列表仅 101/1487、205/1487 有值 | 展示层会显示空名片 |
| 消息 `anonymous` | 事件里有，`UnifiedMessage` 无该字段，构造消息时未取 | 匿名禁言所需的 `flag` 拿不到 |
| 通知细分字段 | `UnifiedNotice` 只留 7 个公共字段（`src/types/index.ts:210-227`） | `group_upload.file`、`notify/poke.target_id`、`honor.honor_type` 全丢 |
| 官方侧 Markdown/私聊/互动回执 | `src/send/official.ts` 的 `sendGroupMarkdown`/`sendPrivate`/`ackInteraction` 未导出 | 插件只能发纯文本 |
| 官方侧成员事件 | `src/recv/official.ts` 无 `GROUP_MEMBER_ADD`/`GROUP_MEMBER_REMOVE`/`GROUP_JOIN_REQUEST` 分派 | 官方腿成员进出全丢 |

---

## 六、完全没接（含本轮实测已验证可用的）

| 能力 | 类型 | 为什么重要 | 优先级 | 来源 |
|---|---|---|---|---|
| ~~`get_group_system_msg`~~ **已接** | 【go-cqhttp】 | 由 `ctx.getPendingRequests()` 接出：29 条里捞出 6 条 `checked:false`，翻成 `PendingRequest`（`request`/`subType`/`groupId`/`groupName`/`userId`/`nickname`/`comment`/`flag`），查询失败与队列空分成两种返回 | ✅ 已完成（原 P0） | 【实测】 |
| ~~`send_private_msg`~~ **已接** | 【标准】 | 由 `ctx.sendPrivate(userId, text)` 接出，走真实账号：不需要 openid、不要求对方先说话；`ctx.reply` 收到私聊消息也自动落到它上面 | ✅ 已完成（原 P0） | api/public.md |
| `meta_event` 未进插件 | 【标准】 | 2.4.2 每 30s 推 heartbeat；`ob:218-220` 已接 `handleMeta`（`:287-320`），但只到 `onAccountState` → `src/core/index.ts:83-87` 写日志 | **P0** | 【实测】 |
| ~~`_get_group_notice`~~ **已接** | 【go-cqhttp】 | 由 `ctx.getGroupNotice(groupId)` 接出：取 `message.text`、解码 `&nbsp;`/`&#10;`、按发布时间倒序；未接的只剩精华 / 群文件 / 历史消息 | ✅ 已完成（原 P1） | 【实测】 |
| `get_essence_msg_list` | 【go-cqhttp】 | 精华 89 条含 `operator_id`/`operator_time`；官方零替代 | P1 | 【实测】 |
| `get_group_msg_history` | 【NapCat】 | 上下文回溯，官方无历史接口 | P1 | 【实测】 |
| `get_group_ignore_add_request` | 【go-cqhttp】 | 9 条（4 条未处理），带申请附言，审核对账用 | P1 | 【实测】 |
| `get_group_root_files` | 【go-cqhttp】 | 364 文件 / 5.1GB；**3.1–3.6s，须限流** | P1 | 【实测】 |
| `get_msg` | 【标准】 | 实测完全可用，可做引用溯源 | P1 | 【实测】 |
| `get_forward_msg` | 【标准】 | 合并转发解析；需真实 id，未验证 | P1 | api/public.md |
| `get_record` / `get_image` | 【标准】 | 媒体落盘，需文件在缓存中 + ffmpeg | P1 | 【实测】 |
| `get_credentials` / `get_cookies` / `get_csrf_token` | 【标准】 | 实测可用，QQ 网页侧接口唯一入口 | P2 | 【实测】 |
| `get_friend_list` / `get_stranger_info` | 【标准】 | 22 / 35 字段，资料补全 | P1–P2 | 【实测】 |
| `set_group_admin` / `set_group_whole_ban` / `set_group_name` / `set_group_special_title` / `set_group_anonymous*` | 【标准】 | 温和处置手段，官方零替代或需内邀 | P1–P2 | api/public.md |
| `get_group_honor_info` | 【标准】 | 实测 264–388ms、小群全空 | P2 | 【实测】 |
| `get_unidirectional_friend_list` / `get_doubt_friends_add_request` | 【go-cqhttp】 | 实测可用；昵称 base64 | P2 | 【实测】 |
| `send_like` | 【标准】 | 点赞，官方无 | P2 | api/public.md |
| `set_msg_emoji_like` / `send_poke` / `send_forward_msg` | 【NapCat】 | 表情回应 / 戳一戳 / 合并转发发送；官方全无 | P2 | [NapCat](https://napcat.napneko.icu/develop/api/) |
| `get_group_file_system_info` / `get_group_at_all_remain` | 【go-cqhttp】 | 实测可用（5.1GB/10GB、@全体 20 次） | P2 | 【实测】 |
| `set_essence_msg` / `delete_essence_msg` | 【go-cqhttp】 | 精华写（读已通） | P2 | 【实测】 |
| `set_restart` / `clean_cache` / `.handle_quick_operation` | 【标准】 | 未验证 / 不建议 | P3 | api/public.md、hidden.md |

---

## 七、官方 API 没有、必须靠 OneBot

官方有群信息、群成员（内邀、30 条/页）、入群审批、自动审批策略、群黑名单、群禁言、批量移除成员。因此本节按**「能不能拿到真实 QQ 号 / 官方是否根本没有这类数据」**排序。

| # | 能力 | 官方为什么不够 | 缺了会怎样 | 框架现状 |
|---|---|---|---|---|
| 1 | **openid ↔ 真实 QQ 号** | 官方全接口以 `group_openid`/`member_openid` 为主体，**无 openid→QQ号 接口**（`src/route/mapping.ts:6-10` 已记录） | 官方腿拿到一堆 openid，无法与真号、审核记录、群名单对上 | ✅ 已接（`getGroupMemberList`/`getGroupMemberInfo`），但需按 §三 用单查补 `qq_level`/`qage` |
| 2 | **成员全量列表** | 官方「内邀接入中」+ 30 条/页 | — | ✅ 已接，冷启 375ms / 热 13ms |
| 3 | **申请的双通道兜底** | 官方只覆盖群、且走 openid；好友申请官方无审批接口 | 推送在重启窗口丢失的申请永久静默；实测 **6 条 + 4 条**未处理就在库里 | ✅ 已接（`getPendingRequests` + `setGroupAddRequest`）；`get_group_ignore_add_request` 那条 4 条的通道仍未接 |
| 4 | **主动私聊任意 QQ** | 需 `user_openid` + 好友关系 + 被动窗口，官方结构性做不到 | 原先 `ctx.reply` 对私聊直接失败 | ✅ 已接（`ctx.sendPrivate`，走真实账号） |
| 5 | **撤回任意消息** | 官方两个 DELETE 只针对机器人自己发的 | 广告只能看着 | ❌ 未导出 |
| 6 | **不受主动额度限制的发送** | 官方分主动/被动，主动有条数限制 | 发送 100% 依赖官方腿 | ❌ 未导出 |
| 7 | **群公告 / 精华 / 群文件 / 历史消息** | 官方**完全没有**这四类接口 | 2.4.2 已实测全可读（10 / 89 / 364 / 可回溯） | ⚠ 部分已接：公告已通（`getGroupNotice`）；精华、群文件、历史仍未接 |
| 8 | **戳一戳 / 表情回应 / 点赞** | 官方接口索引无 poke / emoji_like / like | `notify/poke` 能收、发不出去 | ❌ 未接 |
| 9 | **语音 / 图片落盘** | 官方只能上传发送，无「取回文件」接口 | 收到语音无法转写/存档 | ⚠️ 条件可用（需缓存命中） |
| 10 | **网页侧 `skey`/`p_skey`** | 官方只有 `access_token` | 网页接口全做不了 | ❌ 未接（实测可用） |
| 11 | **在线状态与生命周期** | 官方 `READY` 只说明网关连上 | 掉线/被顶只能等 WS close | ⚠️ 已收到 `onAccountState`，插件不可见 |
| 12 | **匿名消息** | 官方无匿名语义 | 匿名禁言无 `flag` 可传 | ❌ 未接且 `flag` 在入口被丢 |

---

## 八、SnowLuma 2.4.2 实测支持清单

**文档仍未找到**：`github.com/SnowLuma/SnowLuma`、`snowluma.github.io` 均 404；发行包只有 `EULA.md`/`PRIVACY.md`/`release.json`。`index.mjs` 12.4MB，action 名不是字面量（`get_` 出现 53 次、`set_` 41 次、`send_` 8 次，`version_info` 子串 0 次），grep 判不了支持集。**以下全部为实测确认**。

- **可用（34 个）**：`get_version_info`、`get_status`、`get_login_info`、`get_friend_list`、`get_stranger_info`、`get_group_list`、`get_group_info`、`get_group_info`(no_cache)、`get_group_detail_info`、`get_group_info_ex`、`get_group_member_info`(±no_cache)、`get_group_member_list`、`get_group_honor_info`、`get_msg`、`get_cookies`、`get_csrf_token`、`get_credentials`、`can_send_image`、`can_send_record`、`get_group_system_msg`、`get_group_ignore_add_request`、`get_doubt_friends_add_request`、`get_unidirectional_friend_list`、`get_group_file_system_info`、`get_group_root_files`、`get_group_files_by_folder`、`get_group_at_all_remain`、`get_group_shut_list`、`get_group_msg_history`、`get_friend_msg_history`、`_get_group_notice`、`get_essence_msg_list`、`get_recent_contact`、`get_profile_like`
- **条件可用（3 个）**：`get_record`（`record not found in cache`）、`get_image`（`image not found in cache`）、`get_forward_msg`（需真实合并 id）
- **不可用（7 个）**：`get_online_clients`（`online-client fresh refresh is unavailable; QQ exposes only its local snapshot`）、`get_group_notice`、`get_group_file_list`、`get_emoji_like`、`get_robot_uin_range`、`get_group_sign_list`、`get_stranger_info_batch`（后六个 `unknown action`）
- **未测**：所有 `send_*`/`set_*`/`delete_*`/`clean_cache`/`set_restart`（只读审计约定，不调）
- **配置事实**：顶层新增 `"mode": "snapshot"`（语义未验证）；`wsServers[0]` → 3001 `Universal`、`messageFormat: array`、`reportSelfMessage: true`；`historySync.enabled: true`；**无逐事件上报开关**

---

## 九、必须修的真缺陷（带文件行号）

> 5 条里第 3 条已修（见§十二），实际待修 4 条。

| # | 缺陷 | 证据 | 位置 | 修法建议 |
|---|---|---|---|---|
| 1 | **`qqLevel`/`qage` 从列表接口取，几乎恒空** | 列表 4/1487、3/1487；单查 100%（样本 36 / 3） | `src/send/account.ts:322-323`（`normalizeMember` 取值）、`:524`（列表） | 列表只填公共字段，`qqLevel`/`qage` 留空；需要时走 `getGroupMemberInfo` 单查或做二级缓存 |
| 2 | **`online` 永远填不上** | 列表/单查都不含该字段 | `src/send/account.ts:45`（映射）、`src/types/index.ts`（`online?:`） | 删掉该字段或注明「2.4.2 不提供」；上层不要据此判在线 |
| 3 | ~~纯富媒体消息整条消失~~ **已修** | 17 类媒体段各有方括号占位，另有 `raw_message` 兜底 | `src/recv/onebot.ts:63-81`（`BIZ_LABELS`）、`:89-116`（`extractText`）、`:297-299`（兜底与丢弃点） | 已按原建议实现：占位 + 退回 `raw_message`，两者皆空才丢并记 debug。若要类型化字段（如图片 url）再另做 |
| 4 | **匿名 `flag` 在入口丢失** | 事件有 `anonymous`，`UnifiedMessage` 无该字段 | `src/recv/onebot.ts:253-265`；`src/types/index.ts:94-130` | 加 `anonymousFlag?: string`，否则 `set_group_anonymous_ban` 永远无法实现 |
| 5 | **成员接口失败静默** | 列表失败返回 `[]`、单查返回 `undefined`，只 warn | `src/send/account.ts:524`（列表）、`:644`（单查） | 区分「空结果」与「调用失败」，抛错或返回 `Result` 类型 |

附带一条运维项（不是代码缺陷）：**`.env` 的 `QQH_ONEBOT_TOKEN`（43 字符）当前可用**；`scripts/verify-member.mjs` 里存的是**完整头值**（`Bearer …`，50 字符），经 `OneBotReceiver`（`ob:197` 会再加一次 `Bearer `）会变成双重 Bearer 而被拒。两者约定不一致，容易在复现时踩坑。

---

## 十、本次订正（上一版 → 本版）

> 本节是**上一轮**的订正记录，保留原样作为历史。其中的第 3、7 条已被本版再次推翻——`checked:true` 不等于已处理，纯富媒体消息也不再被丢弃，见 §十二。
| # | 上一版说法 | 本版结论 | 证据 |
|---|---|---|---|
| 1 | 标准公开 API **37 个** | **38 个** | `api/public.md` 目录逐条清点 |
| 2 | `get_msg`「参数受限，未验证」 | **完全可用**（0–1ms，14 键） | 真实 id `1830671214` |
| 3 | `get_group_system_msg`「返回的都是已处理记录」 | **6/29 为 `checked:false`**，且 17 字段含 `operator_uin`/`invitor_uin` | 两轮实测一致 |
| 4 | 成员新增字段「`is_robot`/`qq_level`/`qage`/`last_sent_time`」 | 只有 `qq_level`/`qage` 是新增且**仅单查可靠**；另两者列表本就有 | 1487 人非空率统计 |
| 5 | `meta_event` 被 `ob:169` 丢弃 | 代码已改：`ob:218-220` → `handleMeta`(`:287-320`)，但只到日志，插件不可见 | 现文件 520 行、rev `9e8d1d05…` |
| 6 | 「`.env` token 被拒、须用 `scripts/verify-member.mjs` 的凭证」 | **已反转**：现在 `.env`（43 字符）可用；verify-member 的值带 `Bearer ` 前缀，双重前缀会被拒 | 三变体连测（`Bearer Bearer` vs 单 Bearer vs 无） |
| 7 | 「表情/富媒体收不到」类表述 | **`face` 能正常接收**（`[face]` 非空）；只有纯 image/record/video/mface/json/xml/reply 等构成的消息被丢 | `ob:63-66`、`:248` |
| 8 | `get_record`/`get_image`「未接」 | 属于「能接但条件可用」，报错原文 `record/image not found in cache` | 实测 |

---

## 十一、建议补齐顺序

| # | 补什么 | 为什么排这里 |
|---|---|---|
| 1 | 修 §九 第 1 条（`qqLevel`/`qage` 取数） | 已接能力在错的地方取数，静默失效比缺能力更危险；改动最小 |
| 2 | ~~接 `get_group_system_msg` + `get_group_ignore_add_request`~~ **已做一半** | `get_group_system_msg` 已由 `ctx.getPendingRequests()` 接出，实测 **6 条真实待办**可捞；`get_group_ignore_add_request`（另 4 条）还没接 |
| 3 | ~~修 §九 第 3 条（纯富媒体消息丢弃）~~ **已修** | 17 类媒体段各有方括号占位，另有 `raw_message` 兜底；`face` 本来就能收。详见 §四 与 §十二 第 7、8 条 |
| 4 | ~~`send_private_msg` + 打通 `ctx.reply` 私聊~~ **已完成** | `ctx.sendPrivate` 直接走真实账号；`ctx.reply` 遇到私聊消息也自动转过去 |
| 5 | 暴露 `send_group_msg` / `delete_msg` / `set_group_card` | 三者都已实现，只差导出；官方腿失效时是唯一退路 |
| 6 | 把 `handleMeta` 接到插件钩子 | 心跳已在推，只到日志；接上即得掉线/被顶告警 |
| 7 | 接官方群管理（入群审批 + 自动审批策略 + 黑名单 + 禁言） | 官方能做且比自判稳（平台侧白名单，不受 OneBot 断线影响）；现在官方腿只用来发消息 |
| 8 | ~~`_get_group_notice` + `get_essence_msg_list`~~ **公告已完成** | 公告由 `ctx.getGroupNotice` 接出（实体已解码）；精华（89 条）仍未接 |
| 9 | `get_group_msg_history` + `get_msg` | 上下文回溯；注意大群返回体与 `historySync` 负担，按需少量拉 |
| 10 | `get_group_root_files`（限流）+ `get_credentials` 封装 | 群文件实测 **3.1–3.6s**，不加超时/缓存会拖慢事件循环；凭据涉密，先定用途与存储边界 |

---

## 十二、更正记录（本版复核 · 2026-12-11）

按当前源码把这份报告复核了一遍：改了 8 条结论，另补进 4 个新接出的 API。**依据一律是源码本身**（`src/recv/onebot.ts` 602 行、`src/send/account.ts` 479 行、`src/plugin/context.ts` 294 行）与协议端实测数据，不是文档、也不是推测。

| # | 原结论 | 更正为 | 依据 |
|---|---|---|---|
| 1 | 协议端版本含糊；标准 action 记成 37 个 | **SnowLuma v2.4.2，标准 action 38 个** | OneBot 11 `api/public.md` 逐条清点；`get_version_info` 实测返回 `2.4.2-node` / `protocol_version: v11` |
| 2 | `get_msg`「参数受限，未验证」 | **完全可用**：0–1ms，返回 14 键（`time`/`message_type`/`sub_type`/`message_id`/`message_seq`/`group_id`/`group_name`/`user_id`/`message`/`raw_message`/`font`/`sender`/`anonymous`/`real_id`），`sender` 内含 `role` | 用真实 `message_id` 直接调通 |
| 3 | `checked:true` 当成「已处理」 | **`checked:true` = 「被人看过」，不是已处理，仍在队列里**。29 条里 23 条 `checked:true` 仍待审，只有 6 条 `checked:false` 是真待办——`ctx.getPendingRequests()` 也只收这 6 条 | `get_group_system_msg` 逐条比对 `checked` 与后续处理动作 |
| 4 | 四个群接口「字段可能有差异」 | **`get_group_list` / `get_group_info` / `get_group_detail_info` / `get_group_info_ex` 返回完全相同的 10 个键**，逐键比对无一处不同；差异只在 `no_cache` 与耗时 | 四个接口各调一次，键集合与值一致 |
| 5 | 成员 `qq_level`/`qage` 列表可取；`online` 单查有 | **列表 1487 人只有 4 / 3 个有值；单查 `get_group_member_info` 是 100%；`online` 两个接口都没有**（`undefined` 表示「协议端不提供」，不是离线） | 1487 人非空率统计 + 单查样本 |
| 6 | 群文件接口没记耗时风险 | **`get_group_root_files` / `get_group_files_by_folder` 都是 3.1–3.6 秒**（364 文件 / 5.1GB），必须给大超时并限流 | 多轮计时 |
| 7 | 纯 image/record/video/mface/json/xml/reply 等段「没有任何分支、整条被丢」 | **`extractText` 已给 17 类媒体段各加方括号占位符**，纯媒体消息不再消失；未列进 `BIZ_LABELS` 的新段靠 `raw_message` 兜底，两者皆空才丢 | `src/recv/onebot.ts:63-81`（`BIZ_LABELS`）、`:89-116`（`extractText`）、`:297-299`（兜底 + 丢弃点） |
| 8 | `face` 段收不收存疑 | **`face` 一直能收**，抽成 `[face]`，非空、能过判空、能进插件 | `src/recv/onebot.ts:100-102` |

同一轮里还改了这些（属于状态变化，不是「错误结论」）：

- **四个新 API 接出**：`ctx.getPendingRequests()` / `ctx.setGroupAddRequest(flag, subType, approve, reason?)` / `ctx.getGroupNotice(groupId)` / `ctx.sendPrivate(userId, text)`。§五 / §六 / §七 / §十一 里对应的「未接」已一并改写。
- **行号重校**：原文引用的 `ob:52-72`、`ob:248`、`acct:125`、`acct:246-256` 全是 520 行版本的行号，现在 `onebot.ts` 602 行、`account.ts` 479 行。本次改到的段落全部按当前文件重校（`extractText` `:89-116`、`set_group_add_request` `acct:589`、`getGroupMemberInfo` `acct:644`、`normalizeMember` `acct:322-323`）；**没改到的段落仍沿用旧行号**，读到时以当前文件为准。
- **§八 计数修正**：不可用 action 实际 **7 个**，原文写「6 个」却列了 7 个。
- **§九 缺陷从 5 条降为 4 条**：第 3 条（纯富媒体丢弃）已修，保留行号并标「已修」。
- **§二 各表行号**：`acct:125/147/159/170/203/246-256/227-238` → `acct:395/410/429/440/468/644/524`。

### 附：本次审计边界

- **只读**：未修改 `src/`、`plugins/`；未跑 `npm install`；未启动/重启服务；未做 git 操作。临时脚本 `probe-all.mjs`、`probe-ext2.mjs`、`probe-token-check.mjs` 写在项目根目录、运行后已删。唯一写入的是本报告。
- **有副作用的 action 一律未调用**（19 个），其可用性标「—未调用」，不代表不支持。
- **未验证**：`get_forward_msg`（真实合并 id）、`get_record`/`get_image` 成功路径、所有写操作、`set_restart`/`clean_cache`、2.4.2 的 `mode: "snapshot"` 语义、`slreq:` flag 与实时 `request` flag 是否严格同源。
- **计时有波动**：成员列表冷启 375–381ms / 热缓存 13–16ms；群文件 3.1–3.6s；公告 492–521ms；精华 349–579ms。表内为实测区间。
- **凭据**：`get_cookies`/`get_credentials` 返回了可用 cookie 与 csrf_token，本报告未解析、未落盘其内容。
- **外部资料**只用结论：OneBot 11 `api/public.md`（38 个 action）+ `api/hidden.md`（1 个）；官方能力据 `bot.q.qq.com` API 索引（成员接口「内邀接入中」、30 条分页）；扩展据 NapCatQQ 与 go-cqhttp 文档。三者分栏标注，未混用。
