import { modelLabel } from "./diagnostics"
import type { createFallbacks } from "./fallback"
import { generateOnce, generateSuggestion, MODEL_UNAVAILABLE_RETRY_MS, type GenerateClient, type MissingModels, type ModelListed } from "./stateless"
import type { SuggestionModel } from "./text"

export type PipelineResult = {
  readonly raw?: string
  readonly model?: SuggestionModel
  readonly failure?: unknown
  readonly skips: readonly string[]
}

export type PipelineOptions = {
  readonly client: GenerateClient
  readonly prompt: string
  readonly primary?: SuggestionModel
  readonly fallbacks: ReturnType<typeof createFallbacks>
  readonly fallbackModels: readonly SuggestionModel[]
  readonly location: unknown
  readonly signal: AbortSignal
  readonly allowed: () => boolean
  readonly resolveCandidate: (candidate: SuggestionModel, signal: AbortSignal) => Promise<SuggestionModel | undefined>
  readonly retryDelays?: readonly number[]
  readonly listed?: ModelListed
  readonly missing?: MissingModels
}

export async function runGenerationPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const { client, prompt, primary, fallbacks, fallbackModels, location, signal, allowed } = options
  if (fallbackModels.length === 0) {
    let failure: unknown
    const raw = await generateSuggestion(client, prompt, primary, signal, {
      onError: (error) => { failure = error },
      allowed,
      retryDelays: options.retryDelays,
      listed: options.listed,
      missing: options.missing,
    })
    return { raw, model: primary, failure, skips: [] }
  }
  const skips: string[] = []
  let model = primary
  const candidates = primary ? [primary, ...fallbackModels] : fallbackModels
  try {
    const raw = await fallbacks.generate(
      location,
      candidates,
      signal,
      allowed,
      async (resolved, current) => {
        model = resolved
        return (await generateOnce(client, prompt, resolved, current)).text
      },
      (candidate, reason) => {
        const skip = `${modelLabel(candidate)}: ${reason}`
        if (skips.length < 10 && !skips.includes(skip)) skips.push(skip)
      },
      (candidate, current) => candidate === primary ? Promise.resolve(primary) : options.resolveCandidate(candidate, current),
      options.retryDelays ?? MODEL_UNAVAILABLE_RETRY_MS,
    )
    return { raw, model, skips }
  } catch (failure) {
    return { failure, model, skips }
  }
}
