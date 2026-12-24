import { expect, test } from "bun:test"
import { GHOST_SESSION_EVENTS, eventSessionID, sessionEventAction } from "../src/events"

test("shared session event policy maps cancel, schedule and delete events", () => {
  for (const type of ["session.execution.started", "session.compaction.started"]) {
    expect(sessionEventAction(type, { sessionID: "s1" })).toEqual({ type: "cancel" })
  }
  for (const type of ["session.revert.staged", "session.revert.committed"]) {
    expect(sessionEventAction(type, { sessionID: "s1" })).toEqual({ type: "revert" })
  }
  expect(sessionEventAction("session.revert.cleared", { sessionID: "s1" })).toEqual({ type: "revert-cleared" })
  for (const type of ["session.execution.succeeded", "session.compaction.ended"]) {
    expect(sessionEventAction(type, { sessionID: "s1" })).toEqual({ type: "schedule" })
  }
  for (const type of [
    "session.execution.failed",
    "session.execution.interrupted",
    "session.compaction.failed",
    "session.idle",
  ]) {
    expect(sessionEventAction(type, { sessionID: "s1" })).toEqual({ type: "ignore" })
  }
  expect(sessionEventAction("session.deleted", { id: "s1" })).toEqual({ type: "deleted" })
  expect(sessionEventAction("session.status", { status: { type: "busy" } })).toEqual({ type: "cancel" })
  expect(sessionEventAction("session.status", { status: { type: "idle" } })).toEqual({ type: "ignore" })
  expect(sessionEventAction("session.status", { status: { type: "waiting" } })).toEqual({ type: "ignore" })
  expect(sessionEventAction("session.unknown", {})).toEqual({ type: "ignore" })
  expect(GHOST_SESSION_EVENTS).toContain("session.status")
  expect(eventSessionID({ sessionId: "s2" })).toBe("s2")
  expect(eventSessionID({ id: "s3" })).toBe("s3")
  expect(eventSessionID(undefined)).toBeUndefined()
})
