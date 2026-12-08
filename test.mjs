// 单元/契约测试：node --test test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { credsOf, recordOf, successOf, mbHeaders, parseMb } from "./src/credential.mjs"
import { openaiToAgui, parseAguiSSE, translateAguiStream, translateAguiJson, loadModels } from "./src/agui.mjs"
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
  assert.equal(models.m1.name, "模型一 [对话/作词]", "跨 category 的 id 展示名带分类标注")
  assert.deepEqual(models.m1.categories, ["text", "lyrics"])
  assert.equal(models.m1.context, 1048576, "上下文用实测 1048576 兜底")
  assert.equal(models.m2.name, "模型二 [作曲]")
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
