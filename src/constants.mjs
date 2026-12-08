// MusicBuddy 逆向得到的硬常量（见 evidence/agui-protocol.md）
export const PROVIDER = "musicbuddy"
export const PROVIDER_NAME = "MusicBuddy"

export const ORIGIN = "https://www.musicbuddy.cn"
export const API_BASE = `${ORIGIN}/openapi/musicbuddy`          // service client 前缀
export const AGUI_BASE = `${API_BASE}/api/agui`                  // AG-UI 端点
export const PASSPORT_BASE = `${ORIGIN}/passport/v1`             // 登录端点
export const LOGIN_URL = ORIGIN

// 登录页 / 面板
export const INVITE_URL = `${ORIGIN}/pages/invite-activity`

// 请求头（request-client Bs() + auth-token-storage + client-build-version）
export const CLIENT_VERSION = "20261204T111152301Z"
export const HEADER_TOKEN = "tme-header-token"
export const HEADER_CLIENT_VERSION = "X-MusicBuddy-Client-Version"

// AG-UI 端点路径
export const P_MODELS = "/api/agui/models"
export const P_SESSION_CREATE = "/api/agui/sessions/create"
export const P_CHAT = "/api/agui/chat"
export const P_RUN_STREAM = "/api/agui/run-stream"
export const P_TOOL_CALL = "/api/agui/tool-call"
export const P_SESSIONS = "/api/agui/sessions"

// 积分/账号端点
export const P_POINTS_CURRENT = "/api/points/current"
export const P_POINTS_RULES = "/api/points/rules"
export const P_POINTS_REWARD_RULES = "/api/points/reward-rules"
export const P_POINTS_EXPIRATIONS = "/api/points/upcoming-expirations"
export const P_REFERRAL_BIND = "/api/referral/bind"
export const CAMPAIGN_KEY = "musicbuddy-msl"
export const P_POINTS_CONSUMPTIONS = "/api/points/consumptions"
export const P_USER_INFO = "/user/info"
export const P_REFERRAL_OVERVIEW = "/api/referral/overview"

// 登录端点
export const P_SMS_SEND = "/openapi/musicbuddy/sms/verifycode/sendByPhoneVerify"
export const P_MOBILE_LOGIN = "/openapi/musicbuddy/mobile/login"
export const P_CHECK_PHONE = "/openapi/musicbuddy/check/phone"
export const P_QQ_LOGIN = "/passport/v1/qqunion/login"
export const P_WX_QR_REQID = "/passport/v1/common/getReqId"
export const P_WX_QR_CREATE = "/passport/v1/wx/createMpQRCode"
export const P_WX_QR_LOGIN = "/passport/v1/qrCode/login"
export const P_WX_QUICK = "/passport/v1/wx/quickAppLogin"

// OAuth 应用凭据（前端 bundle 字面量，auth-re 实测抓包确认）
export const QQ_CLIENT_ID = "1905540601"                    // graph.qq.com OAuth client_id
export const QQ_APP_KEY = "13ad78adakdrf4r90fdg"            // qq-login bundle 字面量
export const QQ_REDIRECT = `${ORIGIN}/pages/qq-login`
export const WX_APPID = "wxd7f2f9dc4179edda"                // 微信开放平台扫码 appid
export const WX_REDIRECT = `${ORIGIN}/pages/musicbuddy-wx-fast-login`
export const CAPTCHA_AID = "25204103"                       // 腾讯滑块 appid（musicbuddy.cn）
export const PASSPORT_ORIGIN = "https://y.tencentmusic.com" // 腾讯音乐人授权页
export const AUTHING_ORIGIN = "https://authing.tencentmusic.com"

export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000
export const DEFAULT_MAX_TOKENS = 32768
// 实测（context_usage_updated 事件）：平台上下文窗口 1,048,576 tokens
export const CONTEXT_WINDOW = 1_048_576
// 平台目录里 isDefault=true 的文本模型；也是未登录时的兜底默认
export const DEFAULT_MODEL = "ds-v4.1-flash-official"

// 登录失效业务码：单一来源，别在三个文件里各硬编码一份
export const EXPIRED_CODES = ["090001", "100007", "040003"]
export const isExpiredCode = (code) => EXPIRED_CODES.includes(String(code ?? ""))

// AG-UI SSE body 空闲看门狗：只认真实 data 事件续期，心跳/注释不续期
export const SSE_BODY_IDLE_MS = 45_000

// threadId 会话缓存：TTL + LRU 上限，防无限增长
export const THREAD_CACHE_TTL_MS = 30 * 60_000
export const THREAD_CACHE_MAX = 500

export const SDK = "@ai-sdk/openai-compatible"

// 静态兜底模型（未登录/在线拉取失败时展示，绝不把「读不到」写成「没有」）
//
// ⚠ 形状是硬要求：magpie 的 config 路径读 `limit.context` / `limit.output`，
//   **不读** `context` / `maxTokens`（契约 `info()`：`limit: {...was.limit, ...m.limit}`）。
//   早期版本写成 `{context, maxTokens}`，结果 1,048,576 的窗口一个都没传出去，
//   agent 侧按「未知」处理，压缩点完全靠猜。
// ⚠ 这份表只放**确认能聊天**的模型（category = text / lyrics）。
//   平台目录里还有 category = "music" 的生成模型（tme-standard / mureka_9.5 / mureka_8），
//   它们走的是作歌端点，放进 chat 列表只会让用户选中后报错 —— loadModels 会过滤掉。
// ⚠ name 只写纯 label；family（厂商）与 tag（类目短标签）由 modelEntry 补。
export const STATIC_MODEL_SPECS = [
  { id: DEFAULT_MODEL, name: "DeepSeek V4.1 Flash", category: "text", costMultiplier: 0.1 },
  { id: "glm-5.3", name: "GLM-5.3", category: "text", costMultiplier: 0.6 },
  { id: "versea", name: "词海", category: "lyrics", costMultiplier: 0.1 },
]

// 能聊天的类目；其余（music）是作歌端点，不进 chat 列表
export const CHAT_CATEGORIES = ["text", "lyrics"]

// ── 展示分组：厂商（family）与类目短标签（tag）──────────────────────────────
//
// 厂商在契约里叫 `family`，magpie GUI 按它分组（与站点自己的模型选择器一致）。
// 上游目录**不下发**厂商，只能按 id 推。实测 2026-12-08 的 7 个 chat 模型：
//   ds-v4.1-flash-official                          → DeepSeek
//   glm-5.3 / tokenhub-glm-5.3-flash-conversation   → 智谱
//   tokenhub-kimi-k3.1-pro / kimi-k2.8-preview      → 月之暗面
//   versea（词海）/ wenqu（文曲）                    → 腾讯音乐
// ⚠ 先查精确表，再按前缀推；都不中就**不给 family**（不编），宿主按「未分组」显示。
const FAMILY_BY_ID = {
  "ds-v4.1-flash-official": "DeepSeek",
  "glm-5.3": "智谱",
  "tokenhub-glm-5.3-flash-conversation": "智谱",
  "tokenhub-kimi-k3.1-pro": "月之暗面",
  "kimi-k2.8-preview": "月之暗面",
  versea: "腾讯音乐",
  wenqu: "腾讯音乐",
}

// 前缀规则只覆盖**确定归属**的命名：模型名带上厂商名才归类。
// `tokenhub-` 是平台转售前缀，厂商在它后面，先剥掉再判。
const FAMILY_BY_PREFIX = [
  ["deepseek", "DeepSeek"],
  ["ds-", "DeepSeek"],
  ["glm", "智谱"],
  ["kimi", "月之暗面"],
  ["moonshot", "月之暗面"],
  ["versea", "腾讯音乐"],
  ["wenqu", "腾讯音乐"],
]

/** 由模型 id 推厂商；推不出返回 ""（不写 family 字段）。 */
export function familyOf(id) {
  const s = String(id ?? "").trim().toLowerCase()
  if (!s) return ""
  if (FAMILY_BY_ID[s]) return FAMILY_BY_ID[s]
  const bare = s.startsWith("tokenhub-") ? s.slice("tokenhub-".length) : s
  for (const [prefix, family] of FAMILY_BY_PREFIX) if (bare.startsWith(prefix)) return family
  return ""
}

// 类目短标签：给 GUI 显示用，替代往 name 后面拼「· text/lyrics」。
export const CATEGORY_TAGS = { text: "文本", lyrics: "歌词" }

/** "text/lyrics" → "文本/歌词"；未知类目原样保留。 */
export function categoryTag(category) {
  const parts = String(category ?? "").split("/").map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return ""
  const tags = parts.map((p) => CATEGORY_TAGS[p] ?? p)
  return [...new Set(tags)].join("/")
}

/** 单条模型条目：config 路径与 provider.models 路径读的是不同的字段，两套一起写。 */
export function modelEntry({ id, name, category = "", tag, family, context, output, description = "", availability, costMultiplier }) {
  const ctx = Number(context) > 0 ? Number(context) : CONTEXT_WINDOW
  const out = Number(output) > 0 ? Number(output) : DEFAULT_MAX_TOKENS
  // name 只放纯 label（调用方负责），类目走 tag，厂商走 family —— 三者互不叠加
  const tagText = typeof tag === "string" && tag ? tag : categoryTag(category)
  const familyName = typeof family === "string" && family ? family : familyOf(id)
  return {
    // ── 两条路径共用 ───────────────────────────────────────────────
    id,
    name,
    // 宿主只过滤 status === "deprecated"；上游没给就按 active
    status: availability === "deprecated" ? "deprecated" : "active",
    // 拿不到美元价就不编，全 0；倍率另有 rate
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // ⚠ 唯一被读的窗口字段名
    limit: { context: ctx, output: out },

    // ── ① config 钩子路径读的顶层平字段 ────────────────────────────
    reasoning: false,
    // 上游不收客户端工具（实测：传了也不注入模型提示），声明 false 免得宿主
    // 把工具塞进请求、再等一个永远不来的 tool_calls
    tool_call: false,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },

    // ── ② provider.models 路径原样当 Model 用 ──────────────────────
    api: { id, url: `${API_BASE}/api`, npm: SDK },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: false,
      // 五个模态键必须显式布尔：省掉 image ≠ 不支持，宿主会拿 models.dev 同名模型投票
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    variants: {},

    // ── 展示用（宿主忽略未知字段，不报错）──────────────────────────
    // ⚠ 类目进 tag、厂商进 family，**都不拼进 name**：
    //   旧版把 name 写成 "DeepSeek V4.1 Flash · text/lyrics"，GUI 里又长又难认。
    ...(category ? { category } : {}),
    ...(tagText ? { tag: tagText } : {}),
    // 契约 Model.family：GUI 按它分组；推不出厂商就不写这个字段
    ...(familyName ? { family: familyName } : {}),
    ...(description ? { description } : {}),
    ...(Number(costMultiplier) > 0 ? { rate: Number(costMultiplier) } : {}),
  }
}

/** config 钩子的静态表 */
export function staticModels() {
  const out = {}
  for (const s of STATIC_MODEL_SPECS) out[s.id] = modelEntry(s)
  return out
}

export const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%236c5ce7'/%3E%3Ctext x='32' y='43' font-size='30' text-anchor='middle' fill='white' font-family='sans-serif'%3EM%3C/text%3E%3C/svg%3E"
