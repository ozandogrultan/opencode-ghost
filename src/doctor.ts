import type { LocationRef } from "@opencode/client"
import { errorDetail, modelLabel } from "./diagnostics"
import { SuggestionModelError } from "./errors"
import type { createFallbacks } from "./fallback"
import { suggestionModel, type ResolvedOptions } from "./options"
import { createMissingModels, generateSuggestion, withTimeout, type GenerateClient } from "./stateless"
import { catalogLists, modelKey, resolveExplicitModel, resolveSmallModel, type Catalog, type SmallModelClient, type SuggestionModel } from "./text"

export const DOCTOR_PROMPT = "Reply with OK."
export const DOCTOR_TIMEOUT_MS = 5000
export const DOCTOR_RETRY_MS: readonly number[] = [250, 500, 1000]

export type DoctorClient = SmallModelClient & GenerateClient

export type DoctorOptions = {
  opts: ResolvedOptions
  modelOverride: string | undefined
  location: LocationRef
  session?: Parameters<typeof resolveSmallModel>[3]
  client: DoctorClient
  catalog: Catalog
  missingModels: ReturnType<typeof createMissingModels>
  fallbacks: ReturnType<typeof createFallbacks>
  signal: AbortSignal
  allowed: () => boolean
  stop: () => string[]
  timeoutMs?: number
  retryDelays?: readonly number[]
}

/** Shared `/suggest doctor` probe used by both TUI and Desktop. */
export async function checkModelAvailability(options: DoctorOptions): Promise<string[]> {
  const { opts, modelOverride, location, session, client, catalog, missingModels, fallbacks, signal, allowed, stop } = options
  const timeoutMs = options.timeoutMs ?? DOCTOR_TIMEOUT_MS
  const retryDelays = options.retryDelays ?? DOCTOR_RETRY_MS

  let explicit: SuggestionModel | undefined
  try {
    explicit = suggestionModel(modelOverride, opts.model)
  } catch (error) {
    return [`primary: ${errorDetail(error)}`]
  }

  const lines = ["Minimal check; no conversation transcript is sent."]
  const seen = new Set<string>()
  const specs = [{ spec: explicit, role: "primary" as const }, ...opts.fallbackModels.map((spec) => ({ spec, role: "fallback" as const }))]
  let count = 0
  for (const { spec, role } of specs) {
    if (signal.aborted || !allowed()) return stop()
    const name = role === "primary" ? "primary" : `${modelLabel(spec!)} (fallback)`
    let resolved: SuggestionModel | undefined
    let label = ""
    let started = 0
    try {
      const text = await withTimeout(async (current) => {
        resolved = spec
          ? await resolveExplicitModel(client, location, current, spec, catalog)
          : await resolveSmallModel(client, location, current, session, catalog)
        if (!resolved || current.aborted || !allowed() || seen.has(modelKey(resolved))) return undefined
        seen.add(modelKey(resolved))
        label = `${++count}. ${modelLabel(resolved)} (${role})`
        started = Date.now()
        let failed = false
        let failure: unknown
        const timed: GenerateClient = {
          ...client,
          generate: {
            ...client.generate,
            text: (...args: Parameters<GenerateClient["generate"]["text"]>) => {
              started = Date.now()
              return client.generate.text(...args)
            },
          },
        }
        const missing = missingModels.at(location)
        const raw = await generateSuggestion(timed, DOCTOR_PROMPT, resolved, current, {
          onError: (error) => { failed = true; failure = error },
          allowed,
          retryDelays,
          listed: (selected, lookupSignal) => catalogLists(catalog, location, selected, lookupSignal),
          missing: { has: missing.has, delete: missing.delete, add: () => {} },
        })
        if (failed) throw failure instanceof SuggestionModelError ? failure.cause : failure
        if (current.aborted || !allowed()) return undefined
        return raw ?? ""
      }, signal, timeoutMs)
      if (signal.aborted || !allowed()) return stop()
      if (!resolved && role === "primary") lines.push(explicit ? "primary: not available in the model catalog" : "primary: no default small model resolved")
      if (text === undefined) continue
      fallbacks.resetModel(location, resolved!)
      lines.push(`${label}: ok${text.trim() ? "" : " (empty response)"} ${Date.now() - started}ms`)
    } catch (error) {
      if (signal.aborted || !allowed()) return stop()
      lines.push(label ? `${label}: failed — ${errorDetail(error)}` : `${name}: ${role === "primary" ? "" : "failed — "}${errorDetail(error)}`)
    }
  }
  return lines
}
