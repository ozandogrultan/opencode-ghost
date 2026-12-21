import { expect, test } from "bun:test"
import { fallbackReason } from "../src/errors"
import { createFallbacks } from "../src/fallback"
import { resolveOptions } from "../src/options"

const primary = { providerID: "a", modelID: "small" }
const backup = { providerID: "b", modelID: "fast" }
const candidates = [primary, backup]
const noop = () => {}
const allowed = () => true

test("fallback options accept only explicit model IDs in order", () => {
  expect(resolveOptions(undefined).fallbackModels).toEqual([])
  expect(resolveOptions({ fallbackModels: "a/small" }).fallbackModels).toEqual([])
  expect(resolveOptions({ fallbackModels: [null, 4, "bad", " a/small ", "b/fast"] }).fallbackModels).toEqual([primary, backup])
})

test("classifies wrapped OpenCode failures and honors provider delays", () => {
  const provider = (reason: string, extra = {}) => ({ cause: { _tag: "ProviderRequestError", reason, ...extra } })
  expect(fallbackReason(provider("rate_limit", { retryAfterMs: 1200 }), 0)?.ms).toBe(1200)
  expect(fallbackReason(provider("rate_limit"), 0)?.ms).toBe(60_000)
  expect(fallbackReason(provider("authentication"), 0)?.ms).toBe(600_000)
  expect(fallbackReason(provider("overloaded"), 0)?.ms).toBe(30_000)
  expect(fallbackReason({ statusCode: 429, headers: { "Retry-After": "75" } }, 0)?.ms).toBe(75_000)
  expect(fallbackReason({ response: { status: 429, headers: new Headers({ "retry-after": new Date(120_000).toUTCString() }) } }, 1000)?.ms).toBe(119_000)
  expect(fallbackReason({ _tag: "ModelNotFoundError" }, 0)?.ms).toBe(600_000)
  expect(fallbackReason({ _tag: "UnsupportedModelError" }, 0)?.ms).toBe(600_000)
  expect(fallbackReason(provider("content_filter", { status: 403 }), 0)).toBeUndefined()
  expect(fallbackReason(provider("invalid_request"), 0)).toBeUndefined()
  expect(fallbackReason({ status: 404 }, 0)).toBeUndefined()
})

test("cooldowns are scoped, resettable and return to the primary after expiry", async () => {
  let now = 0
  const chain = createFallbacks(() => now)
  let down = true
  const calls: string[] = []
  const run = (location: string) => chain.generate(location, candidates, new AbortController().signal, allowed, async (model) => {
    calls.push(model.providerID)
    if (model === primary && down) throw { status: 429, code: "insufficient_quota" }
    return model.modelID
  }, noop)
  expect(await run("here")).toBe("fast")
  down = false
  now = 899_999
  expect(await run("here")).toBe("fast")
  expect(await run("there")).toBe("small")
  now++
  expect(await run("here")).toBe("small")
  expect(calls).toEqual(["a", "b", "b", "a", "a"])
  down = true
  await run("here")
  chain.clear()
  down = false
  expect(await run("here")).toBe("small")
})

test("snapshot reports location-scoped cooldowns and resetModel clears one", async () => {
  let now = 1000
  const chain = createFallbacks(() => now)
  let fail = true
  const run = () => chain.generate("here", candidates, new AbortController().signal, allowed, async (model) => {
    if (model === primary && fail) throw { status: 429, code: "insufficient_quota" }
    return "ok"
  }, noop)
  await run()
  expect(chain.snapshot("here")).toEqual([{ model: primary, remainingMs: 900_000 }])
  expect(chain.snapshot("there")).toEqual([])
  now = 1001
  expect(chain.snapshot("here")[0]?.remainingMs).toBe(899_999)
  chain.resetModel("there", primary)
  expect(chain.snapshot("here")).toHaveLength(1)
  fail = false
  chain.resetModel("here", primary)
  expect(chain.snapshot("here")).toEqual([])
  now = 905_000
  await run()
  expect(chain.snapshot("here")).toEqual([])
})

test("empty responses and unexpected failures stop the chain", async () => {
  const signal = new AbortController().signal
  let calls = 0
  for (const text of [undefined, "", "NONE"]) {
    expect(await createFallbacks().generate(null, candidates, signal, allowed, async () => { calls++; return text }, noop)).toBe(text)
  }
  await expect(createFallbacks().generate(null, candidates, signal, allowed, async () => {
    calls++
    throw new Error("bad request")
  }, noop)).rejects.toThrow("bad request")
  expect(calls).toBe(4)
})

test("a hung request times out and aborts before fallback; parent cancellation stops both", async () => {
  const parent = new AbortController()
  let first: AbortSignal | undefined
  const chain = createFallbacks(Date.now, 10)
  const result = await chain.generate(null, candidates, parent.signal, allowed, async (model, signal) => {
    if (model === primary) {
      first = signal
      return new Promise<never>(() => {})
    }
    expect(first?.aborted).toBe(true)
    return "done"
  }, noop)
  expect(result).toBe("done")
  let calls = 0
  const pending = chain.generate("other", candidates, parent.signal, allowed, async () => {
    calls++
    return new Promise<never>(() => {})
  }, noop)
  parent.abort()
  expect(await pending).toBeUndefined()
  expect(calls).toBe(1)
})

test("shared deadline and loss of eligibility prevent another attempt", async () => {
  for (const expired of [true, false]) {
    let calls = 0
    const chain = createFallbacks(() => calls * 15000)
    const result = chain.generate(null, candidates, new AbortController().signal, () => expired || calls === 0, async () => {
      calls++
      throw { status: 503 }
    }, noop)
    if (expired) await expect(result).rejects.toThrow("No suggestion model")
    else expect(await result).toBeUndefined()
    expect(calls).toBe(1)
  }
})

test("cooldowns and dedup treat variants as distinct models", async () => {
  const chain = createFallbacks()
  const low = { ...primary, variant: "low" }
  const calls: string[] = []
  const run = () => chain.generate("here", [primary, low, { ...low }], new AbortController().signal, allowed, async (model) => {
    calls.push(model.variant ?? "auto")
    if (!model.variant) throw { status: 429, code: "insufficient_quota" }
    return "ok"
  }, noop)
  expect(await run()).toBe("ok")
  expect(calls).toEqual(["auto", "low"])
  calls.length = 0
  expect(await run()).toBe("ok")
  expect(calls).toEqual(["low"])
  chain.resetModel("here", low)
  expect(chain.snapshot("here").map((s) => s.model.variant)).toEqual([undefined])
})

test("cooldowns key resolved models, including literal IDs, and reset by the resolved model", async () => {
  const chain = createFallbacks(() => 0)
  const literal = { providerID: "v", modelID: "claude", variant: "2025", literalID: "claude@2025" }
  const resolved = { providerID: "v", modelID: "claude@2025" }
  const run = () => chain.generate("here", [literal, resolved], new AbortController().signal, allowed, async () => {
    throw { status: 429, code: "insufficient_quota" }
  }, noop, async () => resolved)
  await expect(run()).rejects.toThrow("No suggestion model available")
  expect(chain.snapshot("here")).toEqual([{ model: resolved, remainingMs: 900_000 }])
  chain.resetModel("here", resolved)
  expect(chain.snapshot("here")).toEqual([])
})

test("resolution consumes the per-attempt budget, skipping generation and moving to the backup", async () => {
  let clock = 0
  const chain = createFallbacks(() => clock, 5000, 15000)
  const ran: string[] = []
  const skips: string[] = []
  const result = await chain.generate("here", [primary, backup], new AbortController().signal, allowed, async (model) => {
    ran.push(model.modelID)
    return model.modelID
  }, (model, reason) => skips.push(model.modelID + ":" + reason), async (candidate) => {
    if (candidate === primary) clock += 5000
    return candidate
  })
  expect(result).toBe("fast")
  expect(ran).toEqual(["fast"])
  expect(skips).toEqual(["small:timeout"])
})

test("not-found cooldowns wait for another model to respond", async () => {
  const missing = { _tag: "ModelNotFoundError" }
  for (const [outcome, cooled] of [["missing", 0], ["ok", 1], ["rate limited", 1], ["fatal", 0]] as const) {
    const chain = createFallbacks()
    let calls = 0
    await chain.generate("here", [primary, backup], new AbortController().signal, allowed, async (model) => {
      calls++
      if (model === primary || outcome === "missing") throw missing
      if (outcome === "rate limited") throw { status: 429 }
      if (outcome === "fatal") throw new Error("bad request")
      return "ok"
    }, noop, undefined, [1, 1]).catch(() => undefined)
    expect(calls).toBe({ missing: 6, ok: 2, "rate limited": 4, fatal: 2 }[outcome])
    expect(chain.snapshot("here")).toHaveLength(cooled)
  }
})

test("startup retries stop on abort and never outlast the total budget", async () => {
  const controller = new AbortController()
  let calls = 0
  const run = async () => {
    calls++
    throw { _tag: "ModelNotFoundError" }
  }
  const pending = createFallbacks().generate("here", [primary], controller.signal, allowed, run, noop, undefined, [10_000])
  await new Promise((done) => setTimeout(done, 5))
  controller.abort()
  expect(await pending).toBeUndefined()
  expect(calls).toBe(1)
  await expect(createFallbacks(Date.now, 5000, 50).generate("here", [primary], new AbortController().signal, allowed, run, noop, undefined, [50]))
    .rejects.toThrow("No suggestion model")
  expect(calls).toBe(2)
})

test("a missing model is retried when another fails transiently during startup", async () => {
  for (const failure of [{ status: 401 }, { status: 503 }]) {
    const chain = createFallbacks()
    const calls: string[] = []
    const result = await chain.generate("here", [primary, backup], new AbortController().signal, allowed, async (model) => {
      calls.push(model.providerID)
      if (model === backup) throw failure
      if (calls.length <= 2) throw { _tag: "ModelNotFoundError" }
      return "ok"
    }, noop, undefined, [1, 1])
    expect(result).toBe("ok")
    expect(calls).toEqual([primary.providerID, backup.providerID, primary.providerID])
    expect(chain.snapshot("here").map(({ model }) => model)).toEqual([backup])
  }
})
