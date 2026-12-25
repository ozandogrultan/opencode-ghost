import { expect, test } from "bun:test"
import { COMPLETION_HISTORY_LIMIT, createSessionLifecycle } from "../src/lifecycle"

test("completion history retains recent IDs and evicts the oldest at the cap", async () => {
  let calls = 0
  const lifecycle = createSessionLifecycle(0, () => true, async () => { calls++ }, () => {})
  for (let i = 0; i <= COMPLETION_HISTORY_LIMIT; i++) lifecycle.succeeded(String(i), "current")
  await Bun.sleep(10)
  expect(calls).toBe(1)
  lifecycle.succeeded("1", "current")
  lifecycle.succeeded(String(COMPLETION_HISTORY_LIMIT), "current")
  await Bun.sleep(10)
  expect(calls).toBe(1)
  lifecycle.succeeded("0", "current")
  await Bun.sleep(10)
  expect(calls).toBe(2)
  lifecycle.dispose()
})

test("completion dedupe includes out-of-order repeats and ignores other sessions", async () => {
  const calls: string[] = []
  const lifecycle = createSessionLifecycle(0, (id) => id === "current", async (id) => { calls.push(id) }, () => {})
  lifecycle.succeeded("a", "other")
  lifecycle.succeeded("a", "current")
  await Bun.sleep(10)
  lifecycle.succeeded("b", "current")
  await Bun.sleep(10)
  lifecycle.succeeded("a", "current")
  await Bun.sleep(10)
  expect(calls).toEqual(["current", "current"])
  lifecycle.dispose()
})

test("finished events coalesce and repeated completion IDs do not generate again", async () => {
  let calls = 0
  const lifecycle = createSessionLifecycle(10, () => true, async () => { calls++ }, () => {})
  try {
    lifecycle.succeeded("first", "session")
    lifecycle.succeeded("second", "session")
    lifecycle.succeeded("second", "session")
    await Bun.sleep(20)
    expect(calls).toBe(1)
    lifecycle.succeeded("first", "session")
    lifecycle.succeeded("second", "session")
    await Bun.sleep(20)
    expect(calls).toBe(1)
  } finally {
    lifecycle.dispose()
  }
})

test("cancel invalidates late responses and new completion aborts old work", async () => {
  const pending: Array<{ signal: AbortSignal; finish: () => void }> = []
  const visible: string[] = []
  const lifecycle = createSessionLifecycle(0, () => true, async (id, signal) => {
    await new Promise<void>((finish) => pending.push({ signal, finish }))
    if (!signal.aborted) visible.push(id)
  }, () => { visible.length = 0 })
  const first = lifecycle.run("session")
  lifecycle.succeeded("new", "session")
  expect(pending[0].signal.aborted).toBe(true)
  pending[0].finish()
  await first
  await Bun.sleep(10)
  lifecycle.cancel("session")
  expect(pending[1].signal.aborted).toBe(true)
  pending[1].finish()
  await Bun.sleep(0)
  expect(visible).toEqual([])
  lifecycle.dispose()
})

test("navigation, disable, start and unload share cancellation for pending and active work", async () => {
  let allowed = true
  let calls = 0
  let signal: AbortSignal | undefined
  let finish: (() => void) | undefined
  const lifecycle = createSessionLifecycle(10, () => allowed, async (_id, current) => {
    calls++
    signal = current
    await new Promise<void>((resolve) => { finish = resolve })
  }, () => {})
  lifecycle.succeeded("pending", "session")
  lifecycle.cancel()
  await Bun.sleep(20)
  expect(calls).toBe(0)
  const active = lifecycle.run("session")
  lifecycle.cancel()
  expect(signal?.aborted).toBe(true)
  finish?.()
  await active
  allowed = false
  await lifecycle.run("session")
  expect(calls).toBe(1)
  allowed = true
  lifecycle.dispose()
  await lifecycle.run("session")
  lifecycle.succeeded("after", "session")
  await Bun.sleep(20)
  expect(calls).toBe(1)
})

test("cancel stops a pending completion and a later completion still generates", async () => {
  let clears = 0
  let calls = 0
  const lifecycle = createSessionLifecycle(0, () => true, async () => { calls++ }, () => { clears++ })
  lifecycle.succeeded("pending", "session")
  lifecycle.cancel("session")
  await Bun.sleep(20)
  expect(calls).toBe(0)
  expect(clears).toBeGreaterThan(0)
  lifecycle.succeeded("next", "session")
  await Bun.sleep(20)
  expect(calls).toBe(1)
  lifecycle.dispose()
})

test("a rejected generate is reported and does not prevent later scheduled runs", async () => {
  let calls = 0
  const errors: string[] = []
  const lifecycle = createSessionLifecycle(0, () => true, async () => {
    calls++
    if (calls === 1) throw new Error("unexpected failure")
  }, () => {}, undefined, (error, id) => errors.push(`${id}:${(error as Error).message}`))
  try {
    lifecycle.succeeded("first", "session")
    await Bun.sleep(10)
    lifecycle.succeeded("second", "session")
    await Bun.sleep(10)
    expect(calls).toBe(2)
    expect(errors).toEqual(["session:unexpected failure"])
  } finally {
    lifecycle.dispose()
  }
})

test("warning is shown only once per load and never after unload", () => {
  let warnings = 0
  const lifecycle = createSessionLifecycle(0, () => true, async () => {}, () => {})
  lifecycle.warn(() => warnings++)
  lifecycle.warn(() => warnings++)
  lifecycle.dispose()
  lifecycle.warn(() => warnings++)
  expect(warnings).toBe(1)
})

test("warning can be re-armed", () => {
  let warnings = 0
  const lifecycle = createSessionLifecycle(0, () => true, async () => {}, () => {})
  lifecycle.warn(() => warnings++)
  lifecycle.resetWarning()
  lifecycle.warn(() => warnings++)
  expect(warnings).toBe(2)
  lifecycle.dispose()
})

test("schedule preserves the debounce and can recover a completion dropped while busy", async () => {
  let idle = false
  const calls: string[] = []
  const lifecycle = createSessionLifecycle(30, () => idle, async (id) => { calls.push(id) }, () => {})
  lifecycle.succeeded("busy-turn", "session")
  await Bun.sleep(45)
  expect(calls).toEqual([])
  idle = true
  lifecycle.schedule("session")
  expect(lifecycle.active("session")).toBe(true)
  await Bun.sleep(10)
  expect(calls).toEqual([])
  await Bun.sleep(30)
  expect(calls).toEqual(["session"])
  lifecycle.dispose()
})

test("completion gates on observation, not idleness, and the run re-checks after the delay", async () => {
  let idle = false
  const calls: string[] = []
  const lifecycle = createSessionLifecycle(10, () => idle, async (id) => { calls.push(id) }, () => {}, (id) => id === "current")
  lifecycle.succeeded("a", "other")
  lifecycle.succeeded("b", "current")
  expect(lifecycle.active()).toBe(true)
  idle = true
  await Bun.sleep(30)
  expect(calls).toEqual(["current"])
  expect(lifecycle.active()).toBe(false)
  lifecycle.dispose()
})

test("forget removes per-session state and completion history", async () => {
  let clears = 0
  const calls: string[] = []
  const lifecycle = createSessionLifecycle(0, () => true, async (id) => { calls.push(id) }, () => { clears++ })
  lifecycle.succeeded("done", "session")
  await Bun.sleep(10)
  expect(calls).toEqual(["session"])
  lifecycle.forget("session")
  expect(lifecycle.active("session")).toBe(false)
  lifecycle.succeeded("done", "session")
  await Bun.sleep(10)
  expect(calls).toEqual(["session", "session"])
  lifecycle.dispose()
  expect(clears).toBeGreaterThan(0)
})
