// magpie provider plugin —— MusicBuddy（腾讯音乐 AI 音乐创作平台）反代插件
//
// 逆向依据：musicbuddy-re/evidence/{api-map.md,agui-protocol.md,login-flow.md}
// 工厂钩子：config / provider.models / "chat.headers" / auth.{provider,icon,options,methods,refresh,loader,usage}
// loader.fetch 把 OpenAI 请求翻译成 AG-UI，再把 AG-UI SSE 翻译回 OpenAI chunk。
//
// 契约铁律：callback 成功对象顶层字段；fetch 里不读最终流；错误统一 errorResponse + signIn 头。

import { createHash } from "node:crypto"
import {
  PROVIDER, PROVIDER_NAME, ORIGIN, API_BASE, CLIENT_VERSION, ICON,
  STATIC_MODELS, SESSION_TTL_MS, DEFAULT_MAX_TOKENS, DEFAULT_MODEL,
  P_POINTS_CURRENT, P_POINTS_RULES, P_POINTS_CONSUMPTIONS,
  P_REFERRAL_OVERVIEW, P_CHAT, LOGIN_URL,
} from "./src/constants.mjs"
import {
  credsOf, recordOf, successOf, writeBackup, readBackup, mbHeaders,
  verifyToken, parseMb,
} from "./src/credential.mjs"
import {
  loadModels, createSession, openaiToAgui, translateAguiStream, translateAguiJson, uuid,
} from "./src/agui.mjs"
import { browserTokenLogin } from "./src/browser-login.mjs"

const snapshotModels = () => ({ ...STATIC_MODELS })
const CODES = {
  invalidRequest: "invalid_request_error",
  signInRequired: "sign_in_required",
  upstreamError: "upstream_error",
  upstreamUnavailable: "upstream_unavailable",
}

function errorResponse(message, status = 500, code = CODES.upstreamError, { signIn = "kept" } = {}) {
  return new Response(JSON.stringify({ error: { message: String(message ?? ""), type: "error", code } }), {
    status,
    headers: { "content-type": "application/json", "x-magpie-sign-in": signIn },
  })
}

// magpie 会话 ID → AG-UI threadId 缓存（避免每轮重建会话）
const threadCache = new Map()

export const MusicBuddyPlugin = async ({ client, magpie } = {}) => {
  const log = (message, level = "info") => {
    try { client?.app?.log?.({ service: PROVIDER, level, message }) } catch {}
  }
  const option = (key, fallback) => {
    try {
      const v = magpie?.option?.(PROVIDER, key)
      return v === undefined || v === null ? fallback : v
    } catch { return fallback }
  }
  // 宿主 option() 对未配置数字选项会返回 ""；AbortSignal.timeout("") 会立即超时 → 504。
  const numOption = (key, fallback) => {
    const n = Number(option(key, fallback))
    return Number.isFinite(n) && n > 0 ? n : fallback
  }

  const persist = async (record) => {
    try { await client?.auth?.set?.({ path: { id: PROVIDER }, body: record }) } catch (e) {
      log(`保存登录态失败：${e?.message ?? e}`, "warn")
    }
  }

  // ── 会话 threadId 复用 ────────────────────────────────────────────────────
  async function threadFor(token, sessionID, fetchImpl) {
    const key = `${token.slice(0, 12)}:${sessionID || "default"}`
    if (threadCache.has(key)) return threadCache.get(key)
    const state = { agent_id: "musicbuddy", client_protocol_version: CLIENT_VERSION }
    const id = await createSession(token, state, fetchImpl)
    threadCache.set(key, id)
    return id
  }

  // ── chat 主处理 ───────────────────────────────────────────────────────────
  async function handleChat(getAuth, { headers: rawHeaders, body, sessionID }) {
    let creds
    try { creds = credsOf(await getAuth()) } catch (e) {
      return errorResponse(`读取登录态失败：${e?.message ?? e}`, 401, CODES.signInRequired, { signIn: "expired" })
    }
    if (!creds.token) return errorResponse("未登录：先在 magpie 里登录 MusicBuddy", 401, CODES.signInRequired, { signIn: "expired" })

    let parsed
    try { parsed = typeof body === "string" ? JSON.parse(body) : body } catch {
      return errorResponse("请求体不是合法 JSON", 400, CODES.invalidRequest)
    }
    if (!parsed || typeof parsed !== "object") return errorResponse("请求体为空", 400, CODES.invalidRequest)

    const model = String(parsed.model ?? DEFAULT_MODEL)
    const wantStream = parsed.stream === true

    // 创建/复用 AG-UI 会话
    let threadId
    try {
      threadId = await threadFor(creds.token, sessionID, fetch)
    } catch (e) {
      if (e?.signIn === "expired") return errorResponse(e.message, 401, CODES.signInRequired, { signIn: "expired" })
      // 会话创建失败：让本轮不带 threadId 重试一次（上游可能自动建）
      threadId = ""
    }

    const aguiBody = openaiToAgui(parsed, threadId, model)
    let upstream
    try {
      upstream = await fetch(`${API_BASE}${P_CHAT}`, {
        method: "POST",
        headers: mbHeaders(creds.token),
        body: JSON.stringify(aguiBody),
        signal: AbortSignal.timeout(numOption("timeoutMs", 180_000)),
        redirect: "error",
      })
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        return errorResponse(`等待超时：${e?.message ?? e}`, 504, CODES.upstreamError)
      }
      return errorResponse(`网络错误：${e?.message ?? e}`, 503, CODES.upstreamUnavailable)
    }

    if (upstream.status === 401 || upstream.status === 403) {
      try { await upstream.body?.cancel?.() } catch {}
      return errorResponse("上游判定登录失效", 401, CODES.signInRequired, { signIn: "expired" })
    }
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "")
      return errorResponse(`上游 HTTP ${upstream.status}：${detail.slice(0, 300)}`, upstream.status, CODES.upstreamError)
    }

    // 业务码 090001（HTTP200 但未登录）
    const ct = upstream.headers?.get?.("content-type") ?? ""
    if (!ct.includes("event-stream")) {
      const text = await upstream.text().catch(() => "")
      try {
        const doc = JSON.parse(text)
        if (["090001", "100007", "040003"].includes(String(doc?.code))) {
          return errorResponse(`登录已失效（code ${doc.code}）`, 401, CODES.signInRequired, { signIn: "expired" })
        }
        if (doc?.success === false || doc?.ok === false) {
          return errorResponse(doc?.message || doc?.msg || "上游业务错误", 502, CODES.upstreamError)
        }
      } catch { /* 非 JSON 忽略 */ }
      // 上游直接返回了 OpenAI JSON（可能新版支持）——原样透传
      return new Response(text, { status: 200, headers: { "content-type": "application/json" } })
    }

    return wantStream
      ? translateAguiStream(upstream, { model, wantUsage: true })
      : translateAguiJson(upstream, { model })
  }

  return {
    config(cfg) {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: `${API_BASE}/api`,
        ...was,
        models: { ...snapshotModels(), ...(was.models ?? {}) },
      }
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers["x-musicbuddy-session-id"] = String(input.sessionID).slice(0, 128)
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const creds = credsOf(auth)
        if (!creds.token) return snapshotModels()
        try {
          const models = await loadModels(creds.token)
          return Object.keys(models).length ? models : snapshotModels()
        } catch (e) {
          if (e?.signIn === "expired") throw Object.assign(new Error(e.message), { signIn: "expired" })
          log(`模型目录拉取失败：${e?.message ?? e}`, "warn")
          return snapshotModels()
        }
      },
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 2,
      refreshLead: 5 * 60_000,

      options: [
        { key: "timeoutMs", label: "请求超时（毫秒）", description: "AG-UI 生成较慢，默认 180000。", default: 180_000 },
        { key: "loginTimeoutMs", label: "浏览器登录等待（毫秒）", description: "等待你完成登录的最长时间，默认 300000（5 分钟）。", default: 300_000 },
      ],

      methods: [
        {
          type: "oauth",
          label: "浏览器登录（自动抓 token）",
          async authorize() {
            return {
              url: LOGIN_URL,
              instructions: "会打开一个隔离的临时浏览器窗口（不碰日常浏览器数据）；在其中用微信/QQ/手机号登录 MusicBuddy。登录成功后自动从 localStorage 读取 musicBuddyHeaderToken 并导入，窗口随即关闭。",
              method: "auto",
              opened: true,
              async callback(_code, { signal } = {}) {
                try {
                  // 真正启动隔离 Chromium + CDP 轮询 localStorage（dumate 同款成熟模式）
                  const { result } = await browserTokenLogin({
                    url: LOGIN_URL,
                    signal,
                    timeoutMs: numOption("loginTimeoutMs", 5 * 60_000),
                    onCapture: async ({ token, href }) => {
                      const v = await verifyToken(token)
                      if (!v.ok) return { done: false, error: `令牌不可用：${v.reason}` }
                      const creds = { ...v.creds, source: "browser" }
                      const record = successOf(creds)
                      // 先落自持备份，再返回成功对象让宿主写 plugin-auth.json（双保险）
                      await writeBackup(creds)
                      await persist(record)
                      return { done: true, result: record }
                    },
                  })
                  return result
                } catch (e) {
                  return { type: "failed", error: `浏览器登录失败：${e?.message ?? e}` }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴访问令牌（tme-header-token）",
          prompts: [{ type: "text", key: "token", message: "访问令牌", placeholder: "登录后 F12 → Application → Local Storage → musicBuddyHeaderToken 的值" }],
          async authorize(inputs) {
            return {
              url: "",
              instructions: "登录 musicbuddy.cn 后，从开发者工具 localStorage 的 musicBuddyHeaderToken 复制值粘贴。",
              method: "code",
              placeholder: "粘贴 token",
              async callback(code) {
                const token = String(code ?? inputs?.token ?? "").replace(/^Bearer\s+/i, "").trim()
                if (!token) return { type: "failed", error: "没有拿到令牌" }
                const v = await verifyToken(token)
                if (!v.ok) return { type: "failed", error: `令牌不可用：${v.reason}` }
                const creds = v.creds
                const record = successOf(creds)
                await persist(record)
                await writeBackup(creds)
                return record
              },
            }
          },
        },
        // 注：手机号+验证码在纯文本 prompt 里走不通——sendByPhoneVerify 强制要求
        // 腾讯滑块的 ticket/randstr（实测 code 010001「消息校验凭据不能为空」），
        // 而滑块只能在真实浏览器完成。手机号登录请走上面的「浏览器登录」，
        // 在隔离浏览器窗口里完成微信/QQ/手机号+滑块登录，由 CDP 抓取 token。
      ],

      async refresh(auth) {
        const creds = credsOf(auth)
        if (!creds.token) throw Object.assign(new Error("未登录"), { signIn: "expired" })
        // MusicBuddy 无独立 refresh 端点；token 未过期就继续用，不误判掉线（陷阱 #84/#85）
        return undefined
      },

      // 签到：MusicBuddy 没有独立签到端点——每日 1000 积分在「真实登录接口调用那一刻」
      // 由服务端自动发（见 evidence/features.md §6.2 + auth-points.md §3.6 登录态实测）。
      // 插件持有的是长期 token，每天调 checkin 时并没有重新登录，所以不能谎报 claimed/done。
      // 正确做法：查 consumptions 流水，按北京时间判断今天是否真有「每日登录」入账：
      //   有 → done（真的到账了）；没有 → captcha（需用户去官网登录一次，插件无法代领）。
      // 实测依据（2026-12-08）：流水仅 1 条 GRANT（首次登录 +10000），无任何 DAILY_LOGIN
      // +1000 记录，余额 9910=10000-模型扣费，证明旧实现读静态规则报「已发放」是虚报。
      async checkin(getAuth) {
        let creds
        try { creds = credsOf(await getAuth()) } catch {
          return { outcome: "failed", message: "读取登录态失败" }
        }
        if (!creds.token) return { outcome: "inactive", message: "未登录 MusicBuddy" }
        try {
          // 北京时间今天（magpie checkin 按北京时间，一天一次）
          const today = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
          }).format(new Date()) // YYYY-MM-DD
          const res = await fetch(`${API_BASE}${P_POINTS_CONSUMPTIONS}?pageNo=1&pageSize=100`, {
            headers: mbHeaders(creds.token), signal: AbortSignal.timeout(numOption("timeoutMs", 15000)),
          })
          const { doc, ok, expired } = await parseMb(res)
          if (expired) return { outcome: "inactive", message: "登录已失效，请重新登录" }
          if (!ok) return { outcome: "failed", message: "读取积分流水失败" }
          const items = doc?.data?.items ?? []
          // 今天的「每日登录」入账：GRANT + 正积分 + title 含"每日登录" + 北京时间今天
          const daily = items.find((x) => {
            if (x?.entryType !== "GRANT" || !(Number(x?.pointDelta) > 0)) return false
            const t = String(x?.title ?? "")
            if (!/每日登录/.test(t)) return false
            const when = String(x?.occurredTime ?? x?.businessDate ?? "")
            return when.startsWith(today)
          })
          if (daily) {
            return {
              outcome: "done",
              credit: Number(daily.pointDelta) || 0,
              message: `今日每日登录奖励 ${daily.pointDelta} 积分已到账（MusicBuddy 登录即发，无手动签到）。`,
            }
          }
          // 今天没有入账记录：不能谎报。返回 captcha 让 magpie 提示用户去官网登录领取。
          return {
            outcome: "captcha",
            message: "今日每日登录 1000 积分尚未到账：MusicBuddy 无手动签到接口，需打开官网登录一次才会自动发放，插件无法代领。",
          }
        } catch (e) {
          return { outcome: "failed", message: `检查签到失败：${e?.message ?? e}` }
        }
      },

      async loader(getAuth) {
        return {
          baseURL: `${API_BASE}/api`,
          apiKey: PROVIDER,
          headers: {},
          async fetch(input, init) {
            const req = input instanceof Request ? input : null
            let body = init?.body
            if (body == null && req) body = await req.clone().text()
            const headers = new Headers(init?.headers ?? req?.headers ?? {})
            const sessionID = headers.get("x-musicbuddy-session-id") || ""
            return handleChat(getAuth, { headers, body, sessionID })
          },
        }
      },

      async usage(getAuth) {
        let creds
        try { creds = credsOf(await getAuth()) } catch {
          return { error: "读取登录态失败", windows: [], signIn: "kept" }
        }
        if (!creds.token) return { error: "未登录", windows: [], signIn: "expired" }
        try {
          const res = await fetch(`${API_BASE}${P_POINTS_CURRENT}`, {
            headers: mbHeaders(creds.token), signal: AbortSignal.timeout(10_000),
          })
          const { doc, ok, expired, code } = await parseMb(res)
          if (expired) return { error: `登录失效（code ${code}）`, windows: [], signIn: "expired" }
          if (!ok) return { error: `额度读取失败（code ${code}）`, windows: [], signIn: "kept" }
          // 响应形状待登录态抓包确认：常见 availablePoints / balance / total
          const points = doc?.data?.availablePoints ?? doc?.data?.balance ?? doc?.availablePoints ?? doc?.data?.points ?? 0
          const total = Number(doc?.data?.total ?? doc?.data?.totalPoints ?? 0)
          const avail = Number(points ?? 0)
          return {
            plan: String(doc?.data?.currentPlanName ?? doc?.data?.plan ?? "MusicBuddy"),
            user: creds.uid,
            balance: `${avail} 积分`,
            windows: [{
              name: "积分余额",
              used: total > 0 ? Math.round(((total - avail) / total) * 10000) / 100 : 0,
              display: total > 0 ? `剩余 ${avail} / ${total} 积分` : `剩余 ${avail} 积分`,
              unit: "积分",
              amount: avail,
              limit: total || undefined,
              aside: total <= 0,
            }],
            signIn: "kept",
          }
        } catch (e) {
          return { error: `额度读取失败：${e?.message ?? e}`, windows: [], signIn: "kept" }
        }
      },
    },
  }
}

export const _internal = {
  PROVIDER, credsOf, recordOf, successOf, errorResponse, snapshotModels,
  openaiToAgui, threadCache, verifyToken,
}
