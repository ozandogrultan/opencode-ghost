import { clip } from "./text"

export const MAX_ERROR_DETAIL = 300

export type DiagnosticOutcome = "ok" | "empty" | "too-long" | "echo" | "unavailable" | "error" | "aborted" | "shown" | "hidden"

export type StageTimings = { syncMs?: number; modelMs?: number; generationMs?: number }

export type DiagnosticEntry = {
  readonly at: number
  readonly sessionID: string
  readonly outcome: DiagnosticOutcome
  readonly model?: string
  readonly durationMs?: number
  readonly stages?: Readonly<StageTimings>
  readonly chars?: number
  readonly detail?: string
}

export const DIAGNOSTIC_HISTORY_LIMIT = 20

export type Diagnostics = {
  record(entry: Omit<DiagnosticEntry, "at">): DiagnosticEntry
  list(): readonly DiagnosticEntry[]
}

export function createDiagnostics(limit = DIAGNOSTIC_HISTORY_LIMIT, now: () => number = Date.now): Diagnostics {
  const entries: DiagnosticEntry[] = []
  return {
    record(input) {
      const entry: DiagnosticEntry = { ...input, at: now() }
      entries.push(entry)
      if (entries.length > limit) entries.splice(0, entries.length - limit)
      return entry
    },
    list() {
      return [...entries].reverse()
    },
  }
}

export function modelLabel(model: { providerID: string; modelID: string; variant?: string }): string {
  return `${model.providerID}/${model.modelID}${model.variant ? `@${model.variant}` : ""}`
}

export function errorDetail(error: unknown): string {
  const text = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : error === undefined || error === null
        ? ""
        : String(error)
  return clip(text, MAX_ERROR_DETAIL) || "unknown error"
}

const OUTCOME_LABELS: Record<DiagnosticOutcome, string> = {
  ok: "ok",
  empty: "empty",
  "too-long": "too long",
  echo: "echo",
  unavailable: "no model",
  error: "error",
  aborted: "aborted",
  shown: "shown",
  hidden: "hidden",
}

function clockTime(at: number): string {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function formatDiagnostic(entry: DiagnosticEntry): string {
  const parts = [clockTime(entry.at), OUTCOME_LABELS[entry.outcome], entry.model ?? "—"]
  if (entry.durationMs !== undefined) parts.push(`${entry.durationMs}ms`)
  if (entry.chars !== undefined) parts.push(`${entry.chars} chars`)
  const stages = [["sync", entry.stages?.syncMs], ["model", entry.stages?.modelMs], ["generation", entry.stages?.generationMs]] as const
  const timing = stages.filter(([, ms]) => ms !== undefined).map(([name, ms]) => `${name} ${ms}ms`).join(", ")
  const line = parts.join(" ") + (timing ? `\n  ${timing}` : "")
  return entry.detail ? `${line}\n  ${entry.detail}` : line
}

export function formatDiagnostics(entries: readonly DiagnosticEntry[]): string {
  if (entries.length === 0) return "No generation attempts recorded yet."
  return entries.map(formatDiagnostic).join("\n")
}

export type DisplayTrackEntry = {
  readonly id: unknown
  readonly sessionID: string
  readonly model: string
  readonly chars: number
  readonly status: string
}

/** Shared shown/hidden tracking for TUI and Desktop. `id` identifies one retained suggestion object. */
export function createDisplayTracker(
  log: Diagnostics,
  usage: ReturnType<typeof createUsage>,
  onDebug?: (entry: DiagnosticEntry) => void,
) {
  let counted: unknown
  let lastDisplay: string | undefined
  let lastID: unknown
  return {
    track(current: DisplayTrackEntry | undefined) {
      if (!current) {
        counted = undefined
        lastDisplay = undefined
        lastID = undefined
        return
      }
      if (current.id !== lastID) {
        lastID = current.id
        lastDisplay = undefined
      }
      if (current.status === "shown" && counted !== current.id) {
        counted = current.id
        usage.count(current.model, "shown")
      }
      if (current.status === lastDisplay) return
      lastDisplay = current.status
      const recorded = log.record({
        sessionID: current.sessionID,
        outcome: current.status === "shown" ? "shown" : "hidden",
        chars: current.chars,
        ...(current.status === "shown" ? {} : { detail: current.status }),
      })
      onDebug?.(recorded)
    },
  }
}

export const USAGE_MODEL_LIMIT = 20

/** Counts how many suggestions each model had shown and accepted, for the most recently used models. */
export function createUsage(limit = USAGE_MODEL_LIMIT) {
  const models = new Map<string, { shown: number; accepted: number }>()
  return {
    count(model: string, event: "shown" | "accepted") {
      const entry = models.get(model) ?? { shown: 0, accepted: 0 }
      entry[event]++
      models.delete(model)
      models.set(model, entry)
      if (models.size > limit) models.delete(models.keys().next().value!)
    },
    format(): string {
      if (models.size === 0) return "None shown yet."
      return [...models].reverse()
        .map(([model, { shown, accepted }]) => `${model} ${accepted}/${shown} accepted (${Math.round(accepted / shown * 100)}%)`)
        .join("\n")
    },
  }
}
