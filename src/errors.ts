import { errorDetail } from "./diagnostics"
import { clip, type SuggestionModel } from "./text"

export type ModelErrorKind = "not-found" | "unavailable" | "unsupported"

const TAG_KINDS: readonly [RegExp, ModelErrorKind][] = [
  [/ModelNotFound|ProviderNotFound/i, "not-found"],
  [/ModelUnavailable/i, "unavailable"],
  [/UnsupportedModel|ModelUnsupported/i, "unsupported"],
]

const MESSAGE_KINDS: readonly [RegExp, ModelErrorKind][] = [
  [/^Model not found:/, "not-found"],
  [/^Model unavailable:/, "unavailable"],
  [/\bis an? [\w-]+ model, not an? [\w-]+ model\b/i, "unsupported"],
]

const MAX_LAYERS = 8

// Clients may wrap the server error in `cause`, `error`, `data` or `body`; walk a bounded set of layers.
function layers(error: unknown): Record<string, unknown>[] {
  const seen = new Set<unknown>()
  const found: Record<string, unknown>[] = []
  const queue: unknown[] = [error]
  while (queue.length > 0 && found.length < MAX_LAYERS) {
    const next = queue.shift()
    if (next === null || typeof next !== "object" || seen.has(next)) continue
    seen.add(next)
    const layer = next as Record<string, unknown>
    found.push(layer)
    for (const key of ["cause", "error", "data", "body", "response"]) queue.push(layer[key])
  }
  return found
}

function match(text: unknown, table: readonly [RegExp, ModelErrorKind][]): ModelErrorKind | undefined {
  return typeof text === "string" ? table.find(([pattern]) => pattern.test(text))?.[1] : undefined
}

/** The provider request itself failed (credentials, headers, transport); retrying or switching models by hint will not help. */
export function isProviderRequestError(error: unknown): boolean {
  return layers(error).some((layer) => [layer._tag, layer.name].some((tag) => typeof tag === "string" && /ProviderRequest/.test(tag)))
}

/** Classifies a generation failure caused by the requested model; status codes alone are ignored since a 404 may mean a moved endpoint. */
export function modelErrorKind(error: unknown): ModelErrorKind | undefined {
  const all = layers(error)
  for (const layer of all) {
    const kind = match(layer._tag, TAG_KINDS) ?? match(layer.name, TAG_KINDS)
    if (kind) return kind
  }
  for (const layer of all) {
    const kind = match(layer.message, MESSAGE_KINDS)
    if (kind) return kind
  }
  return undefined
}

export type ModelFailureSnapshot = {
  message: string
  tag?: string
  name?: string
  code?: string
  type?: string
  reason?: string
  status?: number
  statusCode?: number
  retryAfterMs?: number
  retryAfter?: string
}

const snapshotKeys = ["_tag", "name", "code", "type", "reason"] as const

/** Keep the provider failure fields Desktop needs without serializing arbitrary error graphs. */
export function snapshotModelFailure(error: unknown): ModelFailureSnapshot {
  const all = layers(error)
  const top = error !== null && typeof error === "object" ? (error as Record<string, unknown>) : undefined
  const firstString = (key: string) => {
    for (const layer of all) {
      const value = layer[key]
      if (typeof value === "string" && value) return value
    }
    return undefined
  }
  const firstNumber = (key: string) => {
    for (const layer of all) {
      const raw = layer[key]
      if (typeof raw === "number" && Number.isFinite(raw)) return raw
      if (typeof raw === "string" && raw.trim() !== "") {
        const value = Number(raw)
        if (Number.isFinite(value)) return value
      }
    }
    return undefined
  }
  const retryAfter = () => {
    for (const layer of all) {
      const headers = layer.headers ?? layer.responseHeaders
      if (headers instanceof Headers) {
        const value = headers.get("retry-after")
        if (value) return value
      } else if (headers && typeof headers === "object") {
        for (const [key, value] of Object.entries(headers)) {
          if (key.toLowerCase() === "retry-after" && (typeof value === "string" || typeof value === "number") && value !== "") return String(value)
        }
      }
    }
    return undefined
  }
  const informative = all.find((layer) =>
    (typeof layer._tag === "string" && layer._tag) ||
    (typeof layer.name === "string" && layer.name && layer.name !== "Error") ||
    match(layer.message, MESSAGE_KINDS)
  )?.message
  const message = typeof informative === "string" && informative
    ? informative
    : typeof top?.message === "string" && top.message
      ? top.message
      : firstString("message") ?? (typeof error === "string" && error ? error : "Generation failed")
  const snapshot: ModelFailureSnapshot = { message }
  for (const key of snapshotKeys) {
    const value = key === "name"
      ? all.map((layer) => layer.name).find((item): item is string => typeof item === "string" && item !== "" && item !== "Error")
      : firstString(key)
    if (value !== undefined && value !== "Error") snapshot[key === "_tag" ? "tag" : key] = value
  }
  const status = firstNumber("status")
  if (status !== undefined) snapshot.status = status
  const statusCode = firstNumber("statusCode")
  if (statusCode !== undefined) snapshot.statusCode = statusCode
  const retryAfterMs = firstNumber("retryAfterMs")
  if (retryAfterMs !== undefined) snapshot.retryAfterMs = retryAfterMs
  const retryAfterHeader = retryAfter()
  if (retryAfterHeader !== undefined) snapshot.retryAfter = retryAfterHeader
  return snapshot
}

/** Rebuild the provider error shape from a declared RPC failure payload. */
export function restoreModelFailure(message: string, data: unknown): Error {
  const snapshot = data !== null && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {}
  const text = typeof snapshot.message === "string" && snapshot.message ? snapshot.message : message
  const error = new Error(text) as Error & Record<string, unknown>
  if (typeof snapshot.name === "string" && snapshot.name) error.name = snapshot.name
  if (typeof snapshot.tag === "string" && snapshot.tag) error._tag = snapshot.tag
  for (const key of ["code", "type", "reason"]) {
    if (typeof snapshot[key] === "string" && snapshot[key]) error[key] = snapshot[key]
  }
  for (const key of ["status", "statusCode", "retryAfterMs"]) {
    const value = snapshot[key]
    if (typeof value === "number" && Number.isFinite(value)) error[key] = value
  }
  if (typeof snapshot.retryAfter === "string" || typeof snapshot.retryAfter === "number") {
    error.headers = { "retry-after": String(snapshot.retryAfter) }
  }
  return error
}

export function fallbackReason(error: unknown, now: number) {
  const all = layers(error)
  if (all.some(({ reason }) => reason === "content_filter" || reason === "invalid_request")) return undefined
  const status = all.map((layer) => Number(layer.statusCode ?? layer.status)).filter(Number.isFinite)
  const text = all.flatMap((layer) => [layer.code, layer.name, layer._tag, layer.message, layer.type, layer.reason])
    .filter((value) => typeof value === "string").join(" ").replace(/[_-]/g, " ")
  const kind = modelErrorKind(error)
  const quota = status.includes(402) || /insufficient quota|quota (?:has been )?(?:exceeded|exhausted)|exceeded your (?:current )?quota|out of credits|insufficient (?:credits|balance)|usage limit|billing hard limit/i.test(text)
  if (quota || status.includes(429) || /rate ?limit|too many requests/i.test(text)) {
    const reason = quota ? "quota" : "rate limited"
    for (const layer of all) {
      if (typeof layer.retryAfterMs === "number" && Number.isFinite(layer.retryAfterMs) && layer.retryAfterMs > 0)
        return { reason, ms: layer.retryAfterMs }
      const headers = layer.headers ?? layer.responseHeaders
      const value = headers instanceof Headers ? headers.get("retry-after")
        : headers && typeof headers === "object" ? Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1] : undefined
      if (value == null) continue
      const ms = /^\d+$/.test(String(value)) ? Number(value) * 1000 : Date.parse(String(value)) - now
      if (Number.isFinite(ms) && ms > 0) return { reason, ms }
    }
    return { reason, ms: quota ? 900_000 : 60_000 }
  }
  if (kind === "not-found" || kind === "unsupported" || /model not found|unsupported model/i.test(text))
    return { reason: kind ?? "missing or unsupported", ms: 600_000 }
  if (status.some((s) => s === 401 || s === 403) || /unauthorized|forbidden|permission denied|access denied|do not have access|invalid api key|authentication/i.test(text))
    return { reason: "access denied", ms: 600_000 }
  if (kind === "unavailable" || status.some((s) => s === 408 || s >= 500 && s < 600)
    || /timeout|timed out|overloaded|service ?unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed/i.test(text))
    return { reason: "unavailable", ms: 30_000 }
  return undefined
}

const HINT = "Use /suggest model provider/model to select an available model."

export class SuggestionModelError extends Error {
  constructor(readonly kind: ModelErrorKind, readonly model: SuggestionModel, cause: unknown) {
    const label = `${model.providerID}/${model.modelID}`
    super(kind === "not-found"
      ? `Suggestion model ${label} was not found. ${HINT}`
      : kind === "unsupported"
        ? `Suggestion model ${label} does not support text generation. ${HINT}`
        : `Suggestions unavailable for ${label}: ${clip(errorDetail(cause), 200)}`,
    { cause })
    this.name = "SuggestionModelError"
  }
}
