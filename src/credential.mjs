// 凭据解析 / 持久化 / 登录换 token
import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  PROVIDER, ORIGIN, API_BASE, PASSPORT_BASE, LOGIN_URL, CLIENT_VERSION,
  HEADER_TOKEN, P_SMS_SEND, P_MOBILE_LOGIN, P_CHECK_PHONE,
  P_QQ_LOGIN, P_USER_INFO, P_WX_QUICK, SESSION_TTL_MS, isExpiredCode,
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
  // X-Account-Id（正整数）：前端 localStorage['musicBuddyHeaderToken:account'].accountId。
  // 部分账号/时段上游强制此头，缺了 AG-UI/points 端点 401（issue #3）。留在 metadata 透传。
  const accountIdNum = String(meta.accountId ?? auth.accountId ?? "").replace(/\D/g, "")
  const accountId = accountIdNum || String(uid).replace(/\D/g, "")
  return {
    token,
    uid,
    accountId,
    displayName: String(meta.displayName ?? auth.name ?? ""),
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
  accountId: accountId || uid,
  metadata: { kind: "token", token, uid, accountId: accountId || uid, displayName, phone, source },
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
export function mbHeaders(token, extra = {}) {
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
  }
  return { ...h, ...extra }
}

/** 统一业务响应解析：HTTP200 + code 090001 = 未登录。 */
export async function parseMb(res) {
  let text = ""
  try { text = await res.text() } catch { text = "" }
  let doc = null
  try { doc = JSON.parse(text) } catch { doc = null }
  const code = String(doc?.code ?? "")
  const ok = doc?.ok === true || doc?.success === true || code === "0"
  // issue #3：401 有两种成因——真过期 vs 缺 X-Account-Id。一律判 expired 会让用户反复登录死循环。
  // body 里点名 X-Account-Id（中英文/正整数报错）→ 归类为缺账号 ID，不是过期。
  const accountHeaderComplaint = /x-account-id|账号\s*id|account.?id/i.test(text) && res.status === 401
  // 登录失效业务码：集中到 constants.mjs 单一来源（bug B9）；401 仅在非 header 投诉时同义
  const expired = isExpiredCode(code) || (res.status === 401 && !accountHeaderComplaint)
  return { doc, ok, expired, code, missingAccountId: accountHeaderComplaint }
}

/** 校验 token 是否可用：打 user/info 拿真实 accountId（此端点不强制 X-Account-Id，永远拿得到身份）。
 *  拿到的 accountId 填进 creds，后续所有 AG-UI/points 请求自动带 X-Account-Id（issue #3）。 */
export async function verifyToken(token, accountId = "", fetchImpl = fetch) {
  if (!token) return { ok: false, reason: "空令牌" }
  // 兼容旧调用 verifyToken(token, fetchImpl)
  if (typeof accountId === "function") { fetchImpl = accountId; accountId = "" }
  try {
    const res = await fetchImpl(`${API_BASE}${P_USER_INFO}`, {
      headers: mbHeaders(token), signal: AbortSignal.timeout(15_000),
    })
    const { doc, ok, expired, code, missingAccountId } = await parseMb(res)
    if (missingAccountId) return { ok: false, reason: "缺少账号 ID，请在 musicBuddyHeaderToken:account 里取 accountId" }
    if (expired) return { ok: false, reason: `登录失效（code ${code}）` }
    if (!ok) return { ok: false, reason: `校验失败（code ${code}）` }
    // 账号 ID 优先用调用方抓到的（浏览器 localStorage），否则从 user/info 的 data.accountId 兜底。
    const acct = String(accountId).replace(/\D/g, "") || String(doc?.data?.accountId ?? "").replace(/\D/g, "")
    const uid = acct || String(doc?.data?.singerInfo?.id ?? createHash("sha256").update(token).digest("hex").slice(0, 12))
    const displayName = String(doc?.data?.displayName ?? "")
    return { ok: true, creds: { token, uid, accountId: acct || uid, displayName, source: "paste" } }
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
