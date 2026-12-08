// AG-UI 协议 ↔ OpenAI chat/completions 翻译层
// 依据 evidence/agui-protocol.md（前端源码字面量逆向）
import { randomUUID, createHash } from "node:crypto"
import {
  PROVIDER, API_BASE, AGUI_BASE, CLIENT_VERSION, DEFAULT_MODEL,
  P_MODELS, P_SESSION_CREATE, P_CHAT, P_RUN_STREAM,
  SSE_BODY_IDLE_MS, isExpiredCode,
} from "./constants.mjs"
import { mbHeaders, parseMb } from "./credential.mjs"

// 积分计费账本：跨双队列（网关 chat + GUI 测试各加载一份模块）共享，挂 globalThis（陷阱 #90 同款）
// 仅累计 run_billing_summary 的真实 chargedPoints，不写盘、不含 token。
const BILLING_KEY = "__musicbuddyBilling"
const billingLedger = globalThis[BILLING_KEY] ??= { sessions: new Map(), total: 0, runs: 0 }
export function recordBilling(sessionID, chargedPoints, model) {
  if (!Number.isFinite(chargedPoints) || chargedPoints <= 0) return
  billingLedger.total += chargedPoints
  billingLedger.runs += 1
  const key = String(sessionID || "default")
  const prev = billingLedger.sessions.get(key) ?? { points: 0, runs: 0, model }
  prev.points += chargedPoints
  prev.runs += 1
  prev.model = model
  prev.at = Date.now()
  billingLedger.sessions.set(key, prev)
  // LRU 上限，防无限增长
  if (billingLedger.sessions.size > 500) {
    const oldest = billingLedger.sessions.keys().next().value
    billingLedger.sessions.delete(oldest)
  }
}
export function billingSnapshot() {
  return { total: billingLedger.total, runs: billingLedger.runs, sessions: billingLedger.sessions.size }
}
/** 从 SSE 事件里提取真实扣分：settle 优先于 pending，同状态按 updatedAt 取新（F29） */
export function chargedPointsOf(ev) {
  if (ev?.type !== "CUSTOM" || ev.name !== "musicbuddy.run_billing_summary") return null
  const v = ev.value ?? {}
  const cp = Number(v.chargedPoints)
  if (!Number.isFinite(cp) || cp < 0) return null
  return { points: cp, status: String(v.status ?? ""), updatedAt: Number(v.updatedAt ?? 0) }
}

const uuid = () => randomUUID().replaceAll("-", "")
const msgId = () => `message_${uuid()}`

// ─── 模型目录 ────────────────────────────────────────────────────────────────
/** GET /api/agui/models → magpie models 对象 */
export async function loadModels(token, accountId = "", fetchImpl = fetch) {
  // 兼容旧调用 loadModels(token, fetchImpl)
  if (typeof accountId === "function") { fetchImpl = accountId; accountId = "" }
  const res = await fetchImpl(`${API_BASE}${P_MODELS}`, {
    headers: mbHeaders(token, accountId ? { "X-Account-Id": String(accountId) } : {}),
    signal: AbortSignal.timeout(15_000),
  })
  const { doc, ok, expired, code, missingAccountId } = await parseMb(res)
  if (missingAccountId) {
    const e = new Error("缺少 X-Account-Id（账号 ID）：请在登录时补上 musicBuddyHeaderToken:account 的 accountId")
    e.signIn = "kept"
    e.code = "missing_account_id"
    throw e
  }
  if (expired) {
    const e = new Error(`登录失效（code ${code}）`)
    e.signIn = "expired"
    throw e
  }
  if (!ok || !Array.isArray(doc?.models)) throw new Error(`模型目录异常（code ${code}）`)
  // 实测 2026-12-08：15 条 / 10 唯一 id；同一个 id 会同时出现在 text 与 lyrics
  // 两个 category（单价相同、用途不同）。按 id 分组收集分类，展示名带分类避免挑错。
  const catsById = {}
  for (const m of doc.models) {
    if (!m?.id) continue
    ;(catsById[m.id] ??= new Set()).add(m.category || "")
  }
  const CAT_LABEL = { music: "作曲", text: "对话", lyrics: "作词" }
  // 倍率用 magpie 标准字段 rate（格式 "x0.97"），GUI 渲染成浅灰徽章 "0.97×"（两位小数 × 号）。
  // 不再手写进模型名——避免和 GUI 的 rate 徽章重复（freepi 同款：rate + limit 两个徽章）。
  const rateOf = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? `x${n.toFixed(2)}` : ""
  }
  const models = {}
  for (const m of doc.models) {
    if (!m?.id) continue
    const cats = [...(catsById[m.id] ?? [])].filter(Boolean)
    const tag = cats.map((c) => CAT_LABEL[c] || c).join("/")
    const base = m.label || m.id
    // 名字只留分类标注；倍率/上下文交给 rate + limit 标准字段由 GUI 渲染徽章
    const name = tag ? `${base} [${tag}]` : base
    // metrics 实测是 [{label,value}] 文字标签，读不到数字窗口；上下文用实测 SSE 自报值兜底
    const contextNum = Number(m.metrics?.contextWindow ?? m.metrics?.context ?? 0) || 1048576
    const outNum = Number(m.metrics?.maxOutput ?? 0) || 32768
    const rate = rateOf(m.costMultiplier)
    const entry = {
      id: m.id,
      name,
      context: contextNum,
      maxTokens: outNum,
      // magpie 标准展示徽章：rate → "0.97×"，limit.context → "1M"（freepi 已验证）
      limit: { context: contextNum, output: outNum },
      ...(rate ? { rate } : {}),
      // 附加字段（magpie 忽略未知字段）；costMultiplier 保留原值供程序读取
      category: m.category || "",
      categories: cats,
      availability: m.availability,
      costMultiplier: m.costMultiplier,
      isDefault: m.isDefault,
      description: m.description || m.description_detail || "",
    }
    models[m.id] = entry
  }
  return models
}

// ─── 会话管理 ────────────────────────────────────────────────────────────────
/** POST /api/agui/sessions/create → session.id（threadId） */
export async function createSession(token, stateObj, accountId = "", fetchImpl = fetch) {
  // 兼容旧调用 createSession(token, stateObj, fetchImpl)
  if (typeof accountId === "function") { fetchImpl = accountId; accountId = "" }
  // 实测 2026-12-08：body 要裸 state 对象，不是 {state: "..."}（后者 400「state 必须是对象」）
  const res = await fetchImpl(`${API_BASE}${P_SESSION_CREATE}`, {
    method: "POST",
    headers: mbHeaders(token, accountId ? { "X-Account-Id": String(accountId) } : {}),
    body: JSON.stringify(stateObj ?? {}),
    signal: AbortSignal.timeout(20_000),
  })
  const { doc, ok, expired, code, missingAccountId } = await parseMb(res)
  if (missingAccountId) {
    const e = new Error("缺少 X-Account-Id（账号 ID）")
    e.signIn = "kept"
    e.code = "missing_account_id"
    throw e
  }
  if (expired) {
    const e = new Error(`登录失效（code ${code}）`)
    e.signIn = "expired"
    throw e
  }
  const id = doc?.session?.id ?? doc?.data?.session?.id
  if (!ok || !id) throw new Error(`创建会话失败（code ${code}）`)
  return String(id)
}

// ─── OpenAI → AG-UI 请求体 ───────────────────────────────────────────────────
/**
 * body: OpenAI chat/completions 请求
 * threadId: AG-UI 会话 id
 * 返回 AG-UI /api/agui/chat 的 body
 */
export function openaiToAgui(body, threadId, modelId) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const aguiMessages = messages
    .filter((m) => m && m.role !== "system")   // system 指令并入 state，AG-UI messages 只留 user/assistant/tool
    .map((m) => ({
      id: String(m.id ?? msgId()),
      role: m.role === "tool" ? "tool" : m.role === "assistant" ? "assistant" : "user",
      content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
      ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
    }))
  const systemText = messages.filter((m) => m?.role === "system").map((m) =>
    typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")
  ).join("\n")

  const state = {
    model_id: modelId || body?.model || DEFAULT_MODEL,
    model_selection: {},   // category key 未确定，交给服务端按 model_id 决策（待登录态抓包补）
  }
  if (systemText) state.system_prompt = systemText

  return {
    threadId,
    runId: uuid(),
    messages: aguiMessages,
    state,   // 实测 2026-12-08：必须是对象，stringify 后 chat 返回 400「state 必须是对象」
    tools: [],
    context: [],
    forwardedProps: { clientRuntime: "magpie", clientCapabilities: [] },
  }
}

// ─── AG-UI SSE → OpenAI chunk SSE ────────────────────────────────────────────
const sseFrame = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const chunk = (id, model, delta, finish = null, usage = null) => ({
  id,
  object: "chat.completion.chunk",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
})

/**
 * OpenAI usage 对象：prompt_tokens 用 usedInputTokens 真值；
 * completion_tokens 填真实扣分 chargedPoints（替代写死 0），并带标准扩展字段计费明细。
 * 上游不返回输出 token 数——不谎报，completion_tokens 明确用「积分消耗」语义。
 */
function usageOf(promptTokens, billing) {
  const cp = billing?.status === "settled" && Number.isFinite(billing.points) ? billing.points : 0
  return {
    prompt_tokens: promptTokens,
    completion_tokens: cp,
    total_tokens: promptTokens + cp,
    // 扩展：magpie 忽略未知字段，但日志与排障可见（trap #73/#74 同款做法）
    charged_points: cp,
    ...(billing ? { billing_status: billing.status } : {}),
  }
}

/**
 * 解析 AG-UI SSE 帧为事件对象生成器。
 * - 分隔兼容 LF 与 CRLF（/\r?\n\r?\n/，bug B10）
 * - 跳过注释/心跳行（: / event: / id: / retry:）与 event:meta 等无 data 帧
 * - 提前 break（RUN_ERROR/FINISHED）时 cancel 底层流，不留半开连接（bug B7）
 * - 可选 body 空闲看门狗：只认真实 data 事件续期，纯心跳不续期（bug B2 / 陷阱 #91）
 */
export async function* parseAguiSSE(bodyStream, { idleMs = 0 } = {}) {
  const reader = bodyStream.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let buf = ""

  // 空闲看门狗：用一个 Promise 跟 read() 竞速；只有真实 data 事件到达才重建定时器。
  // 心跳（无 data 帧）到达会 resolve read() 但不重建 timer → 计时继续 → 真挂死时触发。
  let idleTimer = null
  let idleReject = null
  const armIdle = () => {
    if (!idleMs) return
    clearTimeout(idleTimer)
    // eslint-disable-next-line no-new-wrappers
    idleReject = new Promise((_, rej) => {
      idleTimer = setTimeout(() => rej(Object.assign(new Error(`SSE body idle ${idleMs}ms`), { bodyIdle: true })), idleMs)
    })
    idleReject.catch(() => {}) // 防止 race 未消费时 unhandled rejection
  }
  armIdle()

  const decodeFrame = (part) => {
    const dataLines = part.split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
    if (!dataLines.length) return null
    try { return JSON.parse(dataLines.join("\n")) } catch { return undefined }
  }

  try {
    while (true) {
      const { done, value } = idleMs
        ? await Promise.race([reader.read(), idleReject])
        : await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const parts = buf.split(/\r?\n\r?\n/)
      buf = parts.pop() ?? ""
      let sawData = false
      for (const part of parts) {
        const ev = decodeFrame(part)
        if (ev === null) continue          // 注释/心跳/event:meta 无 data
        sawData = true
        if (ev !== undefined) yield ev      // 坏帧跳过
      }
      if (sawData) armIdle()               // 只有真实 data 事件续期
    }
    if (buf.trim()) {
      const ev = decodeFrame(buf)
      if (ev) yield ev
    }
  } finally {
    clearTimeout(idleTimer)
    // RUN_ERROR/FINISHED 提前 break 时取消底层流，不留半开连接（bug B7）
    try { await reader.cancel() } catch {}
    try { reader.releaseLock() } catch {}
  }
}

/**
 * 把 AG-UI 上游 Response 翻译成 OpenAI SSE Response（流式）
 * 必须在 loader.fetch 里调用（magpie 期望 OpenAI 协议）
 */
export function translateAguiStream(upstream, { model, id = `chatcmpl-${uuid()}`, wantUsage = true, sessionID = "", idleMs = 0 }) {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let finished = false
      let sawContent = false
      // 实测 2026-12-08：CUSTOM:context_usage_updated 带 usedInputTokens（真值），
      // 上游不提供输出侧 token 数。用它填 OpenAI usage.prompt_tokens，不再写死 0。
      let promptTokens = 0
      // 积分倍率落地：真实扣分从 run_billing_summary 取（settle 优先，F29/F26）
      let billing = null // { points, status, updatedAt }
      const effIdle = idleMs > 0 ? idleMs : SSE_BODY_IDLE_MS
      try {
        for await (const ev of parseAguiSSE(upstream.body, { idleMs: effIdle })) {
          const t = ev?.type
          if (t === "CUSTOM" && ev.name === "context_usage_updated") {
            const v = ev.value ?? ev
            const n = Number(v.usedInputTokens ?? v.inputTokens ?? 0)
            if (Number.isFinite(n) && n > 0) promptTokens = n
          } else if (t === "CUSTOM") {
            const b = chargedPointsOf(ev)
            if (b) {
              // settle 优先于 pending；同状态取 updatedAt 更新的（F29 状态机）
              if (!billing || b.status === "settled" ||
                  (billing.status !== "settled" && b.updatedAt >= billing.updatedAt)) billing = b
            }
          } else if (t === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") {
            sawContent = true
            controller.enqueue(enc.encode(sseFrame(chunk(id, model, { content: ev.delta }))))
          } else if (t === "REASONING_MESSAGE_CONTENT" && typeof ev.delta === "string") {
            controller.enqueue(enc.encode(sseFrame(chunk(id, model, { reasoning_content: ev.delta }))))
          } else if (t === "RUN_ERROR") {
            controller.enqueue(enc.encode(sseFrame({
              ...chunk(id, model, {}, "stop"),
              error: { message: ev.message || ev.code || "上游运行错误", type: "upstream_error", code: ev.code },
            })))
            finished = true
            break
          } else if (t === "RUN_FINISHED") {
            const usage = wantUsage ? usageOf(promptTokens, billing) : null
            controller.enqueue(enc.encode(sseFrame(chunk(id, model, {}, "stop", usage))))
            finished = true
            break
          }
          // CUSTOM / TOOL_CALL / ACTIVITY / STATE_* 等：magpie 侧无对应结构，忽略
        }
        if (!finished) {
          controller.enqueue(enc.encode(sseFrame(chunk(id, model, {}, "stop", wantUsage ? usageOf(promptTokens, billing) : null))))
        }
        // 真实扣分记入全局账本，供 usage() 卡片展示「本会话已消耗」
        if (billing && billing.status === "settled") recordBilling(sessionID, billing.points, model)
        controller.enqueue(enc.encode("data: [DONE]\n\n"))
      } catch (e) {
        controller.enqueue(enc.encode(sseFrame({
          ...chunk(id, model, {}, "stop"),
          error: {
            message: e?.bodyIdle
              ? `上游 SSE 正文空闲超时（${effIdle}ms，可能网络挂起或只发心跳）：${e.message}`
              : `AG-UI 流解析失败：${e?.message ?? e}`,
            type: e?.bodyIdle ? "body_idle_timeout" : "stream_error",
          },
        })))
        controller.enqueue(enc.encode("data: [DONE]\n\n"))
      } finally {
        controller.close()
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  })
}

/** 非流式：聚合 AG-UI SSE → chat.completion JSON（usage 同样采真值，bug B6） */
export async function translateAguiJson(upstream, { model, id = `chatcmpl-${uuid()}`, sessionID = "", idleMs = 0 }) {
  let content = ""
  let reasoning = ""
  let error = null
  let promptTokens = 0
  let billing = null
  const effIdle = idleMs > 0 ? idleMs : SSE_BODY_IDLE_MS
  try {
    for await (const ev of parseAguiSSE(upstream.body, { idleMs: effIdle })) {
      const t = ev?.type
      if (t === "CUSTOM" && ev.name === "context_usage_updated") {
        const n = Number(ev.value?.usedInputTokens ?? ev.value?.inputTokens ?? 0)
        if (Number.isFinite(n) && n > 0) promptTokens = n
      } else if (t === "CUSTOM") {
        const b = chargedPointsOf(ev)
        if (b && (!billing || b.status === "settled" ||
            (billing.status !== "settled" && b.updatedAt >= billing.updatedAt))) billing = b
      } else if (t === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") content += ev.delta
      else if (t === "REASONING_MESSAGE_CONTENT" && typeof ev.delta === "string") reasoning += ev.delta
      else if (t === "RUN_ERROR") error = ev.message || ev.code || "上游运行错误"
    }
  } catch (e) {
    error = e?.bodyIdle ? `上游 SSE 正文空闲超时：${e.message}` : `AG-UI 流解析失败：${e?.message ?? e}`
  }
  if (error) {
    return new Response(JSON.stringify({ error: { message: error, type: "upstream_error" } }), {
      status: 502, headers: { "content-type": "application/json" },
    })
  }
  if (billing && billing.status === "settled") recordBilling(sessionID, billing.points, model)
  const message = { role: "assistant", content }
  if (reasoning) message.reasoning_content = reasoning
  return new Response(JSON.stringify({
    id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message, finish_reason: "stop" }],
    usage: usageOf(promptTokens, billing),
  }), { status: 200, headers: { "content-type": "application/json" } })
}

export { uuid }
