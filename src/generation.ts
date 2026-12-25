import type { LocationRef } from "@opencode/client"
import { errorDetail, modelLabel, type DiagnosticEntry, type StageTimings } from "./diagnostics"
import { SuggestionModelError } from "./errors"
import type { createFallbacks } from "./fallback"
import { suggestionModel, type ResolvedOptions } from "./options"
import { runGenerationPipeline } from "./pipeline"
import { createMissingModels, TimeoutError, withTimeout, type GenerateClient } from "./stateless"
import {
  catalogLists,
  interpretReply,
  isNoSmallModel,
  resolveExplicitModel,
  resolveSmallModel,
  type Catalog,
  type SmallModelClient,
  type SuggestionModel,
} from "./text"
import { buildTranscript, lastUserText, suggestionPrompt, type TranscriptMessage } from "./transcript"

export const LOOKUP_TIMEOUT_MS = 5000

export type SuggestionGenerationClient = SmallModelClient & GenerateClient

export type RunSuggestionOptions = {
  sessionID: string
  location: LocationRef
  session?: Parameters<typeof resolveSmallModel>[3]
  opts: ResolvedOptions
  modelOverride: string | undefined
  client: SuggestionGenerationClient
  catalog: Catalog
  fallbacks: ReturnType<typeof createFallbacks>
  missingModels: ReturnType<typeof createMissingModels>
  signal: AbortSignal
  allowed: () => boolean
  loadMessages: () => Promise<readonly TranscriptMessage[]>
  lookupTimeoutMs?: number
  retryDelays?: readonly number[]
  record: (entry: Omit<DiagnosticEntry, "at">) => void
  warnGeneration: (error: unknown) => void
  warnSync: () => void
  onIneligible?: () => void
}

export type SuggestionGenerationResult = {
  suggestion?: { sessionID: string; text: string; model: string }
}

/** Shared suggestion generation pipeline used by both TUI and Desktop adapters. */
export async function runSuggestion(options: RunSuggestionOptions): Promise<SuggestionGenerationResult> {
  const {
    sessionID,
    location,
    session,
    opts,
    modelOverride,
    client,
    catalog,
    fallbacks,
    missingModels,
    signal,
    allowed,
    loadMessages,
    record,
    warnGeneration,
    warnSync,
    onIneligible,
  } = options
  if (!allowed()) return {}

  const started = Date.now()
  const elapsed = () => Date.now() - started
  const stages: StageTimings = {}
  const measure = async <T,>(stage: keyof StageTimings, run: () => Promise<T>): Promise<T> => {
    const start = Date.now()
    try {
      return await run()
    } finally {
      stages[stage] = Date.now() - start
    }
  }
  const skips: string[] = []
  const noteGeneration = (entry: Omit<DiagnosticEntry, "at" | "sessionID" | "durationMs" | "stages">) =>
    record({
      ...entry,
      detail: [...skips, entry.detail].filter(Boolean).join("; ") || undefined,
      sessionID,
      durationMs: elapsed(),
      stages: { ...stages },
    })

  let model: SuggestionModel | undefined
  let failure: unknown
  let syncing = true
  try {
    const messages = await measure("syncMs", loadMessages)
    syncing = false
    if (signal.aborted) return {}
    if (!allowed()) {
      onIneligible?.()
      return {}
    }
    const transcript = buildTranscript(messages, opts.recentMessages)
    if (!transcript) return {}

    const explicit = suggestionModel(modelOverride, opts.model)
    model = await measure("modelMs", () => withTimeout((current) => explicit
      ? resolveExplicitModel(client, location, current, explicit, catalog)
      : resolveSmallModel(client, location, current, session, catalog), signal, options.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS).catch((error) => {
      const timedOut = error instanceof TimeoutError
      if (signal.aborted || !timedOut && !isNoSmallModel(error)) throw error
      if (!explicit && !opts.fallbackModels.length) throw error
      if (timedOut) skips.push("primary model lookup timed out")
      if (!explicit) return undefined
      const { literalID: _, ...spec } = explicit
      return spec
    }))
    if (signal.aborted) return {}
    if (!allowed()) {
      onIneligible?.()
      return {}
    }
    if (!model && !opts.fallbackModels.length) {
      noteGeneration({ outcome: "unavailable", detail: "model catalog is empty" })
      return {}
    }

    const prompt = suggestionPrompt(opts.system, transcript, opts.maxChars)
    const primary = model
    if (!primary) skips.push("no default model")
    const result = await measure("generationMs", () => runGenerationPipeline({
      client,
      prompt,
      primary,
      fallbacks,
      fallbackModels: opts.fallbackModels,
      location,
      signal,
      allowed,
      resolveCandidate: (candidate, current) => resolveExplicitModel(client, location, current, candidate, catalog),
      retryDelays: options.retryDelays,
      listed: (selected, current) => catalogLists(catalog, location, selected, current),
      missing: missingModels.at(location),
    }))
    skips.push(...result.skips)
    failure = result.failure
    model = result.model ?? primary
    if (signal.aborted) return {}
    if (failure) warnGeneration(failure)
    const label = model ? modelLabel(model) : undefined
    const raw = result.raw
    if (failure) {
      const modelError = failure instanceof SuggestionModelError ? failure : undefined
      noteGeneration({
        outcome: modelError && modelError.kind !== "unavailable" ? "unavailable" : "error",
        ...(label ? { model: label } : {}),
        detail: errorDetail(modelError ? modelError.cause : failure),
      })
      return {}
    }
    if (!model) return {}
    if (!allowed()) {
      onIneligible?.()
      return {}
    }
    const { text, ...outcome } = interpretReply(raw, lastUserText(messages), opts.maxChars)
    noteGeneration({ ...outcome, model: label })
    if (!text) return {}
    return { suggestion: { sessionID, text, model: modelLabel(model) } }
  } catch (error) {
    if (signal.aborted) return {}
    if (syncing) warnSync()
    else warnGeneration(error)
    noteGeneration({
      outcome: isNoSmallModel(error) ? "unavailable" : "error",
      ...(model ? { model: modelLabel(model) } : {}),
      detail: errorDetail(error),
    })
    return {}
  } finally {
    if (signal.aborted) noteGeneration({ outcome: "aborted", ...(model ? { model: modelLabel(model) } : {}) })
  }
}
