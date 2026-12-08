// 每日消耗窗口 —— 把「今天用掉多少 / 每天发多少」做成额度卡上的进度条
//
// 为什么要它：平台上每日登录发 1000 积分（/api/points/reward-rules 的 DAILY_LOGIN，
// 有效期 1 天），但卡片只显示余额，用户看不出今天用了多少、还剩多少当日额度。
//
// ⚠ 事实边界：
//   · `/api/points/consumptions` **不支持日期筛选参数**（实测 startDate / startTime 都被忽略），
//     只能翻页自己按 occurredTime 过滤。
//   · pageSize 上限 100（传 200 返回 0 条）。
//   · occurredTime 是厂商本地时间字符串（"2026-12-08 23:03:51"），不带时区。
//
// 所以这个模块只做一件事：取第一页、按今天过滤、求和。今天超过 100 条时标 truncated，
// 不假装知道完整数字。

const PAGE_MOST = 100

/** 厂商时间字符串 → 是否是今天（按本机时区判断，厂商与用户同时区） */
function isToday(occurredTime, now = new Date()) {
  const s = String(occurredTime ?? "")
  if (s.length < 10) return false
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return s.startsWith(`${y}-${m}-${d}`)
}

/**
 * 今日消耗合计。
 * @returns {Promise<{spent:number, count:number, truncated:boolean}|null>} null = 读不到
 */
export async function todayConsumption(token, accountId, { fetchImpl = fetch, signal, maxPages = 5 } = {}) {
  const head = (page) => "https://www.musicbuddy.cn/openapi/musicbuddy/api/points/consumptions" +
    `?page=${page}&pageSize=${PAGE_MOST}`
  const headers = {
    Origin: "https://www.musicbuddy.cn",
    Referer: "https://www.musicbuddy.cn/app",
    "tme-header-token": token,
    "X-Account-Id": String(accountId),
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36",
  }

  let spent = 0
  let count = 0
  let hitOlder = false   // 翻到了非今天的记录，说明今天已经数完
  let pages = 0

  for (let page = 1; page <= maxPages; page++) {
    let doc
    try {
      const res = await fetchImpl(head(page), {
        headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      })
      doc = await res.json()
    } catch {
      // 第一页就失败 ⇒ 整体读不到；后续页失败 ⇒ 用已经数到的
      if (page === 1) return null
      break
    }
    if (String(doc?.code ?? "") !== "0") { if (page === 1) return null; break }

    const items = doc?.data?.items
    if (!Array.isArray(items) || !items.length) { hitOlder = true; break }
    pages = page

    for (const i of items) {
      if (!isToday(i?.occurredTime)) { hitOlder = true; break }
      // ⚠ 只算 DEDUCTION（扣分）。这个列表里混着 GRANT（赠送，如首次登录 +10000），
      //   之前用 Math.abs 一律累加，把一个刚登录的新账号算成「今日消耗 9998」——
      //   用户看到的是一个根本不存在的高消耗。
      const kind = String(i?.entryType ?? "").toUpperCase()
      const delta = Number(i?.pointDelta ?? 0)
      if (kind === "DEDUCTION" || (kind === "" && delta < 0)) {
        spent += Math.abs(delta)
        count++
      }
    }
    if (hitOlder) break
    if (items.length < PAGE_MOST) { hitOlder = true; break }
  }

  return { spent, count, pages, truncated: !hitOlder }
}

/**
 * 每日发放额度。来自 /api/points/reward-rules 的 DAILY_LOGIN。
 * 读不到就用 1000（2026-12-08 实测值），并在窗口上标明是默认值。
 */
export async function dailyGrant(token, accountId, { fetchImpl = fetch, signal } = {}) {
  try {
    const res = await fetchImpl("https://www.musicbuddy.cn/openapi/musicbuddy/api/points/reward-rules", {
      headers: {
        Origin: "https://www.musicbuddy.cn",
        Referer: "https://www.musicbuddy.cn/app",
        "tme-header-token": token,
        "X-Account-Id": String(accountId),
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/132.0.0.0 Safari/537.36",
      },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    })
    const doc = await res.json()
    const items = doc?.data?.items
    if (!Array.isArray(items)) return { points: 1000, known: false }
    const daily = items.find((i) => String(i?.scene ?? "") === "DAILY_LOGIN")
    const n = Number(daily?.rewardPoints)
    return Number.isFinite(n) && n > 0 ? { points: n, known: true } : { points: 1000, known: false }
  } catch {
    return { points: 1000, known: false }
  }
}

/**
 * 构造「今日消耗 / 今日起始池」窗口 —— 就是图里那种 `消耗 X / Y · 剩余 N%`。
 *
 * 分母取 **今天的起始余额 = 当前余额 + 今日已消耗**，不是「每日发放 1000」。
 * 因为实测：每日发放 1000 只是每天送的分，用户实际是从累计余额里扣，
 * 拿 1000 当分母会出现「已用 180%」这种没意义的数。
 *
 * 形状是数量型（amount + limit + used）：契约里这是唯一能画出进度条的写法，
 * 且 used 同时是智能路由的排序输入。
 *
 * @returns 窗口对象；算不出（没余额或没消耗数据）时返回 null，调用方改用钱包型
 */
export function dailyUsageWindow({ spent, balance, truncated }) {
  const used = Math.max(0, Number(spent) || 0)
  const left = Number(balance)
  if (!Number.isFinite(left) || left < 0) return null
  if (used === 0 && left === 0) return null

  const limit = used + left
  if (!(limit > 0)) return null

  const pct = Math.round((used / limit) * 10000) / 100
  const leftPct = Math.round((left / limit) * 1000) / 10
  return {
    name: "今日消耗",
    used: pct,
    amount: used,
    limit,
    unit: "积分",
    display: `${used} / ${limit} · 剩余 ${leftPct}%${truncated ? "（今日超过 500 条，按前 500 条计）" : ""}`,
  }
}
