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

本插件的 `usage()` 拉 `points/current` 展示积分余额。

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

13 项单测覆盖：凭据解析、AG-UI 请求转换、SSE 解析、流/非流翻译、模型目录、工厂契约。

## 未解项（需登录态抓包）

- 模型 id 具体值与 category 分类（服务端下发）
- `state.model_selection` 的 category key
- CUSTOM 事件里是否带积分消耗字段
- `/api/agui/chat` 是否要求特定 `client_protocol_version` / `forwardedProps.clientRuntime` 形状
- `points/current` 响应的确切余额字段名（usage 已做多字段回退）

这些不影响插件骨架可用，但登录后实测可进一步精确化。

## 登录态实测修正（2026-12-08）

以下都是登录后拿真实 token 打出来的结果，覆盖上面「未解项」中的若干条。

- **AG-UI 与积分接口强制要求 `X-Account-Id`（正整数）**。缺这个头时 `/openapi/musicbuddy/api/agui/*` 与 `/api/points/current` 一律返回 `HTTP 401 · code=UNAUTHORIZED · 请求头 X-Account-Id 必须为正整数`，而 `/openapi/musicbuddy/user/info` 照常 200 —— 别把这个 401 误判成 token 失效。
- 该值不在 token 里。前端把 `{ token, accountId }` 写在 `localStorage['musicBuddyHeaderToken:account']`，登录时必须与 `musicBuddyHeaderToken` 一起抓，否则等于没登录。
- 模型目录实测 **15 条 / 10 个唯一 id**：同一个 id 会同时出现在 `text` 与 `lyrics` 两个 category 下（单价相同、用途不同），按 id 去重会丢信息，展示名里带上分类。
- 上下文窗口 **1,048,576 tokens**（`context_usage_updated` 事件自报），不是 128k；`maxTokens` 仍为 32768。
- `musicbuddy.run_billing_summary` 事件带本次扣费 `chargedPoints`（含 `breakdown`）；`context_usage_updated` 带 `usedInputTokens` / `contextWindowTokens`。流式翻译已用 `usedInputTokens` 填 `usage.prompt_tokens`；输出侧 token 数上游不给，`completion_tokens` 保持 0。
- `points/current` 的余额字段确定是 `data.{availablePoints,frozenPoints,totalPoints}`。
- **客户端 tools 会被上游接受，但不会被注入模型提示**。实测传 `get_weather` 后，模型仍去调用服务端自己的 `skill_load` / `websearch`（TOOL_CALL_START → TOOL_CALL_END，无 ARGS，服务端执行完直接产出文本）。因此本插件只做 tools 透传，不把服务端工具事件翻译成 OpenAI `tool_calls`——翻译了会让宿主去执行它自己已经执行过的工具。tools 定义只接受 `name` / `description` / `parameters` 三个字段，多一个 `metadata` 直接 400。
