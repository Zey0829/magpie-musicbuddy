<div align="center">

<img src="assets/icon.png" width="112" alt="MusicBuddy">

# MusicBuddy for magpie

### 把 MusicBuddy 的 AG-UI 对话翻译成 OpenAI 接口：浏览器抓 token、在线模型目录、积分余额与每日登录核对一起接好。

[![version](https://img.shields.io/badge/version-0.1.0-111111)](package.json)
[![channel](https://img.shields.io/badge/channel-AG--UI-2f81f7)](#协议)
[![login](https://img.shields.io/badge/login-2%20methods-6ea8fe)](#登录方式)
[![node](https://img.shields.io/badge/node-22.19%2B%20%7C%2024%2B-3c873a)](#安装与测试)

<sub>非官方插件 · 独立分支 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

> 非官方插件，与腾讯音乐 / MusicBuddy 没有隶属或合作关系。
> 从上游 `nircikt/magpie-musicbuddy` 转为独立分支，上游不再合并，本仓自行维护。
> 协议细节来自对 MusicBuddy 前端 bundle 的逆向分析，上游改版可能导致失效。

把 **MusicBuddy**（[musicbuddy.cn](https://www.musicbuddy.cn)，腾讯音乐的 AI 音乐创作平台）的对话能力接进 [magpie](https://usemagpie.ai)。MusicBuddy 网页端聊天走内部 AG-UI 协议；插件在 magpie 里注册 provider `musicbuddy`，把客户端发来的 OpenAI `chat/completions` 请求翻成 AG-UI，再把上游 SSE 翻回 OpenAI 流。接好之后，在能选 OpenAI 兼容 provider 的客户端里选 `musicbuddy` 下的模型就能开聊。

## 它做了什么

| 钩子 | 做什么 |
|---|---|
| `config` | 注册 provider `musicbuddy`，`npm` 用 `@ai-sdk/openai-compatible`，`api` 指到 `https://www.musicbuddy.cn/openapi/musicbuddy/api`，预置静态兜底模型 `musicbuddy-auto` |
| `provider.models` | 用登录态的 token 拉服务端模型目录；没登录或拉取失败时回退静态兜底 |
| `chat.headers` | 仅当请求的 providerID 是 `musicbuddy` 且带 `sessionID` 时生效：把宿主的 `sessionID` 写进 `x-musicbuddy-session-id` 请求头（最长 128 字符），后续用作 `threadId` 缓存的键 |
| `auth.methods` | 两种登录：浏览器登录自动抓 token、粘贴访问令牌 |
| `auth.loader` | 接管 OpenAI 兼容请求，翻译成 AG-UI 对话并翻回 OpenAI 流或 JSON |
| `auth.usage` | 查 `points/current`，在额度卡显示积分余额 |
| `auth.checkin` | 查今天的积分流水，核对每日登录积分有没有到账 |
| `auth.refresh` | 不续期；已登录时直接返回 `undefined`，未登录时抛 `signIn: expired` 错误 |

## 协议

### 端点和请求头

基址是 `https://www.musicbuddy.cn/openapi/musicbuddy`（`API_BASE`），AG-UI 接口都在 `/api/agui` 下面。下表是插件实际调用的接口；其余逆向得到的路径常量留在 `src/constants.mjs` 里，当前没有用到。

| 用途 | 请求（接在 `API_BASE` 后） | 常量 | 超时 |
|---|---|---|---|
| 模型目录 | `GET /api/agui/models` | `P_MODELS` | 15 秒 |
| 创建会话 | `POST /api/agui/sessions/create` | `P_SESSION_CREATE` | 20 秒 |
| 对话 | `POST /api/agui/chat` | `P_CHAT` | 选项 `timeoutMs`，默认 180000 毫秒 |
| 积分余额 | `GET /api/points/current` | `P_POINTS_CURRENT` | 10 秒 |
| 积分流水 | `GET /api/points/consumptions?pageNo=1&pageSize=100` | `P_POINTS_CONSUMPTIONS` | `timeoutMs`，取不到有效值时回退 15000 |
| 校验令牌 / 用户信息 | `GET /user/info` | `P_USER_INFO` | 15 秒 |

带 token 的请求统一带这些头（`mbHeaders`）：

- `tme-header-token: <token>`；`X-MusicBuddy-Client-Version: 20261204T111152301Z`
- `tme-header-herf: https://www.musicbuddy.cn/app`；`tme-source-platform: web`
- `tme-header-trace`：每次请求新生成的随机 UUID（去掉横线）
- `Origin: https://www.musicbuddy.cn`；`Referer: https://www.musicbuddy.cn/app`
- 公共头还有 `Content-Type: application/json;charset=utf-8`、`Accept: application/json, text/plain, */*` 和一个 Chrome/132 的 UA

token 来自登录后 `localStorage` 的 `musicBuddyHeaderToken`（也认 `tme-header-token`）。

### 会话与请求翻译

- 建会话时请求体是裸的 state 对象 `{"agent_id":"musicbuddy","client_protocol_version":"20261204T111152301Z"}`，返回里取 `session.id` 或 `data.session.id` 当 `threadId`。代码注释记：写成 `{state: "..."}` 会被上游 400「state 必须是对象」。
- `threadId` 按 `token 前 12 位 + ":" + (sessionID || "default")` 缓存在进程内 `Map` 里复用；会话创建失败（非登录失效）时，本轮 `threadId` 传空字符串继续发一次。
- OpenAI → AG-UI 的字段对应：

| OpenAI 请求 | AG-UI 请求 |
|---|---|
| `messages` 里的 `system` | 拼进 `state.system_prompt`，不放进 `messages` |
| `user` / `assistant` / `tool` 消息 | 映射成 `{id, role, content, toolCallId?}`；`content` 不是字符串时 `JSON.stringify` |
| `model`（缺省 `musicbuddy-auto`） | `state.model_id`；`state.model_selection` 固定 `{}` |
| — | 顶层补 `threadId`、随机 `runId`、`tools: []`、`context: []`、`forwardedProps: {"clientRuntime":"magpie","clientCapabilities":[]}` |

### 响应翻译

| AG-UI SSE 事件 | OpenAI 输出 |
|---|---|
| `TEXT_MESSAGE_CONTENT` 的 `delta` | 流式进 `delta.content`；非流式累加到 `message.content` |
| `REASONING_MESSAGE_CONTENT` 的 `delta` | 流式进 `delta.reasoning_content`；非流式累加到 `message.reasoning_content` |
| `RUN_ERROR` | 流式发一个带 `error` 对象的结束帧并停止；非流式返回 502 和 `{"error":{"message":...,"type":"upstream_error"}}` |
| `RUN_FINISHED` | 流式发 `finish_reason: "stop"` 的结束帧 |
| `CUSTOM` / `TOOL_CALL` / `ACTIVITY` / `STATE_*` | 忽略 |

- 流式响应头带 `content-type: text/event-stream; charset=utf-8`、`cache-control: no-cache, no-transform`、`x-accel-buffering: no`，结束发 `data: [DONE]`；解析时坏帧跳过，读流出错会发 `type: "stream_error"` 的错误帧再结束。
- 非流式返回 `chat.completion` JSON，`finish_reason: "stop"`。
- 两种模式的 `usage` 都是 `{prompt_tokens: 0, completion_tokens: 0, total_tokens: 0}`，插件不统计 token。

### 错误与状态码

插件自己的错误体是 `{"error":{"message":...,"type":"error","code":...}}`；非流式 `RUN_ERROR` 的 502 例外，正文只有 `message` 和 `type`，没有 `code`。

| 场景 | HTTP | 错误码 / 行为 |
|---|---|---|
| 读不到登录态或没登录 | 401 | `sign_in_required`，响应头 `x-magpie-sign-in: expired` |
| 请求体不是合法 JSON 或为空 | 400 | `invalid_request_error` |
| 上游聊天返回 401 或 403 | 401 | `sign_in_required`，`expired` |
| 上游 HTTP 200 但业务码是 `090001` / `100007` / `040003` | 401 | `sign_in_required`，`expired` |
| 上游非 SSE JSON 且 `success: false` 或 `ok: false` | 502 | `upstream_error` |
| 上游返回非 SSE 的普通 JSON | 200 | 原样透传（兼容新版上游） |
| 上游其它非 2xx | 上游状态码 | `upstream_error`，正文只截前 300 字 |
| 等待超时 | 504 | `upstream_error` |
| 网络错误 | 503 | `upstream_unavailable` |
| 其它错误 | 500 | `upstream_error`，响应头 `x-magpie-sign-in: kept` |

## 登录方式

`magpie plugin login musicbuddy` 提供两种方式：

1. **浏览器登录（自动抓 token）**：插件在系统临时目录建一个一次性 profile（`musicbuddy-login-*`），带 `--remote-debugging-port` 启动本机 Chromium 内核浏览器打开 `https://www.musicbuddy.cn`。页面顶部会贴一条横幅提示；插件通过 CDP 的 `Runtime.evaluate` 每 1.5 秒读一次 `localStorage`，拿到 `musicBuddyHeaderToken`（回退 `tme-header-token`）后先调 `GET /user/info` 校验。通过后写一份自持备份（`~/.cache/magpie/musicbuddy-auth-<uid>.json`，目录权限 0700、文件 0600，写失败不阻塞），同时把账号记录交给宿主，然后自动关窗口并删掉临时 profile。等待上限 300000 毫秒（选项 `loginTimeoutMs`），超时或取消会报错并清理。
   - 找浏览器的顺序：Windows 先看系统默认浏览器是不是 Chromium 内核，再查注册表 App Paths（Chrome / Edge / 360 / QQ / Brave / Vivaldi / Opera / 搜狗 / 2345 / 猎豹 / Maxthon / UC / Quark 等），再看常见安装目录；其它系统看 `/usr/bin/google-chrome`、`chromium`、`/Applications/Google Chrome.app` 等固定路径。
   - 浏览器子进程启动时会清掉代理环境变量并设 `NO_PROXY=*`，避免它连本地 CDP 端口时绕道代理；CDP 的 HTTP 探测用 Node 原生 `http`，不走被宿主 patch 过的全局 `fetch`；`Runtime.evaluate` 走 WebSocket。
2. **粘贴访问令牌（`tme-header-token`）**：在浏览器登录 `musicbuddy.cn` 后打开开发者工具，Application → Local Storage → 复制 `musicBuddyHeaderToken` 的值粘贴。插件会去掉开头的 `Bearer `，再调 `GET /user/info` 校验，失败时给出原因（例如 `登录失效（code 090001）`）。

没有提供手机号 + 验证码登录：短信接口 `sendByPhoneVerify` 强制要求腾讯滑块的 `ticket` / `randstr`，代码注释记实测返回 `010001`「消息校验凭据不能为空」，纯文本输入过不去。要手机号登录就走浏览器登录，在隔离窗口里连同滑块一起完成。`src/credential.mjs` 保留了逆向得到的 `sendSms`、`mobileLogin`、`qqExchange`、`wxExchange` 助手，当前没有注册成登录方式；`QQ_CLIENT_ID`、`WX_APPID`、`CAPTCHA_AID` 等常量在 `src/constants.mjs`。

Token 失效与存储：

- 失效判定：业务码 `090001` / `100007` / `040003`，或 HTTP 401。
- 没有 refresh 端点：`auth.refresh` 不发请求也不续期；账号记录的 `expires` 写成当前时间加 30 天（`SESSION_TTL_MS`），只当占位有效期，失效后要重新登录。
- 凭据解析顺序（`credsOf`）：`access` 的 `token:` 前缀 → `metadata.token` → `cookie:` 前缀里提取 `tme-header-token` 或 `musicBuddyHeaderToken` → 裸 token；uid 没给时用 token 的 SHA-256 前 12 位。

## 模型目录

登录后 `provider.models` 调 `GET /api/agui/models`，把服务端条目映射成 magpie 模型：

| magpie 字段 | 来源 |
|---|---|
| `id` | `m.id` |
| `name` | `m.label`，没有就用 `m.id` |
| `context` | `m.metrics.contextWindow` → `m.metrics.context` → `128000` |
| `maxTokens` | `m.metrics.maxOutput` → `32768` |
| 其它展示字段 | `category`、`availability`、`costMultiplier`、`description`（`description_detail` 兜底） |

- 模型 id 和分类都由服务端下发，仓库里没有写死清单；请求没带 `model` 时用 `musicbuddy-auto`。
- 回退规则：没登录（token 为空）直接返回静态兜底，只有 1 个 `musicbuddy-auto`（显示名 `MusicBuddy 自动选择`，`context: 128000`，`maxTokens: 32768`）；登录后拉取报错、返回空目录或解析失败也回退到这个静态条目；只有明确登录失效时把 `signIn: "expired"` 抛给宿主。

## 积分与签到

### 额度卡

`usage()` 调 `GET /api/points/current`：

- 余额字段按 `data.availablePoints` → `data.balance` → `availablePoints` → `data.points` 回退；总量取 `data.total` 或 `data.totalPoints`。
- 返回一张「积分余额」窗口：有总量时显示 `剩余 X / Y 积分` 并算已用百分比；没有总量时显示 `剩余 X 积分`，`used` 记 0，标 `aside: true`。
- 套餐名取 `data.currentPlanName` → `data.plan` → `MusicBuddy`，`user` 用 `creds.uid`。
- 登录失效返回 `signIn: "expired"`；其它失败返回 `signIn: "kept"` 和错误文案。

### 每日登录积分

MusicBuddy 没有手动签到接口，每日登录积分由服务端在登录成功时自动发放。插件拿的是长期 token，每天调 `checkin` 不会触发重新登录，所以不去读静态奖励规则，而是查流水核对今天有没有真的入账：

1. 拉 `GET /api/points/consumptions?pageNo=1&pageSize=100`。
2. 按北京时间（`Asia/Shanghai`）算今天日期，找满足以下全部条件的流水：`entryType === "GRANT"`、`pointDelta > 0`、`title` 含「每日登录」、`occurredTime`（没有就看 `businessDate`）以今天开头。
3. 分结果：

| 情况 | `outcome` | 说明 |
|---|---|---|
| 今天有入账 | `done` | `credit` 是入账积分，文案写「今日每日登录奖励 N 积分已到账」 |
| 今天没入账 | `captcha` | 提示今日每日登录 1000 积分尚未到账，要去官网登录一次才会自动发放，插件不能代领 |
| 未登录或登录失效 | `inactive` | 未登录时不发请求；登录失效时提示重新登录 |
| 拉流水失败 | `failed` | 带错误原因 |

代码注释记 2026-12-08 实测：流水只有首次登录 +10000 一条 `GRANT`，没有每日登录 +1000 的入账，所以旧实现读静态规则报「已发放」属于虚报。

## 选项与并发

| 选项 / 字段 | 位置 | 默认 | 说明 |
|---|---|---|---|
| `timeoutMs` | `auth.options` | `180000` | 对话请求超时（毫秒）；签到拉流水也读它，取不到有效值时回退 15000 |
| `loginTimeoutMs` | `auth.options` | `300000` | 浏览器登录等待上限（毫秒）；不大于 1000 的值回退到 300000 |
| `maxConcurrency` | `package.json` 的 `magpie` 与 `auth` | `2` | 并发上限 |
| `refreshLead` | `auth` | `300000`（5 分钟） | 声明值；`refresh()` 实际不续期 |

## 安装与测试

```powershell
# 1. 从本地目录装插件（路径指向 clone 下来的仓库）
magpie plugin add <本目录绝对路径>

# 2. 登录：选「浏览器登录（自动抓 token）」或「粘贴访问令牌」
magpie plugin login musicbuddy

# 3. 打开 provider（add / login 后必做，否则 404）
magpie provider on musicbuddy

# 4. 验证
magpie provider test musicbuddy
magpie provider list
```

装配注意：`plugin off/on`、重启、`quota refresh` 之后要重新跑一次 `magpie provider on musicbuddy`；不要随意停或重启 magpie。

测试：

```bash
node --test test.mjs
```

- 17 项离线用例，不联网、不需要账号；2026-12-17 在 Node v24.22.1 实测 17 pass / 0 fail。
- 覆盖：端点常量前缀与 `P_*` 导入完整性、凭据三级解析、账号记录字段与 `expires`、鉴权头、`090001` 失效码、OpenAI → AG-UI 转换、SSE 解析、流式与非流式翻译、模型目录解析、工厂钩子齐全、签到分支（`done` / `captcha` / `inactive`）、查找本机 Chromium、`config` 注册 provider 与模型。
- 其中一项检查本机能不能找到 Chromium 内核浏览器（`findBrowser`），机器上没有任何 Chromium 系浏览器时这一项会失败。
- 运行时要求：`package.json` 的 `engines.node` 是 `^22.19.0 || >=24.0.0`。

## 目录结构

```text
index.mjs              插件入口：config、chat.headers、provider.models、auth.{methods,loader,usage,checkin,refresh}
src/constants.mjs      端点、请求头、客户端版本、登录常量、静态兜底模型、内嵌 base64 图标
src/credential.mjs     凭据解析、账号记录、自持备份、公共请求头、业务响应解析、短信/QQ/微信登录助手
src/agui.mjs           模型目录、会话创建、OpenAI → AG-UI 转换、AG-UI SSE 解析、流式/非流式翻译
src/browser-login.mjs  隔离 Chromium 浏览器登录：查找浏览器、CDP 读 localStorage、页面横幅
test.mjs               17 项离线测试（node --test test.mjs）
package.json           magpie 清单：版本 0.1.0、内嵌图标 base64、maxConcurrency 2
assets/icon.png        插件图标（512×512 PNG，与 package.json 内嵌的 base64 图标同源）
```

## 已知限制

- 只实现了 `chat/completions` 的文本对话。`tools` 固定传空数组，`TOOL_CALL`、`CUSTOM`、`ACTIVITY`、`STATE_*` 事件都被忽略，工具调用和音乐生成没有接入。
- token 用量固定报 0（流式和非流式都一样），额度卡看不到 token 消耗。
- `state.model_selection` 固定空对象，category key 仍未确定；模型 id 与分类以服务端 `/api/agui/models` 为准，未登录或拉取失败只剩静态兜底 `musicbuddy-auto`。
- `points/current` 响应的确切字段名没有登录态抓包确认，余额靠多字段回退；没有总量字段时只显示剩余积分，进度记 0。
- CUSTOM 事件里是否带积分消耗字段、`/api/agui/chat` 是否要求特定 `client_protocol_version` 或 `forwardedProps.clientRuntime` 形状，代码里仍是待确认项。
- 每日登录积分不能代领：当天流水里没有「每日登录」入账时 `checkin` 返回 `captcha`，需要用户自己去官网登录一次。
- 手机号 + 验证码登录要过腾讯滑块，纯文本方式走不通，只能用浏览器登录。
- 没有 refresh 端点，token 失效只能重登；账号记录里的 `expires` 固定写成当前时间 + 30 天。
- `threadId` 缓存在进程内 `Map`，键是 token 前 12 位加 sessionID，进程重启后重建；会话创建失败的那一轮 `threadId` 传空字符串。
- 浏览器登录要求本机有 Chromium 内核浏览器，找不到会直接报错（提示 Chrome / Edge / QQ / 360 都没找到）；浏览器吞掉调试端口时会报「受控浏览器没有打开调试端口」。
- 协议来自前端 bundle 逆向，上游改版可能导致接口失效。
- `package.json` 的 `files` 列了 `LICENSE`，但仓库里目前没有这个文件。

## 许可与来源

- 许可：MIT（`package.json` 的 `license` 字段是 `MIT`）。仓库里目前没有 `LICENSE` 文件，所以不放许可证徽章，也不链接不存在的文件。
- 来源：从上游 `nircikt/magpie-musicbuddy` 转为独立分支维护；上游不再合并，本仓自行演进。
- 逆向依据：协议、端点、鉴权头、登录方式和积分机制来自对 MusicBuddy 前端 bundle 的逆向分析；代码注释里引用的 `evidence/*.md` 调研文档不在本仓库内。与腾讯音乐 / MusicBuddy 没有隶属或合作关系。
