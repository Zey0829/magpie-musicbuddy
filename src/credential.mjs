// 凭据解析 / 持久化 / 登录换 token
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  PROVIDER, ORIGIN, API_BASE, PASSPORT_BASE, LOGIN_URL, CLIENT_VERSION,
  HEADER_TOKEN, P_SMS_SEND, P_MOBILE_LOGIN, P_CHECK_PHONE,
  P_QQ_LOGIN, P_USER_INFO, P_WX_QUICK, SESSION_TTL_MS,
} from "./constants.mjs"

const BACKUP_DIR = join(homedir(), ".cache", "magpie")
const backupPath = (uid) => join(BACKUP_DIR, `${PROVIDER}-auth-${String(uid).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64)}.json`)

/** 三级回退解析凭据：access 前缀 → metadata.token → 裸 token。 */
export function credsOf(auth) {
  if (!auth) return {}
  const meta = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const raw = String(auth.access ?? auth.key ?? auth.token ?? "").trim()
  const fromPrefix = raw.startsWith("token:") ? raw.slice("token:".length).trim() : ""
  const cookiePrefix = raw.startsWith("cookie:") ? raw.slice("cookie:".length).trim() : ""
  let token = fromPrefix || String(meta.token ?? "").trim()
  // 从 cookie 头里提取 tme-header-token / musicBuddyHeaderToken
  if (!token && cookiePrefix) {
    const m = cookiePrefix.match(/(?:tme-header-token|musicBuddyHeaderToken)=([^;]+)/i)
    if (m) token = m[1].trim()
  }
  if (!token && raw && !raw.includes("{") && !raw.startsWith("cookie:")) token = raw
  const uid = String(meta.uid ?? auth.uid ?? "") || (token ? createHash("sha256").update(token).digest("hex").slice(0, 12) : "")
  return {
    token,
    uid,
    accountId: String(meta.accountId ?? auth.mbAccountId ?? ""),
    displayName: String(meta.displayName ?? auth.accountId ?? auth.name ?? ""),
    phone: String(meta.phone ?? ""),
    source: String(meta.source ?? ""),
  }
}

/** magpie 账号记录（顶层字段 + 精简 metadata） */
export const recordOf = ({ token, uid, accountId = "", displayName = "", phone = "", source = "" }) => ({
  type: "oauth",
  access: `token:${token}`,
  refresh: "",
  expires: Date.now() + SESSION_TTL_MS,   // 毫秒，绝不能写 1（陷阱 #76⑦）
  uid,
  accountId: displayName || uid,
  metadata: { kind: "token", token, uid, accountId: String(accountId ?? ""), displayName, phone, source },
})

export function successOf(creds, extra = {}) {
  // type 必须最后写：recordOf 带 type:"oauth"，放前面会覆盖 success（BUG #3 类问题）
  return { ...recordOf(creds), ...extra, type: "success" }
}

/** 自持备份（BUG #36）：写 ~/.cache/magpie/musicbuddy-auth-<uid>.json，失败不阻塞。 */
export async function writeBackup(creds) {
  try {
    await mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 })
    await writeFile(backupPath(creds.uid), JSON.stringify(recordOf(creds), null, 2), { mode: 0o600 })
    return true
  } catch { return false }
}

export async function readBackup(uid) {
  try { return JSON.parse(await readFile(backupPath(uid), "utf8")) } catch { return null }
}

// ─── 公共请求头构造 ──────────────────────────────────────────────────────────
export function mbHeaders(token, accountId = "", extra = {}) {
  const h = {
    "Content-Type": "application/json;charset=utf-8",
    Accept: "application/json, text/plain, */*",
    Origin: ORIGIN,
    Referer: `${ORIGIN}/app`,
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    "X-MusicBuddy-Client-Version": CLIENT_VERSION,
  }
  if (token) {
    h[HEADER_TOKEN] = token
    h["tme-header-herf"] = `${ORIGIN}/app`
    h["tme-header-trace"] = randomUUID().replaceAll("-", "")
    h["tme-source-platform"] = "web"
    // AG-UI / 积分接口强制要求：缺了它一律 401「请求头 X-Account-Id 必须为正整数」
    if (accountId) h["X-Account-Id"] = String(accountId)
  }
  return { ...h, ...extra }
}

/** 统一业务响应解析：HTTP200 + code 090001 = 未登录。 */
export async function parseMb(res) {
  let doc
  try { doc = await res.json() } catch { doc = null }
  const code = String(doc?.code ?? "")
  const ok = doc?.ok === true || doc?.success === true || code === "0"
  // 登录失效业务码（login-re 实测 Wt 集合）：100007 / 040003 / 090001；HTTP401 同义
  const expired = ["090001", "100007", "040003"].includes(code) || res.status === 401
  return { doc, ok, expired, code }
}

/** 校验 token 是否可用：打 user/info 或 agui/models。 */
export async function verifyToken(token, accountId = "", fetchImpl = fetch) {
  if (!token) return { ok: false, reason: "空令牌" }
  try {
    const res = await fetchImpl(`${API_BASE}${P_USER_INFO}`, {
      headers: mbHeaders(token, accountId), signal: AbortSignal.timeout(15_000),
    })
    const { doc, ok, expired, code } = await parseMb(res)
    if (expired) return { ok: false, reason: `登录失效（code ${code}）` }
    if (!ok) return { ok: false, reason: `校验失败（code ${code}）` }
    const singer = doc?.data?.singerInfo ?? doc?.singerInfo ?? doc?.data
    const uid = String(singer?.id ?? doc?.data?.accountId ?? createHash("sha256").update(token).digest("hex").slice(0, 12))
    const displayName = String(singer?.name ?? doc?.data?.displayName ?? "")
    return { ok: true, creds: { token, uid, accountId: String(accountId ?? ""), displayName, source: "paste" } }
  } catch (e) {
    return { ok: false, reason: `网络失败：${e?.message ?? e}` }
  }
}

// ─── 手机验证码登录 ──────────────────────────────────────────────────────────
/** 发送短信验证码。type: 34=登录, 35=绑定（前端字面量） */
export async function sendSms(phone, { type = 34, ticket = "", randstr = "", countryCode = "+86", fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ORIGIN}${P_SMS_SEND}`, {
    method: "POST",
    headers: mbHeaders(null),
    body: JSON.stringify({ phone, type, ticket, randstr, countryCode }),
    signal: AbortSignal.timeout(20_000),
  })
  const { doc, ok, code } = await parseMb(res)
  return { ok, doc, code }
}

/** 手机号 + 验证码登录 → token */
export async function mobileLogin(phone, identifycode, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ORIGIN}${P_MOBILE_LOGIN}`, {
    method: "POST",
    headers: mbHeaders(null),
    body: JSON.stringify({ phone, identifycode }),
    signal: AbortSignal.timeout(20_000),
  })
  const { doc, ok, code, expired } = await parseMb(res)
  // token 可能在 data.token / data / token；前端把响应 data 当字符串 token
  const token = typeof doc?.data === "string" ? doc.data : String(doc?.data?.token ?? doc?.token ?? "")
  if (!ok || !token) return { ok: false, reason: `登录失败（code ${code}）`, doc }
  const creds = { token, uid: createHash("sha256").update(token).digest("hex").slice(0, 12), phone, displayName: phone, source: "sms" }
  return { ok: true, creds, doc, expired }
}

// ─── QQ / 微信授权码换 token ─────────────────────────────────────────────────
/** QQcode → token：POST /passport/v1/qqunion/login {code, redirectUri, namespace:"musicbuddy"} */
export async function qqExchange(code, redirectUri, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ORIGIN}${P_QQ_LOGIN}`, {
    method: "POST",
    headers: mbHeaders(null),
    body: JSON.stringify({ code, redirectUri, namespace: "musicbuddy" }),
    signal: AbortSignal.timeout(20_000),
  })
  let doc
  try { doc = await res.json() } catch { doc = null }
  const token = typeof doc?.data === "string" ? doc.data : String(doc?.data?.token ?? "")
  if (!token) return { ok: false, reason: `QQ 换票失败（HTTP ${res.status}）`, doc }
  const creds = { token, uid: createHash("sha256").update(token).digest("hex").slice(0, 12), displayName: "", source: "qq" }
  return { ok: true, creds, doc }
}

/** 微信快捷登录 code → token：GET /passport/v1/wx/quickAppLogin?code&loginType=1&tenant=musician&namespace=musicbuddy */
export async function wxExchange(code, { fetchImpl = fetch } = {}) {
  const url = new URL(`${ORIGIN}${P_WX_QUICK}`)
  url.searchParams.set("code", code)
  url.searchParams.set("loginType", "1")
  url.searchParams.set("tenant", "musician")
  url.searchParams.set("namespace", "musicbuddy")
  const res = await fetchImpl(url.toString(), { headers: mbHeaders(null), signal: AbortSignal.timeout(20_000) })
  let doc
  try { doc = await res.json() } catch { doc = null }
  const token = typeof doc?.data === "string" ? doc.data : String(doc?.data?.token ?? "")
  if (!token) return { ok: false, reason: `微信换票失败（HTTP ${res.status}）`, doc }
  const creds = { token, uid: createHash("sha256").update(token).digest("hex").slice(0, 12), displayName: "", source: "wechat" }
  return { ok: true, creds, doc }
}

export { LOGIN_URL }
