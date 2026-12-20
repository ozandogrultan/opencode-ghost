import { fallbackReason } from "./errors"
import type { SuggestionModel } from "./text"

type Attempt = (candidate: SuggestionModel, signal: AbortSignal) => Promise<string | undefined>

async function timedAttempt(run: Attempt, model: SuggestionModel, parent: AbortSignal, ms: number) {
  const controller = new AbortController()
  const signal = AbortSignal.any([parent, controller.signal])
  const timer = setTimeout(() => controller.abort(new Error("Generation timed out")), ms)
  try {
    // A client that ignores cancellation must not hold up the next candidate.
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })
    return await Promise.race([run(model, signal), cancelled])
  } finally {
    clearTimeout(timer)
  }
}

export function createFallbacks(now = Date.now, attemptMs = 5000, budgetMs = 15000) {
  const cooldowns = new Map<string, number>()
  return {
    clear: () => cooldowns.clear(),
    async generate(
      location: unknown,
      candidates: readonly SuggestionModel[],
      signal: AbortSignal,
      allowed: () => boolean,
      run: Attempt,
      skipped: (model: SuggestionModel, reason: string) => void,
    ) {
      const deadline = now() + budgetMs
      const seen = new Set<string>()
      for (const model of candidates) {
        if (signal.aborted || !allowed()) return
        const key = JSON.stringify([location, model.providerID, model.modelID])
        if (seen.has(key)) continue
        seen.add(key)
        if ((cooldowns.get(key) ?? 0) > now()) {
          skipped(model, "cooldown")
          continue
        }
        cooldowns.delete(key)
        const remaining = deadline - now()
        if (remaining <= 0) break
        try {
          return await timedAttempt(run, model, signal, Math.min(remaining, attemptMs))
        } catch (error) {
          if (signal.aborted || !allowed()) return
          const failure = fallbackReason(error, now())
          if (!failure) throw error
          cooldowns.set(key, now() + failure.ms)
          if (cooldowns.size > 64) cooldowns.delete(cooldowns.keys().next().value!)
          skipped(model, failure.reason)
        }
      }
      throw new Error("No suggestion model available. Check /suggest log for details.")
    },
  }
}
