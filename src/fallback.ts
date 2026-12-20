import { fallbackReason } from "./errors"
import { withTimeout } from "./stateless"
import type { SuggestionModel } from "./text"

type Attempt = (candidate: SuggestionModel, signal: AbortSignal) => Promise<string | undefined>
type Cooldown = { readonly until: number; readonly location: string; readonly model: SuggestionModel }
export type CooldownStatus = { readonly model: SuggestionModel; readonly remainingMs: number }

const locationKey = (location: unknown) => JSON.stringify(location) ?? "undefined"
const keyOf = (location: unknown, model: SuggestionModel) =>
  JSON.stringify([locationKey(location), model.providerID, model.modelID])

export function createFallbacks(now = Date.now, attemptMs = 5000, budgetMs = 15000) {
  const cooldowns = new Map<string, Cooldown>()
  return {
    clear: () => cooldowns.clear(),
    resetModel(location: unknown, model: SuggestionModel) {
      cooldowns.delete(keyOf(location, model))
    },
    snapshot(location: unknown, at = now()): CooldownStatus[] {
      const scope = locationKey(location)
      const statuses: CooldownStatus[] = []
      for (const [key, entry] of cooldowns) {
        if (entry.until <= at) {
          cooldowns.delete(key)
          continue
        }
        if (entry.location !== scope) continue
        statuses.push({ model: entry.model, remainingMs: entry.until - at })
      }
      return statuses
    },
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
        const key = keyOf(location, model)
        if (seen.has(key)) continue
        seen.add(key)
        const cooling = cooldowns.get(key)
        if (cooling && cooling.until > now()) {
          skipped(model, "cooldown")
          continue
        }
        cooldowns.delete(key)
        const remaining = deadline - now()
        if (remaining <= 0) break
        try {
          return await withTimeout((attemptSignal) => run(model, attemptSignal), signal, Math.min(remaining, attemptMs))
        } catch (error) {
          if (signal.aborted || !allowed()) return
          const failure = fallbackReason(error, now())
          if (!failure) throw error
          cooldowns.delete(key)
          cooldowns.set(key, { until: now() + failure.ms, location: locationKey(location), model })
          if (cooldowns.size > 64) cooldowns.delete(cooldowns.keys().next().value!)
          skipped(model, failure.reason)
        }
      }
      throw new Error("No suggestion model available. Check /suggest log for details.")
    },
  }
}
