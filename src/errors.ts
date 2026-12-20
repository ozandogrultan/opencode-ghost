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
