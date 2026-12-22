import type { LocationRef, ModelInfo, OpenCodeClient } from "@opencode/client"

/** `literalID` is set when `modelID@variant` could also be a real catalog model ID; resolution picks one. */
export type SuggestionModel = { providerID: string; modelID: string; variant?: string; literalID?: string }

export const NO_SMALL_MODEL = "No default small model available; set /suggest model provider/model"

export function isNoSmallModel(error: unknown): boolean {
  return error instanceof Error && error.message === NO_SMALL_MODEL
}

export type SmallModelClient = {
  agent: Pick<OpenCodeClient["agent"], "list">
  model: Pick<OpenCodeClient["model"], "default" | "list">
}

export function selectSmallModel(models: readonly ModelInfo[], providerID: string): SuggestionModel | undefined {
  const available = models.filter((model) => model.providerID === providerID && model.enabled &&
    model.status === "active" && isTextModel(model))
  for (const family of ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"]) {
    const model = available.find((model) => model.family === family)
    if (model) return { providerID: model.providerID, modelID: model.id }
  }
  return undefined
}

export type Catalog = {
  list(location: LocationRef, signal: AbortSignal, fresh?: boolean): Promise<{ models: readonly ModelInfo[]; cached: boolean }>
  clear(): void
}

export const CATALOG_TTL_MS = 5 * 60_000
export const CATALOG_CACHE_LIMIT = 32

export function createCatalog(
  client: Pick<SmallModelClient, "model">,
  ttlMs: number = CATALOG_TTL_MS,
  now: () => number = Date.now,
  limit: number = CATALOG_CACHE_LIMIT,
): Catalog {
  const entries = new Map<string, { at: number; models: readonly ModelInfo[] }>()
  return {
    async list(location, signal, fresh = false) {
      const key = JSON.stringify(location)
      const hit = entries.get(key)
      if (hit && !fresh && now() - hit.at < ttlMs) return { models: hit.models, cached: true }
      const result = await client.model.list({ location }, { signal })
      // An empty list usually means the server is still loading; caching it would hide models for the TTL.
      if (result.data.length > 0) {
        entries.delete(key)
        entries.set(key, { at: now(), models: result.data })
        if (entries.size > limit) entries.delete(entries.keys().next().value!)
      } else if (fresh) {
        entries.delete(key)
      }
      return { models: result.data, cached: false }
    },
    clear: () => entries.clear(),
  }
}

function directCatalog(client: Pick<SmallModelClient, "model">): Catalog {
  return {
    async list(location, signal) {
      return { models: (await client.model.list({ location }, { signal })).data, cached: false }
    },
    clear() {},
  }
}

export async function resolveSmallModel(
  client: SmallModelClient,
  location: LocationRef,
  signal: AbortSignal,
  session?: { model?: { providerID: string }; agent?: string },
  catalog: Catalog = directCatalog(client),
): Promise<SuggestionModel | undefined> {
  const attempt = async (fresh: boolean) => {
    let cached = false
    try {
      return { model: await resolveFromCatalog(client, location, signal, session, async (...args) => {
        const listed = await catalog.list(args[0], args[1], fresh)
        cached = listed.cached
        return listed.models
      }) }
    } catch (error) {
      if (cached && isNoSmallModel(error) && !signal.aborted) return undefined
      throw error
    }
  }
  const first = await attempt(false)
  return first ? first.model : (await attempt(true))?.model
}

async function resolveFromCatalog(
  client: SmallModelClient,
  location: LocationRef,
  signal: AbortSignal,
  session: { model?: { providerID: string }; agent?: string } | undefined,
  models: (location: LocationRef, signal: AbortSignal) => Promise<readonly ModelInfo[]>,
): Promise<SuggestionModel | undefined> {
  if (signal.aborted) return undefined
  const agents = await client.agent.list({ location }, { signal })
  if (signal.aborted) return undefined
  const configured = agents.data.find((agent) => agent.id === "title")?.model
  let providerID = session?.model?.providerID ?? (session?.agent ? agents.data.find((agent) => agent.id === session.agent)?.model?.providerID : undefined)
  if (configured?.variant) return { providerID: configured.providerID, modelID: configured.id, variant: configured.variant }
  if (!configured && !providerID) {
    const primary = await client.model.default({ location }, { signal })
    if (signal.aborted) return undefined
    providerID = primary.data?.providerID
  }
  const catalog = await models(location, signal)
  if (signal.aborted) return undefined
  if (configured) {
    const info = catalog.find((model) => model.providerID === configured.providerID && model.id === configured.id)
    return withLowEffortVariant({ providerID: configured.providerID, modelID: configured.id }, info)
  }
  // An empty catalog means the server is still loading, not that no small model exists.
  if (catalog.length === 0) return undefined
  providerID ??= catalog.find((model) => model.enabled && isTextModel(model))?.providerID
  if (!providerID) throw new Error(NO_SMALL_MODEL)
  const model = selectSmallModel(catalog, providerID)
  if (!model) throw new Error(NO_SMALL_MODEL)
  return withLowEffortVariant(model, catalog.find((info) => info.providerID === model.providerID && info.id === model.modelID))
}

export async function resolveExplicitModel(
  client: Pick<SmallModelClient, "model">,
  location: LocationRef,
  signal: AbortSignal,
  model: SuggestionModel,
  catalog: Catalog = directCatalog(client),
): Promise<SuggestionModel | undefined> {
  if (signal.aborted) return undefined
  const { literalID, ...spec } = model
  if (spec.variant && !literalID) return spec
  try {
    let listed = await catalog.list(location, signal)
    if (signal.aborted) return undefined
    const find = (id: string) => listed.models.find((info) => info.providerID === spec.providerID && info.id === id)
    // A catalog cached during startup can be partial and lack the literal ID.
    if (literalID && listed.cached && !find(literalID) && !find(spec.modelID)?.variants.some(({ id }) => id === spec.variant)) {
      listed = await catalog.list(location, signal, true)
      if (signal.aborted) return undefined
    }
    if (literalID) {
      const literal = find(literalID)
      if (literal) return withLowEffortVariant({ providerID: spec.providerID, modelID: literalID }, literal)
      return spec
    }
    return withLowEffortVariant(spec, find(spec.modelID))
  } catch {
    return signal.aborted ? undefined : spec
  }
}

export async function catalogLists(
  catalog: Catalog,
  location: LocationRef,
  model: SuggestionModel,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  const { models } = await catalog.list(location, signal, true)
  if (models.length === 0) return undefined
  return models.some((info) => info.providerID === model.providerID && info.id === model.modelID && info.enabled !== false)
}

const LOW_EFFORT_VARIANTS = ["none", "minimal", "low"]

function withLowEffortVariant(model: SuggestionModel, info: ModelInfo | undefined): SuggestionModel {
  const variant = LOW_EFFORT_VARIANTS.find((id) => info?.variants.some((item) => item.id === id))
  return variant ? { ...model, variant } : model
}

function isTextModel(model: ModelInfo) {
  const text = (items: readonly string[]) => items.some((item) => item.startsWith("text"))
  return text(model.capabilities.input) && text(model.capabilities.output)
}

/** Parses `provider/model[@variant]`; a trailing `@suffix` is a variant unless it contains `/` or starts the model ID. */
export function parseModel(spec: string | undefined): SuggestionModel | undefined {
  if (!spec || /\s/.test(spec)) return undefined
  const index = spec.indexOf("/")
  if (index <= 0 || index === spec.length - 1) return undefined
  const providerID = spec.slice(0, index)
  const rest = spec.slice(index + 1)
  const at = rest.lastIndexOf("@")
  if (at < 0) return { providerID, modelID: rest }
  const variant = rest.slice(at + 1)
  if (variant.includes("/")) return { providerID, modelID: rest }
  if (!variant) return undefined
  if (at === 0) return { providerID, modelID: rest }
  return { providerID, modelID: rest.slice(0, at), variant, literalID: rest }
}

/** Identity for dedup, cooldown and missing-model memory; automatic and explicit variants differ. */
export function modelKey(model: SuggestionModel): string {
  return JSON.stringify([model.providerID, model.modelID, model.variant ?? null])
}

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined

export function graphemeLength(text: string): number {
  return graphemes(text).length
}

function graphemes(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : [...text]
}

export function clipCodePointsTail(text: string, max: number): string {
  const points = [...text]
  return points.length <= max ? text : points.slice(points.length - max).join("")
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

export function clip(text: string, max: number): string {
  const value = collapse(text)
  const points = [...value]
  if (points.length <= max) return value
  return points.slice(0, max - 1).join("").trimEnd() + "…"
}

export function clipTail(text: string, max: number): string {
  const value = collapse(text)
  const points = [...value]
  if (points.length <= max) return value
  return "…" + points.slice(points.length - (max - 1)).join("").trimStart()
}

export function isNone(text: string): boolean {
  return /^none(?:\.?$|[.:;!]+["'”’*_)]*\s|\s+[-–—]\s)/i.test(text.trim()) || /^[*_`\s]*NONE(?:[\s.,;:!?\-–—*`]|$)/.test(text)
}

export function normalize(raw: string): string | undefined {
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!first) return undefined
  const cleaned = first
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^[`"'*\-_#\s]+/, "")
    .replace(/^next user message:\s*/i, "")
    .replace(/^[`"'*\-_#\s]+/, "")
    .replace(/[`"'*_#\s]+$/, "")
    .replace(/`+/g, "")
    .trim()
  if (!cleaned || isNone(cleaned)) return undefined
  return cleaned
}

const sentences = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "sentence" }) : undefined
/** Numbers, initials and abbreviations are not trusted as sentence ends, so some valid cuts are skipped. */
const FALSE_SENTENCE_END = /(?:(?:^|\s)\d+|(?<!\p{L})(?:\p{L}|dr|mr|mrs|ms|prof|inc|vs))\.$/iu

/** Keeps the whole sentences that fit in `maxChars`, or returns undefined when none do. */
export function fitSentences(text: string, maxChars: number): string | undefined {
  if (graphemeLength(text) <= maxChars) return text
  let fitted: string | undefined
  for (const { index, segment } of sentences?.segment(text) ?? []) {
    const kept = text.slice(0, index + segment.length).trimEnd()
    if (graphemeLength(kept) > maxChars) break
    if (!FALSE_SENTENCE_END.test(kept)) fitted = kept
  }
  return fitted
}

export function isEcho(suggestion: string, previous: string): boolean {
  const strip = (value: string) =>
    value
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
      .replace(/[.!?,;:]+$/, "")
  const next = strip(suggestion)
  const last = strip(previous)
  if (!next || !last) return false
  if (next === last) return true
  if (next.length >= 12 && last.includes(next)) return true
  if (last.length >= 12 && next.includes(last)) return true
  return false
}

export type ReplyOutcome = { outcome: "ok" | "empty" | "too-long" | "echo"; chars?: number; text?: string }

/** Decides what a raw model reply shows; `text` is set only when there is a suggestion to display. */
export function interpretReply(raw: string | undefined, previous: string, maxChars: number): ReplyOutcome {
  if (!raw) return { outcome: "empty" }
  const reply = normalize(raw)
  if (!reply) {
    const none = isNone(raw.trim().split(/\r?\n/)[0] ?? "")
    return { outcome: "empty", ...(none ? {} : { chars: graphemeLength(raw) }) }
  }
  const text = fitSentences(reply, maxChars)
  if (!text) return { outcome: "too-long", chars: graphemeLength(reply) }
  if (isNone(text)) return { outcome: "empty" }
  const chars = graphemeLength(text)
  return isEcho(text, previous) ? { outcome: "echo", chars } : { outcome: "ok", chars, text }
}
