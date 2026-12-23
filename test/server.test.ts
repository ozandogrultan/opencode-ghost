import { expect, test } from "bun:test"
import plugin from "../src/index"
import { GhostRpc } from "../src/rpc"

test("Ghost server RPC calls stateless generation with prompt, model, and abort signal", async () => {
  let registered: Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>> | undefined
  const calls: Array<{ prompt: string; model: { providerID: string; id: string; variant?: string } }> = []
  const controller = new AbortController()
  const ctx = {
    rpc: {
      async register(definition: unknown, handlers: typeof registered) {
        expect(definition).toBe(GhostRpc)
        registered = handlers
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
    experimental: {
      generate: {
        async text(input: (typeof calls)[number], options: { signal?: AbortSignal }) {
          calls.push(input)
          expect(options.signal).toBe(controller.signal)
          return { text: "  commit it  " }
        },
      },
    },
  }
  await plugin.setup(ctx as never)
  expect(registered).toBeDefined()

  const result = await registered!.generate(
    { prompt: "Predict next", model: { providerID: "stub", id: "small", variant: "low" } },
    { signal: controller.signal },
  )
  expect(calls).toEqual([{ prompt: "Predict next", model: { providerID: "stub", id: "small", variant: "low" } }])
  expect(result).toEqual({ text: "  commit it  " })
})

test("Ghost server RPC rejects malformed input", async () => {
  let registered: Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>> | undefined
  const ctx = {
    rpc: {
      async register(_definition: unknown, handlers: typeof registered) {
        registered = handlers
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
    experimental: { generate: { async text() { return { text: "unused" } } } },
  }
  await plugin.setup(ctx as never)
  await expect(
    registered!.generate({ prompt: "Predict next", model: { providerID: "stub" } }, { signal: new AbortController().signal }),
  ).rejects.toThrow("Invalid Ghost generate input")
})

test("Ghost server RPC resolvePaths canonicalizes paths and rejects malformed input", async () => {
  let registered: Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>> | undefined
  const ctx = {
    rpc: {
      async register(_definition: unknown, handlers: typeof registered) {
        registered = handlers
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
    experimental: { generate: { async text() { return { text: "unused" } } } },
  }
  await plugin.setup(ctx as never)
  expect(registered?.resolvePaths).toBeDefined()
  const result = await registered!.resolvePaths(
    { paths: ["/tmp/../tmp", " "] },
    { signal: new AbortController().signal },
  )
  expect(result).toEqual({ paths: ["/tmp"], invalid: ["disabledPaths[1]"] })
  await expect(
    registered!.resolvePaths({ paths: "bad" }, { signal: new AbortController().signal }),
  ).rejects.toThrow("Invalid Ghost resolvePaths input")
})
