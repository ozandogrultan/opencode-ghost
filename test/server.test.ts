import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/index"
import { GhostRpc } from "../src/rpc"

type Registered = Record<string, (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>>

async function setup(options: Record<string, unknown> = {}, generateText = async () => ({ text: "unused" })) {
  let registered: Registered | undefined
  const calls: Array<{ prompt: string; model: { providerID: string; id: string; variant?: string } }> = []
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
          void options
          return generateText()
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
    { signal: controller.signal },
  )
  expect(result).toEqual({ text: "  commit it  " })
  expect(calls).toEqual([{ prompt: "Predict next", model: { providerID: "stub", id: "small", variant: "low" } }])
})

test("Ghost server RPC rejects malformed input", async () => {
  const { registered } = await setup()
  await expect(
    registered.generate({ prompt: "Predict next", model: { providerID: "stub" }, directory: "/project" }, { signal: new AbortController().signal }),
  ).rejects.toThrow("Invalid Ghost generate input")
  await expect(
    registered.generate({ prompt: "Predict next", model: { providerID: "stub", id: "small" } }, { signal: new AbortController().signal }),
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
        { signal: new AbortController().signal },
      ),
    ).rejects.toThrow("Suggestions are disabled for this directory.")
    expect(calls).toHaveLength(0)
    const result = await registered.generate(
      { prompt: "Predict next", model: { providerID: "stub", id: "small" }, directory: join(root, "other") },
      { signal: new AbortController().signal },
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
      { signal: new AbortController().signal },
    )
    expect(result).toEqual({
      paths: [realpathSync(disabled)],
      invalid: ["disabledPaths[1]"],
      directory: realpathSync(sub),
      disabled: true,
    })
    const siblingResult = await registered!.resolvePaths(
      { paths: [disabled], directory: sibling },
      { signal: new AbortController().signal },
    )
    expect(siblingResult).toEqual({ paths: [realpathSync(disabled)], invalid: [], directory: realpathSync(sibling), disabled: false })
    const blankResult = await registered!.resolvePaths(
      { paths: [disabled], directory: "  " },
      { signal: new AbortController().signal },
    )
    expect(blankResult).toEqual({ paths: [realpathSync(disabled)], invalid: [], disabled: true })
    await expect(
      registered!.resolvePaths({ paths: Array.from({ length: 257 }, (_, index) => `/path-${index}`) }, { signal: new AbortController().signal }),
    ).rejects.toThrow("Too many Ghost disabledPaths")
    await expect(
      registered!.resolvePaths({ paths: "bad" }, { signal: new AbortController().signal }),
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
  expect(await registered!.options({}, { signal: new AbortController().signal })).toEqual({
    options: { model: "stub/small", acceptKeys: ["tab"], idleDelayMs: 0 },
  })
})
