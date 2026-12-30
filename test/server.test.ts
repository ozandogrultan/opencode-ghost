import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"
import { GhostRpc } from "../src/rpc"

type RpcContext = {
  signal: AbortSignal
  error(type: string, message: string, data?: unknown): { type: string; message: string; data?: unknown }
}
type Registered = Record<string, (input: unknown, context: RpcContext) => Promise<unknown>>
const rpcContext = (signal: AbortSignal): RpcContext => ({
  signal,
  error: (type, message, data) => ({ type, message, ...(data === undefined ? {} : { data }) }),
})

async function setup(
  options: Record<string, unknown> = {},
  generateText: (options?: { signal?: AbortSignal }) => Promise<{ text: string }> = async () => ({ text: "unused" }),
) {
  let registered: Registered | undefined
  const calls: Array<{ prompt: string; model: { providerID: string; id: string; variant?: string }; requestID?: string }> = []
  const ctx = {
    options,
    rpc: {
      async register(definition: unknown, handlers: Registered) {
        expect(definition).toBe(GhostRpc)
        registered = handlers
        return { dispose: async () => {}, events: { emit: async () => {} } }
      },
    },
    experimental: {
      generate: {
        async text(input: (typeof calls)[number], options: { signal?: AbortSignal }) {
          calls.push(input)
          return generateText(options)
        },
      },
    },
  }
  await plugin.setup(ctx as never)
  expect(registered).toBeDefined()
  return { registered: registered!, calls }
}

test("Ghost server RPC calls stateless generation with prompt, model, directory, and abort signal", async () => {
  let registered: Registered | undefined
  const calls: Array<{ prompt: string; model: { providerID: string; id: string; variant?: string } }> = []
  const controller = new AbortController()
  const ctx = {
    options: {},
    rpc: {
      async register(definition: unknown, handlers: Registered) {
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
  const result = await registered!.generate(
    { prompt: "Predict next", model: { providerID: "stub", id: "small", variant: "low" }, directory: "/project" },
    rpcContext(controller.signal),
  )
  expect(result).toEqual({ text: "  commit it  " })
  expect(calls).toEqual([{ prompt: "Predict next", model: { providerID: "stub", id: "small", variant: "low" } }])
})

test("Ghost server RPC rejects malformed input", async () => {
  const { registered } = await setup()
  await expect(
    registered.generate({ prompt: "Predict next", model: { providerID: "stub" }, directory: "/project" }, rpcContext(new AbortController().signal)),
  ).rejects.toThrow("Invalid Ghost generate input")
  await expect(
    registered.generate({ prompt: "Predict next", model: { providerID: "stub", id: "small" } }, rpcContext(new AbortController().signal)),
  ).rejects.toThrow("Invalid Ghost generate input")
})

test("Ghost server RPC rejects disabled directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-server-"))
  try {
    const disabled = join(root, "secret")
    const sub = join(disabled, "sub")
    mkdirSync(sub, { recursive: true })
    const { registered, calls } = await setup({ disabledPaths: [disabled] })
    await expect(
      registered.generate(
        { prompt: "Predict next", model: { providerID: "stub", id: "small" }, directory: sub },
        rpcContext(new AbortController().signal),
      ),
    ).rejects.toThrow("Suggestions are disabled for this directory.")
    expect(calls).toHaveLength(0)
    const result = await registered.generate(
      { prompt: "Predict next", model: { providerID: "stub", id: "small" }, directory: join(root, "other") },
      rpcContext(new AbortController().signal),
    )
    expect(result).toEqual({ text: "unused" })
    expect(calls).toHaveLength(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("Ghost server RPC resolvePaths canonicalizes paths and directories and rejects malformed input", async () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-server-paths-"))
  try {
    const disabled = join(root, "secret")
    const sub = join(disabled, "sub")
    const sibling = join(root, "secret-copy")
    mkdirSync(sub, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    const { registered } = await setup()
    expect(registered?.resolvePaths).toBeDefined()
    const result = await registered!.resolvePaths(
      { paths: [join(disabled, "..", "secret"), " "], directory: sub },
      rpcContext(new AbortController().signal),
    )
    expect(result).toEqual({
      paths: [realpathSync(disabled)],
      invalid: ["disabledPaths[1]"],
      directory: realpathSync(sub),
      disabled: true,
    })
    const siblingResult = await registered!.resolvePaths(
      { paths: [disabled], directory: sibling },
      rpcContext(new AbortController().signal),
    )
    expect(siblingResult).toEqual({ paths: [realpathSync(disabled)], invalid: [], directory: realpathSync(sibling), disabled: false })
    const blankResult = await registered!.resolvePaths(
      { paths: [disabled], directory: "  " },
      rpcContext(new AbortController().signal),
    )
    expect(blankResult).toEqual({ paths: [realpathSync(disabled)], invalid: [], disabled: true })
    await expect(
      registered!.resolvePaths({ paths: Array.from({ length: 257 }, (_, index) => `/path-${index}`) }, rpcContext(new AbortController().signal)),
    ).rejects.toThrow("Too many Ghost disabledPaths")
    await expect(
      registered!.resolvePaths({ paths: "bad" }, rpcContext(new AbortController().signal)),
    ).rejects.toThrow("Invalid Ghost resolvePaths input")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("Ghost server RPC options returns a snapshot without removed sensitive keys", async () => {
  const { registered } = await setup({
    model: "stub/small",
    acceptKeys: ["tab"],
    idleDelayMs: 0,
    apiKey: "removed-secret",
    endpoint: "https://legacy.invalid",
    internalSessionMarkerDir: "/legacy",
    argHints: {},
  })
  expect(registered?.options).toBeDefined()
  expect(await registered!.options({}, rpcContext(new AbortController().signal))).toEqual({
    options: { model: "stub/small", acceptKeys: ["tab"], idleDelayMs: 0 },
  })
})
test("Ghost server RPC cancel aborts active generation by request ID", async () => {
  let started!: () => void
  const startedPromise = new Promise<void>((resolve) => { started = resolve })
  let seenSignal: AbortSignal | undefined
  const { registered } = await setup({}, async (options) => {
    seenSignal = options?.signal
    started()
    return await new Promise<never>((_resolve, reject) => {
      seenSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  })
  const pending = registered.generate(
    { prompt: "Predict next", model: { providerID: "stub", id: "small" }, directory: "/project", requestID: "req-1" },
    rpcContext(new AbortController().signal),
  )
  await startedPromise
  expect(await registered.cancel({ requestID: "req-1", directory: "/project" }, rpcContext(new AbortController().signal))).toEqual({ cancelled: true })
  expect(seenSignal?.aborted).toBe(true)
  await expect(pending).resolves.toMatchObject({ type: "generation_failed", message: "aborted" })
  expect(await registered.cancel({ requestID: "missing", directory: "/project" }, rpcContext(new AbortController().signal))).toEqual({ cancelled: false })
  await expect(registered.cancel({ requestID: 1, directory: "/project" }, rpcContext(new AbortController().signal))).rejects.toThrow("Invalid Ghost cancel input")
})

test("Ghost server RPC returns declared structured errors for provider failures", async () => {
  const { registered, calls } = await setup({}, async () => {
    throw Object.assign(new Error("blocked by content filter"), {
      _tag: "ProviderRequestError",
      name: "ProviderRequestError",
      reason: "content_filter",
      status: 403,
      retryAfterMs: 1200,
    })
  })
  expect(GhostRpc.methods.generate.errors).toHaveProperty("generation_failed")
  const result = await registered.generate(
    { prompt: "Predict next", model: { providerID: "stub", id: "small" }, directory: "/project" },
    rpcContext(new AbortController().signal),
  )
  expect(result).toEqual({
    type: "generation_failed",
    message: "blocked by content filter",
    data: {
      message: "blocked by content filter",
      tag: "ProviderRequestError",
      name: "ProviderRequestError",
      reason: "content_filter",
      status: 403,
      retryAfterMs: 1200,
    },
  })
  expect(calls).toHaveLength(1)
})
