import { fallbackReason } from "./errors"
import { pause, withTimeout } from "./stateless"
import { modelKey, type SuggestionModel } from "./text"

type Attempt = (candidate: SuggestionModel, signal: AbortSignal) => Promise<string | undefined>
type Resolve = (candidate: SuggestionModel, signal: AbortSignal) => Promise<SuggestionModel | undefined>
type Cooldown = { readonly until: number; readonly location: string; readonly model: SuggestionModel }
export type CooldownStatus = { readonly model: SuggestionModel; readonly remainingMs: number }

const locationKey = (location: unknown) => JSON.stringify(location) ?? "undefined"
const keyOf = (location: unknown, model: SuggestionModel) =>
  JSON.stringify([locationKey(location), modelKey(model)])

export function createFallbacks(now = Date.now, attemptMs = 5000, budgetMs = 15000) {
  const cooldowns = new Map<string, Cooldown>()
  const cool = (key: string, entry: Cooldown) => {
    cooldowns.delete(key)
    cooldowns.set(key, entry)
    if (cooldowns.size > 64) cooldowns.delete(cooldowns.keys().next().value!)
  }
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
      resolve?: Resolve,
      retryDelays: readonly number[] = [],
    ) {
      const deadline = now() + budgetMs
      for (let round = 0; ; round++) {
        const seen = new Set<string>()
        // Providers may still be registering after a restart, so "not found" only counts once another model responds.
        const missing = new Map<string, Cooldown>()
        for (const candidate of candidates) {
          if (signal.aborted || !allowed()) return
          if (deadline - now() <= 0) break
          const attemptEnd = Math.min(now() + attemptMs, deadline)
          const model = resolve
            ? await withTimeout((current) => resolve(candidate, current), signal, attemptEnd - now()).catch(() => undefined)
            : candidate
          if (signal.aborted || !allowed()) return
          if (!model) {
            skipped(candidate, "unresolved")
            continue
          }
          const key = keyOf(location, model)
          if (seen.has(key)) continue
          seen.add(key)
          const cooling = cooldowns.get(key)
          if (cooling && cooling.until > now()) {
            skipped(model, "cooldown")
            continue
          }
          cooldowns.delete(key)
          const remaining = attemptEnd - now()
          if (remaining <= 0) {
            skipped(model, "timeout")
            continue
          }
          try {
            const text = await withTimeout((attemptSignal) => run(model, attemptSignal), signal, remaining)
            if (!signal.aborted && allowed()) for (const [id, entry] of missing) cool(id, entry)
            return text
          } catch (error) {
            if (signal.aborted || !allowed()) return
            const failure = fallbackReason(error, now())
            if (!failure) throw error
            const entry = { until: now() + failure.ms, location: locationKey(location), model }
            if (failure.reason === "not-found") missing.set(key, entry)
            else cool(key, entry)
            skipped(model, failure.reason)
          }
        }
        const delay = retryDelays[round]
        if (missing.size === 0 || delay === undefined || delay >= deadline - now()) break
        await pause(delay, signal)
        if (signal.aborted || !allowed()) return
      }
      throw new Error("No suggestion model available. Check /suggest log for details.")
    },
  }
}
