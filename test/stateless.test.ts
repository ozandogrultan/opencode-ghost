import { describe, expect, test } from "bun:test"
import { SuggestionModelError } from "../src/errors"
import { createMissingModels, generateSuggestion, type GenerateClient, type GenerateOptions } from "../src/stateless"

function fakeClient(impl: GenerateClient["generate"]["text"]): GenerateClient {
  return { generate: { text: impl } }
}

describe("generateSuggestion", () => {
  test("abort and route changes before the request prevent native generation", async () => {
    for (const reason of ["abort", "route", "unchanged"]) {
      const controller = new AbortController()
      let currentSession = "current"
      let requests = 0
      const model = { providerID: "a", modelID: "b" }
      const client = fakeClient(async () => { requests++; return { text: "next" } })
      if (reason === "abort") controller.abort()
      if (reason === "route") currentSession = "other"
      const pending = generateSuggestion(client, "prompt", model, controller.signal, { allowed: () => currentSession === "current" })
      expect(await pending).toBe(reason === "unchanged" ? "next" : undefined)
      expect(requests).toBe(reason === "unchanged" ? 1 : 0)
    }
  })

  test("reports failures but suppresses abort errors", async () => {
    const errors: unknown[] = []
    const client = fakeClient(async () => { throw new Error("unavailable") })
    const controller = new AbortController()
    await generateSuggestion(client, "prompt", { providerID: "a", modelID: "b" }, controller.signal, { onError: (error) => errors.push(error) })
    controller.abort()
    await generateSuggestion(client, "prompt", { providerID: "a", modelID: "b" }, controller.signal, { onError: (error) => errors.push(error) })
    expect(errors).toHaveLength(1)
  })
  test("passes prompt, converts the model ref, and forwards the abort signal", async () => {
    let captured: unknown
    let capturedOptions: unknown
    const client = fakeClient(async (input, options) => {
      captured = input
      capturedOptions = options
      return { text: "run the tests" }
    })
    const controller = new AbortController()

    const result = await generateSuggestion(
      client,
      "User: hi\nAssistant: hello",
      { providerID: "anthropic", modelID: "claude-haiku-4-5" },
      controller.signal,
    )

    expect(result).toBe("run the tests")
    expect(captured).toEqual({
      prompt: "User: hi\nAssistant: hello",
      model: { id: "claude-haiku-4-5", providerID: "anthropic" },
    })
    expect((capturedOptions as { signal?: AbortSignal })?.signal).toBe(controller.signal)
  })

  test("retries a transient model-unavailable error without reporting it", async () => {
    let calls = 0
    const errors: unknown[] = []
    const client = fakeClient(async () => {
      if (++calls < 3) throw Object.assign(new Error("Model unavailable: a/b"), { _tag: "InvalidRequestError" })
      return { text: "next" }
    })
    const result = await generateSuggestion(client, "p", { providerID: "a", modelID: "b" }, new AbortController().signal, { onError: (error) => errors.push(error), retryDelays: [1, 1, 1] })
    expect(result).toBe("next")
    expect(calls).toBe(3)
    expect(errors).toHaveLength(0)
  })

  test("reports model-unavailable once retries are exhausted and never retries other errors", async () => {
    let calls = 0
    const errors: unknown[] = []
    const unavailable = fakeClient(async () => { calls++; throw new Error("Model unavailable: a/b") })
    await generateSuggestion(unavailable, "p", { providerID: "a", modelID: "b" }, new AbortController().signal, { onError: (error) => errors.push(error), retryDelays: [1, 1] })
    expect(calls).toBe(3)
    expect(errors).toHaveLength(1)
    calls = 0
    const other = fakeClient(async () => { calls++; throw new Error("boom") })
    await generateSuggestion(other, "p", { providerID: "a", modelID: "b" }, new AbortController().signal, { retryDelays: [1, 1] })
    expect(calls).toBe(1)
  })

  test("abort or route change during the retry wait stops further attempts", async () => {
    for (const reason of ["abort", "route"]) {
      const controller = new AbortController()
      let current = true
      let calls = 0
      const client = fakeClient(async () => { calls++; throw new Error("Model unavailable: a/b") })
      const pending = generateSuggestion(client, "p", { providerID: "a", modelID: "b" }, controller.signal, { allowed: () => current, retryDelays: [20, 20] })
      await Bun.sleep(5)
      if (reason === "abort") controller.abort()
      else current = false
      expect(await pending).toBeUndefined()
      expect(calls).toBe(1)
    }
  })

  test("never calls native generation when no model is resolved", async () => {
    let captured: unknown
    const client = fakeClient(async (input) => {
      captured = input
      return { text: "ok" }
    })

    await generateSuggestion(client, "transcript", undefined, new AbortController().signal)

    expect(captured).toBeUndefined()
  })

  test("returns undefined when the server returns no text", async () => {
    const client = fakeClient(async () => ({}))
    const result = await generateSuggestion(client, "transcript", { providerID: "a", modelID: "b" }, new AbortController().signal)
    expect(result).toBeUndefined()
  })

  test("swallows errors and returns undefined", async () => {
    const client = fakeClient(async () => {
      throw new Error("model unavailable")
    })
    const result = await generateSuggestion(client, "transcript", { providerID: "a", modelID: "b" }, new AbortController().signal)
    expect(result).toBeUndefined()
  })

  test("preserves an explicit variant", async () => {
    let captured: unknown
    const client = fakeClient(async (input) => { captured = input; return {} })
    await generateSuggestion(client, "prompt", { providerID: "a", modelID: "b", variant: "minimal" }, new AbortController().signal)
    expect(captured).toEqual({ prompt: "prompt", model: { providerID: "a", id: "b", variant: "minimal" } })
  })
  describe("model errors", () => {
    const model = { providerID: "openai", modelID: "nope" }
    const serverError = (tag: string, message: string) => Object.assign(new Error(message), { _tag: tag, name: tag })
    const notFound = () => Object.assign(serverError("ModelNotFoundError", "Model not found: openai/nope"), { providerID: "openai", modelID: "nope" })
    const run = async (client: GenerateClient, options: GenerateOptions = {}, signal = new AbortController().signal) => {
      const errors: unknown[] = []
      const result = await generateSuggestion(client, "p", model, signal, { onError: (error) => errors.push(error), retryDelays: [1, 1, 1], ...options })
      return { result, errors, error: errors[0] as SuggestionModelError }
    }
    const failing = (error: () => Error = notFound) => {
      const calls = { generate: 0, list: 0 }
      const client = fakeClient(async () => { calls.generate++; throw error() })
      const listed = (answer: boolean | undefined) => async () => { calls.list++; return answer }
      return { calls, client, listed }
    }

    test("a startup catalog race recovers on retry without reading the catalog", async () => {
      let calls = 0
      let checks = 0
      const { result, errors } = await run(fakeClient(async () => { if (++calls < 3) throw notFound(); return { text: "next" } }), { listed: async () => { checks++; return false } })
      expect(result).toBe("next")
      expect(calls).toBe(3)
      expect(checks).toBe(0)
      expect(errors).toHaveLength(0)
    })

    test("a model confirmed absent after the retries is not found, with the hint", async () => {
      const { calls, client, listed } = failing()
      const { error } = await run(client, { listed: listed(false) })
      expect(calls).toEqual({ generate: 4, list: 1 })
      expect(error).toBeInstanceOf(SuggestionModelError)
      expect(error.kind).toBe("not-found")
      expect(error.message).toContain("openai/nope was not found")
      expect(error.message).toContain("/suggest model")
    })

    test("a listed or unknown model reports the server error without the hint", async () => {
      for (const listed of [async () => true, async () => undefined, async () => { throw new Error("catalog down") }, undefined]) {
        const { calls, client } = failing()
        const { error } = await run(client, { listed })
        expect(calls.generate).toBe(4)
        expect(error.kind).toBe("unavailable")
        expect(error.message).toBe("Suggestions unavailable for openai/nope: Model not found: openai/nope")
      }
    })

    test("a confirmed-missing model fails immediately on the next turn", async () => {
      const missing = createMissingModels().at("here")
      await run(failing().client, { missing, listed: async () => false })
      const { calls, client, listed } = failing()
      const { error } = await run(client, { missing, listed: listed(false) })
      expect(calls).toEqual({ generate: 1, list: 1 })
      expect(error.kind).toBe("not-found")
      expect(missing.has(model)).toBe(true)
    })

    test("a confirmed-missing model that reappears or is unknown gets the normal backoff", async () => {
      for (const answer of [true, undefined]) {
        const missing = createMissingModels().at("here")
        missing.add(model)
        const { calls, client, listed } = failing()
        const { error } = await run(client, { missing, listed: listed(answer) })
        expect(calls).toEqual({ generate: 4, list: 2 })
        expect(error.kind).toBe("unavailable")
        expect(missing.has(model)).toBe(false)
      }
    })

    test("the missing-model memo is scoped, bounded and clearable", () => {
      const memo = createMissingModels(2)
      memo.at("a").add(model)
      expect(memo.at("b").has(model)).toBe(false)
      memo.at("b").add(model)
      memo.at("c").add(model)
      expect(["a", "b", "c"].map((scope) => memo.at(scope).has(model))).toEqual([false, true, true])
      memo.clear()
      expect(memo.at("c").has(model)).toBe(false)
    })

    test("a provider request failure is not retried and reports the server error", async () => {
      const { calls, client, listed } = failing(() => serverError("ProviderRequestError", "Header 'Authorization' has invalid value"))
      const { error } = await run(client, { listed: listed(false) })
      expect(calls).toEqual({ generate: 1, list: 0 })
      expect(error.kind).toBe("unavailable")
      expect(error.message).toBe("Suggestions unavailable for openai/nope: Header 'Authorization' has invalid value")
    })

    test("a provider error after a model error retries without reading the catalog", async () => {
      const sequence = [notFound, () => serverError("ProviderRequestError", "Header 'Authorization' has invalid value")]
      let calls = 0
      let lists = 0
      const client = fakeClient(async () => { const next = sequence[calls++]; if (next) throw next(); return { text: "next" } })
      const { result, errors } = await run(client, { listed: async () => { lists++; return false } })
      expect(result).toBe("next")
      expect(calls).toBe(3)
      expect(lists).toBe(0)
      expect(errors).toHaveLength(0)
    })

    test("provider errors that outlast the retries report the server error without the hint or a catalog read", async () => {
      let calls = 0
      let lists = 0
      const client = fakeClient(async () => {
        if (calls++ === 0) throw notFound()
        throw serverError("ProviderRequestError", "Header 'Authorization' has invalid value")
      })
      const { error } = await run(client, { listed: async () => { lists++; return false } })
      expect(calls).toBe(4)
      expect(lists).toBe(0)
      expect(error.kind).toBe("unavailable")
      expect(error.message).toBe("Suggestions unavailable for openai/nope: Header 'Authorization' has invalid value")
    })

    test("a successful generation forgets a remembered missing model", async () => {
      const missing = createMissingModels().at("here")
      missing.add(model)
      const { result } = await run(fakeClient(async () => ({ text: "next" })), { missing })
      expect(result).toBe("next")
      expect(missing.has(model)).toBe(false)
    })

    test("abort during the memo fast-path catalog read reports nothing", async () => {
      const controller = new AbortController()
      const missing = createMissingModels().at("here")
      missing.add(model)
      const { calls, client } = failing()
      const { result, errors } = await run(client, { missing, listed: async () => { controller.abort(); return false } }, controller.signal)
      expect(result).toBeUndefined()
      expect(errors).toHaveLength(0)
      expect(calls.generate).toBe(1)
    })

    test("the reported server error is clipped", async () => {
      const { client } = failing(() => serverError("ProviderRequestError", "x".repeat(500)))
      const { error } = await run(client)
      expect(error.message.length).toBeLessThanOrEqual("Suggestions unavailable for openai/nope: ".length + 200)
    })

    test("unsupported models never retry or consult the catalog", async () => {
      const { calls, client, listed } = failing(() => serverError("UnsupportedModelError", "openai/nope is a image model, not a text model"))
      const { error } = await run(client, { listed: listed(true) })
      expect(calls).toEqual({ generate: 1, list: 0 })
      expect(error.kind).toBe("unsupported")
    })

    test("abort or route change during the catalog check reports and remembers nothing", async () => {
      for (const reason of ["abort", "route"]) {
        const controller = new AbortController()
        let current = true
        const missing = createMissingModels().at("here")
        const { calls, client } = failing()
        const { result, errors } = await run(client, {
          missing,
          allowed: () => current,
          listed: async () => {
            if (reason === "abort") controller.abort()
            else current = false
            return false
          },
        }, controller.signal)
        expect(result).toBeUndefined()
        expect(errors).toHaveLength(0)
        expect(calls.generate).toBe(4)
        expect(missing.has(model)).toBe(false)
      }
    })
  })
})

test("missing-model memory is isolated per variant", () => {
  const missing = createMissingModels().at("here")
  missing.add({ providerID: "a", modelID: "b", variant: "low" })
  expect(missing.has({ providerID: "a", modelID: "b", variant: "low" })).toBe(true)
  expect(missing.has({ providerID: "a", modelID: "b", variant: "high" })).toBe(false)
  expect(missing.has({ providerID: "a", modelID: "b" })).toBe(false)
})
