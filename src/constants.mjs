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

// 静态兜底模型（未登录/在线拉取失败时展示，绝不把「读不到」写成「没有」）
export const STATIC_MODELS = {
  [DEFAULT_MODEL]: { id: DEFAULT_MODEL, name: "DeepSeek V4.1 Flash", context: CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS },
  "glm-5.3": { id: "glm-5.3", name: "GLM-5.3", context: CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS },
  "tme-standard": { id: "tme-standard", name: "未音（音乐）", context: CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS },
}

export const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%236c5ce7'/%3E%3Ctext x='32' y='43' font-size='30' text-anchor='middle' fill='white' font-family='sans-serif'%3EM%3C/text%3E%3C/svg%3E"
