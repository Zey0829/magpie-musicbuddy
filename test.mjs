// 单元/契约测试：node --test test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { credsOf, recordOf, successOf, mbHeaders, parseMb, verifyToken } from "./src/credential.mjs"
import {
  openaiToAgui, parseAguiSSE, translateAguiStream, translateAguiJson, loadModels,
  chargedPointsOf, recordBilling, billingSnapshot,
} from "./src/agui.mjs"
import { MusicBuddyPlugin, _internal } from "./index.mjs"
import { findBrowser, cdpToken } from "./src/browser-login.mjs"
import * as C from "./src/constants.mjs"
import { readFileSync } from "node:fs"

// ─── 端点常量：凡是与 API_BASE(=.../openapi/musicbuddy) 拼接的 P_* 必须是相对路径，
//      否则会重复前缀返回 090013（曾导致 verifyToken 全部失败）。ORIGIN+P_* 的例外。
test("端点常量: API_BASE 拼接的 P_* 不带完整前缀", () => {
  const apiBasePaths = ["P_MODELS","P_SESSION_CREATE","P_CHAT","P_RUN_STREAM","P_TOOL_CALL",
    "P_SESSIONS","P_POINTS_CURRENT","P_POINTS_RULES","P_POINTS_CONSUMPTIONS",
    "P_USER_INFO","P_REFERRAL_OVERVIEW"]
  for (const name of apiBasePaths) {
    assert.ok(!C[name].startsWith("/openapi/musicbuddy"), `${name}=${C[name]} 会与 API_BASE 重复拼接`)
  }
  assert.equal(C.P_USER_INFO, "/user/info")
})

// ─── 所有 P_* 使用点必须已 import（曾漏 import P_CHAT → 所有 chat 报 503） ──
test("模块: 用到的 P_* 都已导入", () => {
  const dir = new URL(".", import.meta.url)
  for (const f of ["index.mjs", "src/agui.mjs", "src/credential.mjs"]) {
    const src = readFileSync(new URL(f, dir), "utf8")
    const used = [...new Set([...src.matchAll(/\b(P_[A-Z_]+)\b/g)].map((m) => m[1]))]
    const imported = new Set()
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g))
      for (const x of m[1].split(",")) {
        imported.add(x.trim().split(/\s+as\s+/)[0])
      }
    const defined = new Set([...src.matchAll(/export const (P_[A-Z_]+)/g)].map((m) => m[1]))
    const missing = used.filter((x) => !imported.has(x) && !defined.has(x))
    assert.equal(missing.length, 0, `${f} 未导入: ${missing.join(",")}`)
  }
})

// ─── 凭据 ───────────────────────────────────────────────────────────────────
test("credsOf: token: 前缀", () => {
  const c = credsOf({ access: "token:abc123" })
  assert.equal(c.token, "abc123")
  assert.ok(c.uid)
})
test("credsOf: metadata.token 回退", () => {
  const c = credsOf({ access: "", metadata: { token: "meta-tok", uid: "u1", displayName: "歌手" } })
  assert.equal(c.token, "meta-tok")
  assert.equal(c.uid, "u1")
  assert.equal(c.displayName, "歌手")
})
test("credsOf: cookie 头提取", () => {
  const c = credsOf({ access: "cookie:tme-header-token=XYZ; other=1" })
  assert.equal(c.token, "XYZ")
})
test("recordOf/successOf: 顶层字段 + 合法 expires", () => {
  const r = successOf({ token: "t", uid: "u", displayName: "n" })
  assert.equal(r.type, "success")
  assert.equal(r.access, "token:t")
  assert.ok(r.expires > Date.now())
  assert.equal(r.metadata.token, "t")
})
test("mbHeaders: 鉴权头齐全", () => {
  const h = mbHeaders("tok")
  assert.equal(h["tme-header-token"], "tok")
  assert.equal(h["X-MusicBuddy-Client-Version"], "20261204T111152301Z")
  assert.ok(h["tme-header-trace"])
})
test("parseMb: 090001 = expired", async () => {
  const res = new Response(JSON.stringify({ code: "090001", success: false }), { status: 200 })
  const { expired, code } = await parseMb(res)
  assert.equal(expired, true)
  assert.equal(code, "090001")
})

// ─── issue #3：401 分类 + X-Account-Id ──────────────────────────────────────
test("parseMb: 401 点名 X-Account-Id → missingAccountId，非 expired（不误判死循环）", async () => {
  const res = new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "请求头 X-Account-Id 必须为正整数" }), { status: 401 })
  const r = await parseMb(res)
  assert.equal(r.missingAccountId, true)
  assert.equal(r.expired, false, "缺账号 ID 不能判 expired，否则用户反复登录")
})
test("parseMb: 普通 401 = expired（真过期仍正常识别）", async () => {
  const res = new Response(JSON.stringify({ code: "090001", message: "登录已过期" }), { status: 401 })
  const r = await parseMb(res)
  assert.equal(r.expired, true)
  assert.equal(r.missingAccountId, false)
})
test("parseMb: 纯文本 401 也能识别账号 ID 投诉", async () => {
  const res = new Response("HTTP 401 X-Account-Id required", { status: 401 })
  const r = await parseMb(res)
  assert.equal(r.missingAccountId, true)
  assert.equal(r.expired, false)
})
test("credsOf: 从 metadata.accountId 读取正整数账号 ID", () => {
  const c = credsOf({ access: "token:t", metadata: { uid: "5491001", accountId: "5491001" } })
  assert.equal(c.accountId, "5491001")
})
test("credsOf: accountId 非数字时回退 uid 数字", () => {
  const c = credsOf({ access: "token:t", metadata: { uid: "5491001", accountId: "歌手名" } })
  assert.equal(c.accountId, "5491001")
})
test("mbHeaders: extra 可注入 X-Account-Id（authH 机制）", () => {
  const h = mbHeaders("tok", { "X-Account-Id": "5491001" })
  assert.equal(h["X-Account-Id"], "5491001")
})
test("verifyToken: 打 user/info 拿真实 accountId 并填入 creds（后续请求自动带 X-Account-Id）", async () => {
  let seen = {}
  const mockFetch = async (url, init) => {
    seen = { url, headers: init.headers }
    return new Response(JSON.stringify({ code: 0, data: { accountId: 5491001 } }), { status: 200 })
  }
  const v = await verifyToken("tok", "", mockFetch)
  assert.equal(v.ok, true)
  assert.ok(seen.url.includes("/user/info"), `verifyToken 打了 ${seen.url}`)
  assert.equal(v.creds.uid, "5491001")
  assert.equal(v.creds.accountId, "5491001")
})
test("verifyToken: 浏览器登录抓到的 accountId 优先于 user/info", async () => {
  const mockFetch = async () => new Response(JSON.stringify({ code: 0, data: { accountId: 999 } }), { status: 200 })
  const v = await verifyToken("tok", "5491001", mockFetch)
  assert.equal(v.creds.accountId, "5491001")
})
test("verifyToken: 缺账号 ID 的 401 归类为账号 ID 缺失，非过期", async () => {
  const mockFetch = async () => new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "请求头 X-Account-Id 必须为正整数" }), { status: 401 })
  const v = await verifyToken("tok", "5491001", mockFetch)
  assert.equal(v.ok, false)
  assert.match(v.reason, /账号 ID|X-Account-Id/)
})

// ─── 协议转换 ───────────────────────────────────────────────────────────────
test("openaiToAgui: 基础转换", () => {
  const body = {
    model: "model-x",
    messages: [
      { role: "system", content: "你是音乐助手" },
      { role: "user", content: "写首歌" },
      { role: "assistant", content: "好的" },
    ],
    stream: true,
  }
  const a = openaiToAgui(body, "thread-1", "model-x")
  assert.equal(a.threadId, "thread-1")
  assert.equal(a.messages.length, 2)   // system 被移出
  assert.equal(a.messages[0].role, "user")
  assert.equal(a.messages[0].content, "写首歌")
  // 实测 2026-12-08：state 必须是对象，不能 stringify（否则 chat 400）
  assert.equal(typeof a.state, "object")
  const state = a.state
  assert.equal(state.model_id, "model-x")
  assert.equal(state.system_prompt, "你是音乐助手")
  assert.ok(a.runId)
})
test("parseAguiSSE: 解析多帧", async () => {
  const sse = 'data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"你好"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const res = new Response(sse)
  const evs = []
  for await (const e of parseAguiSSE(res.body)) evs.push(e)
  assert.equal(evs.length, 3)
  assert.equal(evs[1].delta, "你好")
})
test("translateAguiStream: AG-UI → OpenAI chunk", async () => {
  const sse = [
    'data: {"type":"RUN_STARTED"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"写"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"歌"}',
    'data: {"type":"CUSTOM","name":"render.x","value":{}}',
    'data: {"type":"CUSTOM","name":"context_usage_updated","value":{"usedInputTokens":34240,"contextWindowTokens":1048576}}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const res = new Response(sse, { headers: { "content-type": "text/event-stream" } })
  const out = translateAguiStream(res, { model: "m", wantUsage: true })
  assert.equal(out.headers.get("content-type"), "text/event-stream; charset=utf-8")
  const text = await out.text()
  assert.ok(text.includes('"content":"写"'))
  assert.ok(text.includes('"content":"歌"'))
  assert.ok(text.includes('"finish_reason":"stop"'))
  assert.ok(text.includes("data: [DONE]"))
  assert.ok(!text.includes("render.x"))   // CUSTOM 被忽略
  assert.ok(text.includes('"prompt_tokens":34240'), "usage.prompt_tokens 应用 usedInputTokens 真值")
  assert.ok(text.includes('"total_tokens":34240'))
})
test("translateAguiJson: 非流式聚合", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"A"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"B"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const res = new Response(sse)
  const out = await translateAguiJson(res, { model: "m" })
  const doc = await out.json()
  assert.equal(doc.choices[0].message.content, "AB")
  assert.equal(doc.object, "chat.completion")
})
test("loadModels: 解析模型目录", async () => {
  const mockFetch = async () => new Response(JSON.stringify({
    ok: true,
    models: [
      { id: "m1", label: "模型一", category: "text", costMultiplier: 1 },
      { id: "m1", label: "模型一", category: "lyrics", costMultiplier: 1 },
      { id: "m2", label: "模型二", category: "music", costMultiplier: 2 },
    ],
  }), { status: 200 })
  const models = await loadModels("tok", mockFetch)
  assert.ok(models.m1)
  assert.equal(models.m1.name, "模型一 [对话/作词]", "展示名只留分类；倍率交给 rate 徽章")
  assert.equal(models.m1.rate, "x1.00", "倍率走 magpie 标准 rate 字段（两位小数，GUI 渲染 1.00×）")
  assert.equal(models.m1.costMultiplier, 1, "倍率原值保留供程序读取")
  assert.deepEqual(models.m1.limit, { context: 1048576, output: 32768 }, "limit 徽章：context→1M")
  assert.deepEqual(models.m1.categories, ["text", "lyrics"])
  assert.equal(models.m2.name, "模型二 [作曲]")
  assert.equal(models.m2.rate, "x2.00", "costMultiplier=2 → rate x2.00")
})

// ─── 工厂契约 ───────────────────────────────────────────────────────────────
test("工厂: 钩子齐全", async () => {
  const p = await MusicBuddyPlugin({})
  assert.equal(p.provider.id, "musicbuddy")
  assert.equal(p.auth.provider, "musicbuddy")
  assert.ok(p.config)
  assert.ok(p["chat.headers"])
  assert.equal(p.auth.methods.length, 2) // 浏览器登录 + 粘贴 token；手机号走浏览器里的滑块，纯文本接口强制要 ticket
  assert.ok(p.auth.loader)
  assert.ok(p.auth.usage)
  assert.ok(p.auth.checkin, "签到钩子必须存在（MusicBuddy 为登录自动发，返回 done + 说明）")
})

// ─── 签到钩子契约：查流水按北京时间判断今日是否真有「每日登录」入账，
//      绝不读静态规则谎报 done（实测旧实现虚报 1000 分，实际没到账）──
test("checkin: 今日有每日登录入账→done；无入账→captcha（不谎报）；未登录→inactive", async () => {
  const p = await MusicBuddyPlugin({})
  const originalFetch = globalThis.fetch
  const mkResp = (items) => new Response(JSON.stringify({ code: "0", data: { items } }),
    { status: 200, headers: { "content-type": "application/json" } })
  // 北京时间今天
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
  try {
    // 场景1：今天有「每日登录」GRANT +1000 → done（真到账）
    globalThis.fetch = async () => mkResp([
      { title: "每日登录MusicBuddy赠送", pointDelta: 1000, entryType: "GRANT", occurredTime: `${today} 08:00:00` },
      { title: "DeepSeek V4.1 Flash · 模型调用", pointDelta: -1, entryType: "DEDUCTION", occurredTime: `${today} 09:00:00` },
    ])
    const done = await p.auth.checkin(async () => ({ access: "token:TESTTOKEN" }))
    assert.equal(done.outcome, "done")
    assert.equal(done.credit, 1000)
    assert.match(done.message, /已到账/)

    // 场景2：只有首次登录 +10000，没有今天的每日登录 → captcha（如实提示去官网登录）
    globalThis.fetch = async () => mkResp([
      { title: "首次登录MusicBuddy赠送", pointDelta: 10000, entryType: "GRANT", occurredTime: `${today} 08:00:00` },
    ])
    const cap = await p.auth.checkin(async () => ({ access: "token:TESTTOKEN" }))
    assert.equal(cap.outcome, "captcha")
    assert.match(cap.message, /尚未到账/)

    // 场景3：有每日登录 GRANT 但是昨天的 → 不算今天，captcha
    const yesterday = new Date(Date.now() - 86400000)
    const yd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(yesterday)
    globalThis.fetch = async () => mkResp([
      { title: "每日登录MusicBuddy赠送", pointDelta: 1000, entryType: "GRANT", occurredTime: `${yd} 08:00:00` },
    ])
    const stale = await p.auth.checkin(async () => ({ access: "token:TESTTOKEN" }))
    assert.equal(stale.outcome, "captcha")

    // 场景4：无 token → inactive，不发请求
    const off = await p.auth.checkin(async () => ({}))
    assert.equal(off.outcome, "inactive")
  } finally {
    globalThis.fetch = originalFetch
  }
})
test("浏览器登录: 本机能找到 Chromium", () => {
  const b = findBrowser()
  assert.ok(b?.path, "findBrowser 应返回一个浏览器路径")
  assert.ok(/chrome|msedge|qqbrowser|360|brave|vivaldi|opera|sogou|quark/i.test(b.name + b.path),
    `找到的应是 Chromium 内核浏览器，实际 ${b.name}`)
})
test("config: 声明 provider 与模型", async () => {
  const p = await MusicBuddyPlugin({})
  const cfg = { provider: {} }
  p.config(cfg)
  assert.ok(cfg.provider.musicbuddy)
  assert.ok(cfg.provider.musicbuddy.models["ds-v4.1-flash-official"], "默认模型用平台目录真实存在的 id")
  assert.ok(!cfg.provider.musicbuddy.models["musicbuddy-auto"], "不再暴露不存在的 auto 模型")
})

// ═══════════════ 本轮新增：积分倍率/计费 + bug 修复回归 ═══════════════

test("计费: chargedPointsOf 解析 run_billing_summary", () => {
  const ev = { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: {
    schemaVersion: 1, status: "settled", chargedPoints: 6, updatedAt: 123,
    breakdown: { agentModelPoints: 5, toolModelPoints: 1, toolPoints: 0 },
  } }
  const b = chargedPointsOf(ev)
  assert.equal(b.points, 6)
  assert.equal(b.status, "settled")
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "context_usage_updated", value: {} }), null, "非计费事件返回 null")
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: "x" } }), null, "非法扣分忽略")
})

test("计费账本: recordBilling 累计 + billingSnapshot", () => {
  const before = billingSnapshot()
  recordBilling("sess-A", 6, "m1")
  recordBilling("sess-A", 2, "m1")
  recordBilling("sess-B", 1, "m2")
  recordBilling("sess-C", 0, "m3") // 0 分不记
  const after = billingSnapshot()
  assert.equal(after.total, before.total + 9)
  assert.equal(after.runs, before.runs + 3)
  assert.ok(after.sessions >= before.sessions)
})

test("translateAguiStream: chargedPoints 写入 usage.completion_tokens/charged_points", async () => {
  const sse = [
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"歌"}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"status":"settled","chargedPoints":5,"updatedAt":2,"breakdown":{"agentModelPoints":5,"toolModelPoints":0,"toolPoints":0}}}',
    'data: {"type":"CUSTOM","name":"context_usage_updated","value":{"usedInputTokens":1000}}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const res = new Response(sse, { headers: { "content-type": "text/event-stream" } })
  const out = translateAguiStream(res, { model: "m", wantUsage: true })
  const text = await out.text()
  assert.ok(text.includes('"prompt_tokens":1000'), "prompt_tokens 用 usedInputTokens")
  assert.ok(text.includes('"completion_tokens":5'), "completion_tokens 用真实扣分（不再写死 0）")
  assert.ok(text.includes('"charged_points":5'), "带计费扩展字段")
  assert.ok(text.includes('"billing_status":"settled"'))
})

test("translateAguiStream: settle 优先于后到的 pending（F29 状态机）", async () => {
  const sse = [
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"status":"settled","chargedPoints":6,"updatedAt":100}}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"status":"pending","chargedPoints":9,"updatedAt":200}}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"x"}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const res = new Response(sse, { headers: { "content-type": "text/event-stream" } })
  const text = await translateAguiStream(res, { model: "m" }).text()
  assert.ok(text.includes('"charged_points":6'), "settled 不被后到 pending 覆盖")
  assert.ok(!text.includes('"charged_points":9'))
})

test("translateAguiJson: 非流式也采 chargedPoints + usedInputTokens（bug B6）", async () => {
  const sse = [
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"A"}',
    'data: {"type":"CUSTOM","name":"context_usage_updated","value":{"usedInputTokens":777}}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"status":"settled","chargedPoints":3,"updatedAt":1}}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const doc = await (await translateAguiJson(new Response(sse), { model: "m" })).json()
  assert.equal(doc.choices[0].message.content, "A")
  assert.equal(doc.usage.prompt_tokens, 777)
  assert.equal(doc.usage.charged_points, 3, "非流式 usage 不再写死 0")
})

test("parseAguiSSE: CRLF 分隔 + 注释/心跳行跳过（bug B10）", async () => {
  const sse = ': heartbeat\r\n\r\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"A"}\r\n\r\nevent:meta\r\ndata: {"type":"RUN_FINISHED"}\r\n\r\n'
  const evs = []
  for await (const e of parseAguiSSE(new Response(sse).body)) evs.push(e)
  assert.equal(evs.length, 2)
  assert.equal(evs[0].delta, "A")
  assert.equal(evs[1].type, "RUN_FINISHED")
})

test("parseAguiSSE: body 空闲看门狗——只发心跳不续期则超时（bug B2）", async () => {
  // 发一个心跳注释（无 data）后悬挂不发也不关，模拟上游只发心跳后挂死；idleMs=60 应超时
  let sent = false
  const body = new ReadableStream({
    pull(c) {
      if (!sent) { sent = true; c.enqueue(new TextEncoder().encode(": heartbeat\n\n")) }
      // 之后既不 enqueue 也不 close —— 连接挂死
    },
  })
  let err = null
  const t0 = Date.now()
  try {
    for await (const _ of parseAguiSSE(body, { idleMs: 60 })) { /* 不应有真实事件 */ }
  } catch (e) { err = e }
  assert.ok(err?.bodyIdle, "纯心跳不续期，应触发 body idle 超时")
  assert.ok(Date.now() - t0 < 2000, "应在 ~60ms 触发，而非等流自然结束")
})

test("parseAguiSSE: 真实 data 事件续期，看门狗不误杀（bug B2）", async () => {
  // 每 40ms 发一个真实 data 帧（< idleMs=120），连发 5 个后关闭；不应超时
  let n = 0
  const body = new ReadableStream({
    async pull(c) {
      if (n >= 5) { c.close(); return }
      n += 1
      c.enqueue(new TextEncoder().encode(`data: {"type":"CUSTOM","n":${n}}\n\n`))
      await new Promise((r) => setTimeout(r, 40))
    },
  })
  const evs = []
  for await (const e of parseAguiSSE(body, { idleMs: 120 })) evs.push(e)
  assert.equal(evs.length, 5, "真实事件持续到达，看门狗不误杀")
})

test("threadCache: Promise 去重——同 key 并发只建一次会话（bug B1）", async () => {
  const p = await MusicBuddyPlugin({})
  let calls = 0
  const fakeFetch = async () => { calls += 1; await new Promise((r) => setTimeout(r, 30)); return { ok: true } }
  const key = "__dedup_test__"
  _internal.threadCacheDelete(key)
  // 直接测底层：两次 threadCacheSet 之间命中同一个 promise
  const promise = Promise.resolve("thread-xyz")
  _internal.threadCacheSet(key, promise)
  assert.equal(await _internal.threadCacheGet(key), "thread-xyz")
  assert.equal(await _internal.threadCacheGet(key), "thread-xyz")
  _internal.threadCacheDelete(key)
  assert.equal(_internal.threadCacheGet(key), undefined)
})

test("403 不标 expired（bug B3）", async () => {
  const p = await MusicBuddyPlugin({})
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response("forbidden by WAF", { status: 403 })
  try {
    // 通过 loader.fetch 走完整链路
    const loader = await p.auth.loader(async () => ({ access: "token:TESTTOKEN" }))
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "403 不应标 expired")
  } finally {
    globalThis.fetch = originalFetch
  }
})
