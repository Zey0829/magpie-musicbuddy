// AG-UI 协议 ↔ OpenAI chat/completions 翻译层
// 依据 evidence/agui-protocol.md（前端源码字面量逆向）
import { randomUUID, createHash } from "node:crypto"
import {
  PROVIDER, API_BASE, AGUI_BASE, CLIENT_VERSION, DEFAULT_MODEL,
  P_MODELS, P_SESSION_CREATE, P_CHAT, P_RUN_STREAM,
} from "./constants.mjs"
import { mbHeaders, parseMb } from "./credential.mjs"

const uuid = () => randomUUID().replaceAll("-", "")
const msgId = () => `message_${uuid()}`

// ─── 模型目录 ────────────────────────────────────────────────────────────────
/** GET /api/agui/models → magpie models 对象 */
export async function loadModels(token, fetchImpl = fetch) {
  const res = await fetchImpl(`${API_BASE}${P_MODELS}`, {
    headers: mbHeaders(token),
    signal: AbortSignal.timeout(15_000),
  })
  const { doc, ok, expired, code } = await parseMb(res)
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
  const models = {}
  for (const m of doc.models) {
    if (!m?.id) continue
    const cats = [...(catsById[m.id] ?? [])].filter(Boolean)
    const tag = cats.map((c) => CAT_LABEL[c] || c).join("/")
    const base = m.label || m.id
    // metrics 实测是 [{label,value}] 文字标签，读不到数字窗口；上下文用实测 SSE 自报值兜底
    const contextNum = Number(m.metrics?.contextWindow ?? m.metrics?.context ?? 0) || 1048576
    models[m.id] = {
      id: m.id,
      name: tag ? `${base} [${tag}]` : base,
      context: contextNum,
      maxTokens: Number(m.metrics?.maxOutput ?? 32768),
      // 附加展示字段（magpie 忽略未知字段）
      category: m.category || "",
      categories: cats,
      availability: m.availability,
      costMultiplier: m.costMultiplier,
      isDefault: m.isDefault,
      description: m.description || m.description_detail || "",
    }
  }
  return models
}

// ─── 会话管理 ────────────────────────────────────────────────────────────────
/** POST /api/agui/sessions/create → session.id（threadId） */
export async function createSession(token, stateObj, fetchImpl = fetch) {
  // 实测 2026-12-08：body 要裸 state 对象，不是 {state: "..."}（后者 400「state 必须是对象」）
  const res = await fetchImpl(`${API_BASE}${P_SESSION_CREATE}`, {
    method: "POST",
    headers: mbHeaders(token),
    body: JSON.stringify(stateObj ?? {}),
    signal: AbortSignal.timeout(20_000),
  })
  const { doc, ok, expired, code } = await parseMb(res)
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

/** 解析 AG-UI SSE 帧（data: <json>\n\n）为事件对象生成器 */
export async function* parseAguiSSE(bodyStream) {
  const reader = bodyStream.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  let buf = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let parts = buf.split(/\n\n/)
      buf = parts.pop() ?? ""
      for (const part of parts) {
        const dataLines = part.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""))
        if (!dataLines.length) continue
        try { yield JSON.parse(dataLines.join("\n")) } catch { /* 忽略坏帧 */ }
      }
    }
    if (buf.trim()) {
      const dataLines = buf.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""))
      if (dataLines.length) { try { yield JSON.parse(dataLines.join("\n")) } catch {} }
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
}

/**
 * 把 AG-UI 上游 Response 翻译成 OpenAI SSE Response（流式）
 * 必须在 loader.fetch 里调用（magpie 期望 OpenAI 协议）
 */
export function translateAguiStream(upstream, { model, id = `chatcmpl-${uuid()}`, wantUsage = true }) {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let finished = false
      let sawContent = false
      // 实测 2026-12-08：CUSTOM:context_usage_updated 带 usedInputTokens（真值），
      // 上游不提供输出侧 token 数。用它填 OpenAI usage.prompt_tokens，不再写死 0。
      let promptTokens = 0
      try {
        for await (const ev of parseAguiSSE(upstream.body)) {
          const t = ev?.type
          if (t === "CUSTOM" && ev.name === "context_usage_updated") {
            const v = ev.value ?? ev
            const n = Number(v.usedInputTokens ?? v.inputTokens ?? 0)
            if (Number.isFinite(n) && n > 0) promptTokens = n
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
            const usage = wantUsage ? { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens } : null
            controller.enqueue(enc.encode(sseFrame(chunk(id, model, {}, "stop", usage))))
            finished = true
            break
          }
          // CUSTOM / TOOL_CALL / ACTIVITY / STATE_* 等：magpie 侧无对应结构，忽略
        }
        if (!finished) {
          controller.enqueue(enc.encode(sseFrame(chunk(id, model, {}, "stop",
            wantUsage ? { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens } : null))))
        }
        controller.enqueue(enc.encode("data: [DONE]\n\n"))
      } catch (e) {
        controller.enqueue(enc.encode(sseFrame({
          ...chunk(id, model, {}, "stop"),
          error: { message: `AG-UI 流解析失败：${e?.message ?? e}`, type: "stream_error" },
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

/** 非流式：聚合 AG-UI SSE → chat.completion JSON */
export async function translateAguiJson(upstream, { model, id = `chatcmpl-${uuid()}` }) {
  let content = ""
  let reasoning = ""
  let error = null
  for await (const ev of parseAguiSSE(upstream.body)) {
    const t = ev?.type
    if (t === "TEXT_MESSAGE_CONTENT" && typeof ev.delta === "string") content += ev.delta
    else if (t === "REASONING_MESSAGE_CONTENT" && typeof ev.delta === "string") reasoning += ev.delta
    else if (t === "RUN_ERROR") error = ev.message || ev.code || "上游运行错误"
  }
  if (error) {
    return new Response(JSON.stringify({ error: { message: error, type: "upstream_error" } }), {
      status: 502, headers: { "content-type": "application/json" },
    })
  }
  const message = { role: "assistant", content }
  if (reasoning) message.reasoning_content = reasoning
  return new Response(JSON.stringify({
    id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }), { status: 200, headers: { "content-type": "application/json" } })
}

export { uuid }
