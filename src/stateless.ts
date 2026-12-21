import { isProviderRequestError, modelErrorKind, SuggestionModelError } from "./errors"
import { modelKey, type SuggestionModel } from "./text"

export type GenerateClient = {
  generate: {
    text(
      input: { prompt: string; model: { id: string; providerID: string; variant?: string } },
      requestOptions?: { signal?: AbortSignal },
    ): Promise<{ text?: string }>
  }
}

export const MODEL_UNAVAILABLE_RETRY_MS: readonly number[] = [1000, 2000, 4000, 8000]

/** Whether a freshly read catalog lists the model; `undefined` when the catalog is empty or unreadable. */
export type ModelListed = (model: SuggestionModel, signal: AbortSignal) => Promise<boolean | undefined>

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done)
  })
}

export class TimeoutError extends Error {
  override name = "TimeoutError"
}

export async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  ms: number,
): Promise<T> {
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  const timer = setTimeout(() => controller.abort(new TimeoutError("Operation timed out")), ms)
  let rejectCancelled!: (reason: unknown) => void
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject })
  const onAbort = () => rejectCancelled(signal.reason)
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  try {
    // A client that ignores cancellation must not hold up the next attempt.
    return await Promise.race([run(signal), cancelled])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}

export type MissingModels = {
  has(model: SuggestionModel): boolean
  add(model: SuggestionModel): void
  delete(model: SuggestionModel): void
}

/** In-memory record of models confirmed absent after a full retry cycle, scoped by `at` and bounded oldest-first. */
export function createMissingModels(limit = 32): { at(scope: unknown): MissingModels; clear(): void } {
  const keys = new Set<string>()
  return {
    at(scope) {
      const key = (model: SuggestionModel) => JSON.stringify([scope, modelKey(model)])
      return {
        has: (model) => keys.has(key(model)),
        add(model) {
          keys.add(key(model))
          if (keys.size > limit) keys.delete(keys.values().next().value!)
        },
        delete: (model) => { keys.delete(key(model)) },
      }
    },
    clear: () => keys.clear(),
  }
}

export type GenerateOptions = {
  onError?: (error: unknown) => void
  allowed?: () => boolean
  retryDelays?: readonly number[]
  listed?: ModelListed
  missing?: MissingModels
}

export function generateOnce(client: GenerateClient, prompt: string, model: SuggestionModel, signal: AbortSignal) {
  const input = { prompt, model: { id: model.modelID, providerID: model.providerID, ...(model.variant ? { variant: model.variant } : {}) } }
  return client.generate.text(input, { signal })
}

export async function generateSuggestion(
  client: GenerateClient,
  prompt: string,
  model: SuggestionModel | undefined,
  signal: AbortSignal,
  { onError, allowed = () => true, retryDelays = MODEL_UNAVAILABLE_RETRY_MS, listed, missing }: GenerateOptions = {},
): Promise<string | undefined> {
  const stopped = () => signal.aborted || !allowed()
  try {
    if (stopped() || !model) return undefined
    const lookup = async () => listed ? await listed(model, signal).catch(() => undefined) : undefined
    for (let attempt = 0; ; attempt++) {
      try {
        const { text } = await generateOnce(client, prompt, model, signal)
        missing?.delete(model)
        return text
      } catch (error) {
        const kind = modelErrorKind(error)
        if (!kind) {
          if (!isProviderRequestError(error)) throw error
          // Every other error throws, so attempt > 0 means an earlier model error: provider auth may still be loading.
          if (attempt === 0 || attempt >= retryDelays.length) throw new SuggestionModelError("unavailable", model, error)
          await pause(retryDelays[attempt]!, signal)
          if (stopped()) return undefined
          continue
        }
        if (kind === "unsupported") throw new SuggestionModelError(kind, model, error)
        // A starting server serves empty and partial catalogs, so absence is only trusted once retries are
        // exhausted, or when an earlier full cycle already confirmed it.
        const exhausted = attempt >= retryDelays.length
        if (exhausted || (attempt === 0 && missing?.has(model))) {
          const known = await lookup()
          if (stopped()) return undefined
          if (known === false) {
            missing?.add(model)
            throw new SuggestionModelError("not-found", model, error)
          }
          missing?.delete(model)
          if (exhausted) throw new SuggestionModelError("unavailable", model, error)
        }
        await pause(retryDelays[attempt]!, signal)
        if (stopped()) return undefined
      }
    }
  } catch (error) {
    if (!signal.aborted) onError?.(error)
    return undefined
  }
}
