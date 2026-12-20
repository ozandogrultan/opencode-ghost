import { expect, test } from "bun:test"
import { fallbackReason } from "../src/errors"
import { createFallbacks } from "../src/fallback"
import { resolveOptions } from "../src/options"

const primary = { providerID: "a", modelID: "small" }
const backup = { providerID: "b", modelID: "fast" }
const candidates = [primary, { ...primary, variant: "low" }, backup]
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
