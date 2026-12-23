export const GHOST_SESSION_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.revert.staged",
  "session.revert.committed",
  "session.revert.cleared",
  "session.idle",
  "session.status",
  "session.deleted",
] as const

export type GhostSessionEventType = (typeof GHOST_SESSION_EVENTS)[number]

export type SessionEventAction =
  | { type: "cancel" }
  | { type: "schedule" }
  | { type: "deleted" }
  | { type: "revert" }
  | { type: "revert-cleared" }
  | { type: "ignore" }

export function eventSessionID(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined
  const record = data as Record<string, unknown>
  const id = record.sessionID ?? record.sessionId ?? record.id
  return typeof id === "string" ? id : undefined
}

export function eventStatusType(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined
  const status = (data as Record<string, unknown>).status
  if (!status || typeof status !== "object") return undefined
  const type = (status as Record<string, unknown>).type
  return typeof type === "string" ? type : undefined
}

/** One policy for both TUI and Desktop; hosts only provide event transport. */
export function sessionEventAction(type: string, data: unknown): SessionEventAction {
  switch (type) {
    case "session.execution.started":
    case "session.compaction.started":
      return { type: "cancel" }
    case "session.revert.staged":
    case "session.revert.committed":
      return { type: "revert" }
    case "session.revert.cleared":
      return { type: "revert-cleared" }
    case "session.deleted":
      return { type: "deleted" }
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
    case "session.compaction.ended":
    case "session.compaction.failed":
    case "session.idle":
      return { type: "schedule" }
    case "session.status": {
      const status = eventStatusType(data)
      if (status === "busy") return { type: "cancel" }
      if (status === "idle") return { type: "schedule" }
      return { type: "ignore" }
    }
    default:
      return { type: "ignore" }
  }
}
