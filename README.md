# magpie-musicbuddy

MusicBuddy（腾讯音乐 AI 音乐创作平台，`https://www.musicbuddy.cn`）的 magpie 反代插件。

基于对前端 bundle 的完整逆向（174 端点、AG-UI 协议、鉴权头、登录方式、积分/活动机制），把 MusicBuddy 的对话能力接入 magpie 的 OpenAI 兼容接口。

## 逆向依据

| 文档 | 内容 |
|---|---|
| `../../evidence/api-map.md` | 174 条端点全表（登录/创作/积分/邀请/发行/签约等） |
| `../../evidence/agui-protocol.md` | AG-UI 协议（chat/run-stream/models/sessions/SSE 事件） |
| `../../evidence/features.md` | 创作功能请求体、签到/每日积分机制、邀请活动字段 |
| `../../evidence/auth-points.md` | 登录方式、积分规则、活动端点 |
| `../../evidence/login-flow.md` | OAuth/MCP 授权链路（如已交付） |

## 关键协议

- **端点**：`POST /openapi/musicbuddy/api/agui/chat`（AG-UI），`GET /api/agui/models`
- **鉴权头**：`tme-header-token: <token>` + `X-MusicBuddy-Client-Version: 20261204T111152301Z`
- **token 来源**：登录后 localStorage `musicBuddyHeaderToken`
- **协议翻译**：OpenAI `chat/completions` → AG-UI `{threadId,runId,messages,state,tools,context,forwardedProps}`；AG-UI SSE（`TEXT_MESSAGE_CONTENT.delta` 等）→ OpenAI `chat.completion.chunk`

### 积分倍率与真实计费（0.1.1 落地）

服务端按输入 token × 模型倍率计费，插件把三处都做进去了：

1. **模型倍率徽章**：`/api/agui/models` 的 `costMultiplier` → magpie 标准 `rate` 字段（`x0.10` 两位小数），GUI 渲染成浅灰徽章 `0.10×`；`limit.context` 渲染 `1M`，与 magpie 其他插件（freepi）徽章样式一致。名字里不再手写倍率文本，避免重复。`costMultiplier` 前端只做展示，不参与客户端计费（源码 GDe() 实证）。
2. **真实扣分进 usage**：AG-UI CUSTOM 事件 `musicbuddy.run_billing_summary`（value: `{status,chargedPoints,frozenPoints,breakdown:{agentModelPoints,toolModelPoints,toolPoints},updatedAt}`）→ OpenAI `usage.charged_points` / `completion_tokens`（不再写死 0）。计费等式 `chargedPoints === agentModelPoints+toolModelPoints+toolPoints`，**settle 帧优先于 pending**，持续监听整条 SSE（不绑 RUN_FINISHED）。
3. **计费账本进卡片**：`usage()` 增加「本次运行消耗」窗口（已结算 N 积分 · M 次调用），数据来自 `run_billing_summary` 真实结算，跨全局共享（兼容 magpie 双队列）。

实测（真实 token）：流式与非流式 chat 均返回 `charged_points:1`、`billing_status:"settled"`；余额 9899→9898 与扣分闭合。倍率徽章实测（0.1.2）：`ds-v4.1-flash → rate x0.10 → 0.10×`、`k3.1-pro → x1.86 → 1.86×`、`glm-5.3 → x0.60`，均带 `limit.context=1048576 → 1M`；无 `costMultiplier` 的 mureka 不显示倍率徽章。

## 登录方式

1. **粘贴访问令牌**（推荐）：登录 musicbuddy.cn 后 F12 → Application → Local Storage → 复制 `musicBuddyHeaderToken`
2. **手机号 + 验证码**：需先过腾讯滑块（aid=25204103），纯接口调用可能要求 `ticket`/`randstr`
3. **浏览器登录**：宿主抓 token 后回传（可选）

平台另有 QQ OAuth（client_id=1905540601，state 见 qq-login bundle）、微信快捷登录（`wx/quickAppLogin`，无 appid 在前端）、微信扫码（`getReqId?businessType=wxlogin` → `createMpQRCode` → `qrCode/login` 2s 轮询）、独立 Passport OAuth（PKCE S256，client_id=`musicbuddy-web`，scope=`profile account`）——全部已逆向。

**OAuth 第三方接入结论**（login-re 实测）：平台有标准授权码+PKCE，但 redirect_uri 固定本域 `/musicbuddy/pages/oauth/callback`，无法注册第三方回调；MCP consent flow 由 WorkBuddy 客户端签发且强依赖浏览器 cookie+csrfToken+已绑手机号。因此**推荐"浏览器登录态复用"**：登录后从 localStorage 导出 `musicBuddyHeaderToken`，直接当 `tme-header-token` 用——这是本插件的主路径。

token 失效业务码：`090001`/`100007`/`040003` 或 HTTP401；**无 refresh 端点**，失效必须重登。

## 积分/签到

**无独立签到接口**。每日登录积分由服务端在登录成功后自动发放：
- `GET /api/points/reward-rules` 下发规则（scene: `FIRST_LOGIN` / `DAILY_LOGIN`）
- `GET /api/message-popups` 推送奖励通知（`triggerType:"POINT_REWARD"`, `rewardPoints`, `validityDays`）
- `GET /api/points/current` 查余额

本插件的 `usage()` 拉 `points/current` 展示积分余额（含 `frozenPoints`），并叠加真实计费账本窗口。

## 健壮性（0.1.1 修复）

- **SSE body 空闲看门狗**：只有真实 `data` 事件续期，纯心跳/注释不续期，默认 45s（`sseIdleMs` 选项可调）——防上游只发心跳挂死（陷阱 #91 同款）。
- **会话缓存 Promise 去重 + TTL + LRU**：同 sessionID 并发只建一次 AG-UI 会话，30min TTL、上限 500，防 threadId 串错与内存泄漏。
- **403 不再误判掉登录**：仅 401 + 失效业务码判 `signIn:expired`；403 多为审核/限流/WAF，走 502/503 + kept，避免宿主写 lapsed 粘性标记（陷阱 #84）。
- **SSE 兼容 CRLF** 分隔、跳过注释/心跳/`event:meta` 帧；RUN_ERROR/FINISHED 提前结束会 cancel 底层流。
- 失效业务码集中到 `constants.mjs` 的 `isExpiredCode()`，单点维护。

## 装配

```powershell
# 1. 本地路径装插件（不触发 GitHub spec 的 sha 陷阱）
magpie plugin add <此目录绝对路径>

# 2. 登录（推荐粘贴 token）
magpie plugin login musicbuddy

# 3. 关键：打开 provider（add/login 后必做，否则 404）
magpie provider on musicbuddy

# 4. 验证
magpie provider test musicbuddy
magpie provider list
```

⚠️ 装配注意（来自 KNOWN_ISSUES）：
- 不要随意停/重启 magpie（BUG #5）
- `plugin off/on`、重启、`quota refresh` 后都要重跑 `magpie provider on musicbuddy`（陷阱 #6）
- 改 profile 的 `package.json` 会重建 kernel 中断所有会话（陷阱 #81）——装插件本身通过 `magpie plugin add` 不直接改 profile package.json

## 测试

```powershell
& "D:\DSH NEXT\Harness\dsh-home\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe" --test test.mjs
```

36 项单测覆盖：凭据解析、AG-UI 请求转换、SSE 解析（CRLF/心跳）、流/非流翻译、**计费事件解析与 settle 优先**、**body 空闲看门狗**、**threadCache 去重**、**403 不标 expired**、**401 区分真过期 vs 缺 X-Account-Id**、**accountId 透传**、模型目录**倍率标签**、工厂契约、checkin 四场景。

## 网关实测（0.1.1）

```
# 经本机网关 3425 打 musicbuddy/ds-v4.1-flash-official
usage: {"prompt_tokens":26105,"completion_tokens":2,"total_tokens":26107,"charged_points":2,"billing_status":"settled"}
```

## 0.1.3：401 分类加固 + X-Account-Id 透传（issue #3）

- **实测前提校正**：真实 token 对 `/user/info`、`/api/points/current`、`/api/agui/models` 带不带 `X-Account-Id`（正确/伪造/缺省）均返回 200 —— 本账号不强制该头（与已知结论一致）。但 issue #3 报告的「缺头 401」在部分账号/时段成立，故做无副作用加固。
- **401 不再一律判过期**：`parseMb` 解析 body，点名 `X-Account-Id` 的 401 归为 `missingAccountId`（400/invalid_request），不再误标 `expired`——避免「缺账号 ID 却被判登录失效→反复登录死循环」。
- **账号 ID 全链路透传**：浏览器登录从 `localStorage['musicBuddyHeaderToken:account'].accountId` 抓取；粘贴登录可从 `user/info` 兜底获取或手动填写；所有 AG-UI/points 请求自动带 `X-Account-Id`。
- 验证：36 单测全绿（含 9 项 401 分类/透传回归），6 文件语法检查通过，真实 token E2E models/usage/chat 全 200。

## 未解项

- `state.model_selection` 的 category key（服务端按 `model_id` 自行决策，当前传空对象可用）
- `/api/agui/chat` 是否要求特定 `client_protocol_version` / `forwardedProps.clientRuntime` 形状（当前值实测可用）
- 倍率乘在 token 还是按次：前端无源码可判（计费在服务端），结合 `usedInputTokens` 与倍率分档推断为输入 token × 倍率
- magpie 网关 `/v1/models` 不透传插件的 `model.name`，倍率标签在插件层可见、网关层仅显示 id（网关行为，非插件问题）
