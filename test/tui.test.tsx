import { expect, spyOn, test } from "bun:test"
import { InternalKeyHandler, KeyEvent, RGBA, ScrollBoxRenderable, TextRenderable, type TextareaRenderable } from "@opentui/core"
import { testRender, type JSX } from "@opentui/solid"
import { createEffect, createRoot, createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { Context } from "@opencode/plugin/tui/context"
import plugin, { createGhostPlugin } from "../src/tui"
import { GHOST_SESSION_EVENTS } from "../src/events"

type Route = { type: "home" } | { type: "session"; sessionID: string } | { type: "plugin"; id: string; name: string }

const stubModel = { providerID: "stub", id: "suggest", variants: [] }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const tick = (ms = 20) => new Promise<void>((done) => setTimeout(done, ms))

function makeClient() {
  const state = {
    modelList: async (): Promise<{ data: unknown[] }> => ({ data: [stubModel] }),
    modelDefault: async (): Promise<{ data: unknown }> => ({ data: stubModel }),
    agentList: async (): Promise<{ data: unknown[] }> => ({ data: [] }),
    generateText: async (): Promise<{ text?: string }> => ({ text: "run the new test suite" }),
    rpcCall: async (_input: unknown): Promise<{ output?: unknown }> => ({ output: {} }),
  }
  const client = {
    generate: { text: (...args: unknown[]) => state.generateText(...(args as [])) },
    model: {
      list: (...args: unknown[]) => state.modelList(...(args as [])),
      default: (...args: unknown[]) => state.modelDefault(...(args as [])),
    },
    agent: { list: (...args: unknown[]) => state.agentList(...(args as [])) },
    rpc: { call: (input: unknown) => state.rpcCall(input) },
  }
  return { client, state }
}

function makeContext(width: number, height: number) {
  const [routeSignal, setRouteSignal] = createSignal<Route>({ type: "session", sessionID: "session-a" })
  const [muted, setMuted] = createSignal(RGBA.fromValues(0.5, 0.5, 0.5, 1))
  let themeReads = 0
  const listeners = new Map<string, Set<(event: any) => void>>()
  const alerts: { title: string; message: string }[] = []
  let dialogRender: (() => JSX.Element) | undefined
  let dialogView: Awaited<ReturnType<typeof testRender>> | undefined
  let dialogOptions: { size?: string; centered?: boolean } = {}
  const toasts: { message: string; variant?: string }[] = []
  const commands = new Map<string, { enabled?: boolean | (() => boolean); run: (input?: string) => unknown }>()
  const layers: { target?: unknown }[] = []
  const location = { directory: "/project" }
  const sessions = new Map<string, { status: "idle" | "running"; messages: { type: string; text: string }[]; location?: { directory: string } }>([
    ["session-a", { status: "idle", messages: [{ type: "user", text: "please add a test" }], location }],
    ["session-b", { status: "idle", messages: [{ type: "user", text: "please add a test" }], location }],
  ])
  const seenTurnEvents = new Set<string>()
  let frameCallback: ((delta: number) => Promise<void>) | undefined
  let frameCallbackRemoved = false
  const slotClaims: unknown[] = []
  let slotUnregistered = 0
  let beforeStoreUpdate: (() => Promise<void>) | undefined
  const { client, state: clientState } = makeClient()

  const context = {
    options: { model: "stub/suggest", idleDelayMs: 5 },
    location,
    client,
    data: {
      on(type: string, handler: (event: any) => void) {
        const set = listeners.get(type) ?? new Set()
        set.add(handler)
        listeners.set(type, set)
        return () => set.delete(handler)
      },
      session: {
        status: (sessionID: string) => sessions.get(sessionID)?.status ?? "idle",
        get: (sessionID: string) => sessions.get(sessionID),
        message: {
          sync: async () => {},
          list: (sessionID: string) => sessions.get(sessionID)?.messages ?? [],
        },
      },
      location: { default: () => location },
    },
    keymap: {
      layer: (factory: () => { target?: () => unknown; commands?: { id?: string; enabled?: boolean | (() => boolean); run: (input?: string) => unknown }[] }) => {
        createEffect(() => {
          const layer = factory()
          layers.push(layer)
          if (layer.target && !layer.target()) return
          for (const command of layer.commands ?? []) if (command.id) commands.set(command.id, command)
        })
      },
      mode: { current: () => "base" },
      shortcuts: () => [],
    },
    renderer: {
      keyInput: new InternalKeyHandler(),
      hasSelection: false,
      currentFocusedEditor: undefined,
      setFrameCallback: (callback: (delta: number) => Promise<void>) => { frameCallback = callback },
      removeFrameCallback: (callback: (delta: number) => Promise<void>) => { if (callback === frameCallback) frameCallbackRemoved = true },
    },
    theme: { text: { base: RGBA.fromValues(1, 1, 1, 1), get muted() { themeReads++; return muted() } } },
    storage: {
      store: (_key: string, { initial }: { initial: object }) => {
        const [store, setStore] = createStore(initial)
        return [store, async (mutation: (draft: typeof initial) => void) => {
          await beforeStoreUpdate?.()
          setStore(produce(mutation))
        }] as const
      },
    },
    ui: {
      toast: { show: (input: { message: string; variant?: string }) => { toasts.push(input) } },
      dialog: {
        alert: async (input: { title: string; message: string }) => { alerts.push(input) },
        set: (options: typeof dialogOptions) => { dialogOptions = options },
        show: (render: () => JSX.Element) => { dialogRender = render },
        clear: () => { dialogView?.renderer.destroy(); dialogView = undefined },
      },
      router: { current: () => routeSignal() },
      slot: (claim: unknown) => { slotClaims.push(claim); return () => { slotUnregistered++ } },
    },
  }

  return {
    context: context as unknown as Context,
    setRoute: setRouteSignal,
    emit: (type: string, event: unknown) => { for (const handler of [...(listeners.get(type) ?? [])]) handler(event) },
    emitTurn: (type: string, event: unknown) => {
      const sessionID = (event as { data?: { sessionID?: string } } | undefined)?.data?.sessionID
      const id = (event as { id?: unknown } | undefined)?.id
      const key = `${sessionID ?? ""}\n${String(id)}`
      if (sessionID && !seenTurnEvents.has(key)) {
        seenTurnEvents.add(key)
        const session = sessions.get(sessionID)
        if (session) session.messages = [...session.messages, { type: "user", text: `turn ${String(id)}` }]
      }
      for (const handler of [...(listeners.get(type) ?? [])]) handler(event)
    },
    lastAlert: () => alerts.at(-1),
    dispatchSuggest: async (input?: string) => {
      await commands.get("ghost.suggest")!.run(input)
      if (!dialogRender) return
      const render = dialogRender
      dialogRender = undefined
      dialogView?.renderer.destroy()
      dialogView = await testRender(() => (
        <box width="100%" height="100%" alignItems="center" justifyContent="center">
          <box width="90%" maxWidth={80}>{render()}</box>
        </box>
      ), { width, height })
      await dialogView.renderOnce()
      const body = dialogView.renderer.root.findDescendantById("ghost-diagnostics-body")
      if (body instanceof TextRenderable) alerts.push({ title: "Ghost — diagnostics", message: body.plainText })
    },
    dialog: { get view() { return dialogView }, get options() { return dialogOptions } },
    closeDialog: () => context.ui.dialog.clear(),
    clientState,
    commands,
    layers,
    sessions,
    setBeforeStoreUpdate: (fn: (() => Promise<void>) | undefined) => { beforeStoreUpdate = fn },
    messages: context.data.session.message,
    toasts,
    setMuted,
    themeReads: () => themeReads,
    frame: { get callback() { return frameCallback }, get removed() { return frameCallbackRemoved } },
    slots: { claims: slotClaims, get unregistered() { return slotUnregistered } },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  }
}

function boot(width = 100, height = 40, ghost = plugin, options: Record<string, unknown> = {}) {
  const harness = makeContext(width, height)
  Object.assign(harness.context.options, options)
  let cleanup: (() => void) | undefined
  let disposeRoot!: () => void
  createRoot((dispose) => {
    disposeRoot = dispose
    const result = ghost.setup(harness.context)
    cleanup = typeof result === "function" ? result : undefined
  })
  return { ...harness, unloadPlugin: () => cleanup?.(), unload: () => { harness.closeDialog(); cleanup?.(); disposeRoot() } }
}

test("invalid disabledPaths are reported", () => {
  const harness = boot(100, 40, plugin, { disabledPaths: [" ", 4] })
  try {
    expect(harness.toasts.map((toast) => toast.message)).toEqual(["Invalid disabledPaths ignored: disabledPaths[0], 4"])
  } finally {
    harness.unload()
  }
})

test("invalid fallbackModels are reported without preventing suggestions", async () => {
  const harness = boot(100, 40, plugin, { fallbackModels: ["bad", "stub/suggest", "backup/fast"] })
  try {
    expect(harness.toasts.map((toast) => toast.message)).toEqual(["Invalid fallbackModels ignored: bad"])
    harness.emitTurn("session.execution.succeeded", { id: "invalid-fallback", data: { sessionID: "session-a" } })
    await tick(40)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("ok stub/suggest")
  } finally {
    harness.unload()
  }
})

test("quota failure switches providers quietly, logs the switch and skips the primary next turn", async () => {
  const harness = boot(100, 40, plugin, { fallbackModels: ["stub/suggest", " backup/fast ", "backup/fast"] })
  const calls: string[] = []
  try {
    harness.clientState.generateText = async (...args: unknown[]) => {
      const { model } = args[0] as { model: { providerID: string; id: string } }
      calls.push(model.providerID + "/" + model.id)
      if (model.providerID === "stub") throw { status: 429, error: { code: "insufficient_quota" } }
      return { text: "run the new test suite" }
    }
    for (const id of ["quota-1", "quota-2"]) {
      harness.emitTurn("session.execution.succeeded", { id, data: { sessionID: "session-a" } })
      await tick(40)
    }
    expect(calls).toEqual(["stub/suggest", "backup/fast", "backup/fast"])
    expect(harness.toasts).toHaveLength(0)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("ok backup/fast")
    expect(harness.lastAlert()?.message).toContain("stub/suggest: quota")
    expect(harness.lastAlert()?.message).toContain("fallbacks stub/suggest -> backup/fast")
    expect(harness.lastAlert()?.message).toMatch(/cooling stub\/suggest 1[45]m/)
  } finally {
    harness.unload()
  }
})

test("/suggest reset clears cooldowns so the primary is tried again", async () => {
  const harness = boot(100, 40, plugin, { fallbackModels: ["backup/fast"] })
  const calls: string[] = []
  let quota = true
  try {
    harness.clientState.generateText = async (...args: unknown[]) => {
      const { model } = args[0] as { model: { providerID: string; id: string } }
      calls.push(model.providerID + "/" + model.id)
      if (model.providerID === "stub" && quota) throw { status: 429, error: { code: "insufficient_quota" } }
      return { text: "run the new test suite" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "reset-1", data: { sessionID: "session-a" } })
    await tick(40)
    expect(calls).toEqual(["stub/suggest", "backup/fast"])
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toMatch(/cooling stub\/suggest/)
    await harness.dispatchSuggest("reset")
    expect(harness.toasts.at(-1)?.message).toBe("Suggestion retry state reset")
    quota = false
    harness.emitTurn("session.execution.succeeded", { id: "reset-2", data: { sessionID: "session-a" } })
    await tick(40)
    expect(calls).toEqual(["stub/suggest", "backup/fast", "stub/suggest"])
  } finally {
    harness.unload()
  }
})

test("/suggest doctor checks primary and fallbacks with a minimal prompt", async () => {
  const harness = boot(100, 40, plugin, { fallbackModels: ["backup/fast"] })
  try {
    const prompts: { prompt: string; model: { providerID: string; id: string } }[] = []
    harness.clientState.generateText = async (...args: unknown[]) => {
      prompts.push(args[0] as (typeof prompts)[number])
      return { text: "OK" }
    }
    await harness.dispatchSuggest("doctor")
    expect(prompts.map((item) => item.model.providerID + "/" + item.model.id)).toEqual(["stub/suggest", "backup/fast"])
    expect(prompts.every((item) => item.prompt === "Reply with OK.")).toBe(true)
    expect(harness.toasts.some((toast) => toast.message === "Checking suggestion models...")).toBe(true)
    const body = harness.lastAlert()?.message ?? ""
    expect(body).toContain("Minimal check; no conversation transcript is sent.")
    expect(body).toContain("stub/suggest (primary): ok")
    expect(body).toContain("backup/fast (fallback): ok")
  } finally {
    harness.unload()
  }
})

test("/suggest doctor reports failed models", async () => {
  const harness = boot(100, 40, plugin, { fallbackModels: ["backup/fast"] })
  try {
    harness.clientState.generateText = async (...args: unknown[]) => {
      const { model } = args[0] as { model: { providerID: string } }
      if (model.providerID === "stub") throw Object.assign(new Error("quota exhausted"), { status: 429 })
      return { text: "OK" }
    }
    await harness.dispatchSuggest("doctor")
    const body = harness.lastAlert()?.message ?? ""
    expect(body).toContain("stub/suggest (primary): failed — quota exhausted")
    expect(body).toContain("backup/fast (fallback): ok")
  } finally {
    harness.unload()
  }
})

test("disabledPaths block suggestions for that directory", async () => {
  const harness = boot(100, 40, plugin, { disabledPaths: ["/project"] })
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "should not run" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "disabled-path-1", data: { sessionID: "session-a" } })
    await tick(40)
    expect(calls).toBe(0)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("No generation attempts recorded yet.")
  } finally {
    harness.unload()
  }
})

test("disabledPaths use the session location, allow siblings and block doctor/acceptance", async () => {
  const harness = boot(100, 40, plugin, { disabledPaths: ["/project/secret"] })
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "run the new test suite" }
    }
    harness.sessions.get("session-a")!.location = { directory: "/project/secret-copy" }
    harness.emitTurn("session.execution.succeeded", { id: "sibling-1", data: { sessionID: "session-a" } })
    await tick(40)
    expect(calls).toBe(1)
    harness.sessions.get("session-a")!.location = { directory: "/project/secret/sub" }
    const accept = harness.commands.get("ghost.accept.tab")!.enabled as () => boolean
    expect(accept()).toBe(false)
    await harness.dispatchSuggest("doctor")
    expect(calls).toBe(1)
    expect(harness.lastAlert()?.message).toBe("Suggestions are disabled for this directory.")
  } finally {
    harness.unload()
  }
})

test("disabledPaths fail closed when the session location is unknown", async () => {
  const harness = boot(100, 40, plugin, { disabledPaths: ["/project"] })
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "should not run" }
    }
    harness.sessions.get("session-a")!.location = undefined
    harness.emitTurn("session.execution.succeeded", { id: "unknown-location-1", data: { sessionID: "session-a" } })
    await tick(40)
    expect(calls).toBe(0)
    await harness.dispatchSuggest("doctor")
    expect(harness.lastAlert()?.message).toBe("Suggestions are disabled for this directory.")
  } finally {
    harness.unload()
  }
})

test("frame synchronization errors are recorded instead of becoming unhandled", async () => {
  const harness = boot(100, 40)
  try {
    harness.emitTurn("session.execution.succeeded", { id: "frame-error-1", data: { sessionID: "session-a" } })
    await tick(40)
    const router = harness.context.ui.router as unknown as { current: () => Route }
    const original = router.current
    let fail = true
    router.current = () => {
      if (fail) {
        fail = false
        throw new Error("bad renderer tree")
      }
      return original()
    }
    await harness.frame.callback!(0)
    router.current = original
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("display sync: bad renderer tree")
  } finally {
    harness.unload()
  }
})

test("/suggest reset aborts an in-flight doctor check", async () => {
  const harness = boot(100, 40, plugin, { fallbackModels: ["backup/fast"] })
  let signal: AbortSignal | undefined
  let finish: ((value: { text: string }) => void) | undefined
  try {
    harness.clientState.generateText = async (...args: unknown[]) => {
      signal = (args[1] as { signal?: AbortSignal } | undefined)?.signal
      return new Promise<{ text: string }>((resolve) => { finish = resolve })
    }
    const check = harness.dispatchSuggest("doctor")
    for (let index = 0; index < 20 && !signal; index++) await tick(5)
    expect(signal).toBeDefined()
    await harness.dispatchSuggest("reset")
    expect(signal?.aborted).toBe(true)
    finish?.({ text: "OK" })
    await check
    expect(harness.lastAlert()).toBeUndefined()
  } finally {
    harness.unload()
  }
})

test("no default uses the configured backup; exhaustion emits one warning", async () => {
  const harness = boot(100, 40, plugin, { model: undefined, fallbackModels: ["backup/fast", "backup/fast"] })
  try {
    harness.clientState.modelList = async () => ({ data: [] })
    let calls = 0
    harness.clientState.generateText = async () => {
      calls++
      throw { _tag: "ProviderRequestError", reason: "authentication" }
    }
    for (const id of ["missing-1", "missing-2"]) {
      harness.emitTurn("session.execution.succeeded", { id, data: { sessionID: "session-a" } })
      await tick(40)
    }
    expect(calls).toBe(1)
    expect(harness.toasts).toHaveLength(1)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("backup/fast: access denied")
  } finally {
    harness.unload()
  }
})

function providersStarting(harness: ReturnType<typeof boot>, failures: number) {
  const calls: string[] = []
  harness.clientState.generateText = async (...args: unknown[]) => {
    const { model } = args[0] as { model: { providerID: string; id: string } }
    calls.push(model.providerID + "/" + model.id)
    if (calls.length <= failures) throw { _tag: "ModelNotFoundError", message: `Model not found: ${calls.at(-1)}` }
    return { text: "run the new test suite" }
  }
  return calls
}

const startupModels = { fallbackModels: ["backup/one", "backup/two", "backup/three"] }

test("the same turn recovers when every model is briefly not found during startup", async () => {
  const harness = boot(100, 40, createGhostPlugin([1, 1]), startupModels)
  try {
    providersStarting(harness, 4)
    harness.emitTurn("session.execution.succeeded", { id: "startup-same", data: { sessionID: "session-a" } })
    await tick(80)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("the next turn is not silenced after every model was not found during startup", async () => {
  const harness = boot(100, 40, createGhostPlugin([]), startupModels)
  try {
    const calls = providersStarting(harness, 4)
    harness.emitTurn("session.execution.succeeded", { id: "startup-first", data: { sessionID: "session-a" } })
    await tick(80)
    expect(calls).toEqual(["stub/suggest", "backup/one", "backup/two", "backup/three"])
    harness.emitTurn("session.execution.succeeded", { id: "startup-next", data: { sessionID: "session-a" } })
    await tick(80)
    expect(calls.slice(4)).toEqual(["stub/suggest"])
  } finally {
    harness.unload()
  }
})
test("a retry pause stops when the session is disabled or the route changes", async () => {
  for (const change of ["disabled", "route"] as const) {
    const harness = boot(100, 40, createGhostPlugin([60]), { ...startupModels, disabledPaths: ["/private-project"] })
    try {
      const calls = providersStarting(harness, 4)
      harness.emitTurn("session.execution.succeeded", { id: `pause-${change}`, data: { sessionID: "session-a" } })
      await tick(35)
      expect(calls).toHaveLength(4)
      if (change === "disabled") harness.sessions.get("session-a")!.location = { directory: "/private-project" }
      else harness.setRoute({ type: "session", sessionID: "session-b" })
      await tick(100)
      expect(calls).toHaveLength(4)
    } finally {
      harness.unload()
    }
  }
})
test("a stalled primary lookup uses the configured model as written", async () => {
  for (const [spec, variant] of [["stub/suggest", undefined], ["stub/suggest@high", "high"]] as const) {
    const harness = boot(100, 40, createGhostPlugin([], 20), { model: spec })
    const requests: unknown[] = []
    try {
      harness.clientState.modelList = () => new Promise(() => {})
      harness.clientState.generateText = async (...args: unknown[]) => {
        requests.push((args[0] as { model: unknown }).model)
        return { text: "run the new test suite" }
      }
      harness.emitTurn("session.execution.succeeded", { id: `stalled-${spec}`, data: { sessionID: "session-a" } })
      await tick(80)
      expect(requests).toEqual([{ providerID: "stub", id: "suggest", ...(variant ? { variant } : {}) }])
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).toContain("suggestion retained")
      expect(harness.lastAlert()?.message).toContain("primary model lookup timed out")
    } finally {
      harness.unload()
    }
  }
})

test("a stalled default-model lookup moves to the backup, or reports the timeout without one", async () => {
  for (const fallbackModels of [["backup/fast"], []]) {
    const harness = boot(100, 40, createGhostPlugin([], 20), { model: undefined, fallbackModels })
    const calls: string[] = []
    try {
      harness.clientState.agentList = () => new Promise(() => {})
      harness.clientState.generateText = async (...args: unknown[]) => {
        calls.push((args[0] as { model: { providerID: string } }).model.providerID)
        return { text: "run the new test suite" }
      }
      harness.emitTurn("session.execution.succeeded", { id: `stalled-default-${fallbackModels.length}`, data: { sessionID: "session-a" } })
      await tick(80)
      expect(calls).toEqual(fallbackModels.length ? ["backup"] : [])
      expect(harness.toasts).toHaveLength(fallbackModels.length ? 0 : 1)
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).toContain("timed out")
    } finally {
      harness.unload()
    }
  }
})
test("a succeeded turn produces a suggestion via the stubbed generation client", async () => {
  const harness = boot()
  try {
    harness.emitTurn("session.execution.succeeded", { id: "evt-1", data: { sessionID: "session-a" } })
    await tick(40)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("aborting during sync, model resolution or generation logs cancellation and leaves no suggestion", async () => {
  for (const stage of ["sync", "sync-error", "resolution", "resolution-error", "generation"] as const) {
    const harness = boot()
    try {
      const gate = deferred<void>()
      if (stage === "sync" || stage === "sync-error") harness.messages.sync = async () => { await gate.promise; if (stage === "sync-error") throw new Error("cancelled sync") }
      else if (stage === "resolution" || stage === "resolution-error") harness.clientState.modelList = async () => { await gate.promise; if (stage === "resolution-error") throw new Error("cancelled resolution"); return { data: [stubModel] } }
      else harness.clientState.generateText = async () => { await gate.promise; return { text: "run the new test suite" } }
      harness.emitTurn("session.execution.succeeded", { id: `evt-${stage}`, data: { sessionID: "session-a" } })
      await tick(30)
      harness.emit("session.execution.started", { data: { sessionID: "session-a" } })
      gate.resolve()
      await tick(30)
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).toContain("suggestion none")
      expect(harness.lastAlert()?.message).toContain("aborted")
      expect(harness.lastAlert()?.message).toMatch(/sync \d+ms/)
      if (stage.startsWith("resolution") || stage === "generation") expect(harness.lastAlert()?.message).toMatch(/model \d+ms/)
      if (stage === "generation") expect(harness.lastAlert()?.message).toMatch(/generation \d+ms/)
      expect(harness.toasts).toHaveLength(0)
    } finally {
      harness.unload()
    }
  }
})

test("execution start cancels a pending generation only for the current session", async () => {
  for (const [startedSessionID, expectSuggestion] of [["session-a", false], ["session-b", true]] as const) {
    const harness = boot()
    try {
      const gate = deferred<void>()
      harness.clientState.generateText = async () => { await gate.promise; return { text: "run the new test suite" } }
      harness.emitTurn("session.execution.succeeded", { id: `evt-${startedSessionID}`, data: { sessionID: "session-a" } })
      await tick(30)
      harness.emit("session.execution.started", { data: { sessionID: startedSessionID } })
      gate.resolve()
      await tick(30)
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).toContain(expectSuggestion ? "suggestion retained" : "suggestion none")
    } finally {
      harness.unload()
    }
  }
})

test("switching the active session discards the previous suggestion", async () => {
  const harness = boot()
  try {
    harness.emitTurn("session.execution.succeeded", { id: "evt-1", data: { sessionID: "session-a" } })
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
    harness.setRoute({ type: "session", sessionID: "session-b" })
    await tick(1)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")
    harness.setRoute({ type: "session", sessionID: "session-a" })
    await tick(1)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")
  } finally {
    harness.unload()
  }
})

test("a background session completion makes no suggestion while another session is focused", async () => {
  const harness = boot()
  let calls = 0
  try {
    harness.clientState.generateText = async () => { calls++; return { text: "run the new test suite" } }
    harness.emitTurn("session.execution.succeeded", { id: "bg-1", data: { sessionID: "session-b" } })
    await tick(30)
    expect(calls).toBe(0)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")
    harness.setRoute({ type: "session", sessionID: "session-b" })
    await tick(30)
    expect(calls).toBe(0)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")
  } finally {
    harness.unload()
  }
})

test("revert clears and blocks suggestions until the revert is cleared", async () => {
  const harness = boot()
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "run the new test suite" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "revert-1", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(1)
    harness.emit("session.revert.staged", { id: "revert-stage", data: { sessionID: "session-a", revert: { messageID: "a1" } } })
    await tick(1)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")

    harness.emitTurn("session.execution.succeeded", { id: "revert-2", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(1)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")

    harness.emit("session.revert.cleared", { id: "revert-clear", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(2)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("a new execution resumes suggestions after a staged revert", async () => {
  const harness = boot()
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "run the new test suite" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "revert-new-1", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(1)
    harness.emit("session.revert.staged", { id: "revert-new-stage", data: { sessionID: "session-a", revert: { messageID: "a1" } } })
    await tick(1)
    harness.emit("session.execution.started", { id: "revert-new-started", data: { sessionID: "session-a" } })
    harness.emitTurn("session.execution.succeeded", { id: "revert-new-2", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(2)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("/suggest toggle disables and clears the suggestion, then re-enabling generates again", async () => {
  const harness = boot()
  try {
    harness.emitTurn("session.execution.succeeded", { id: "evt-1", data: { sessionID: "session-a" } })
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")

    await harness.dispatchSuggest(undefined)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")

    await harness.dispatchSuggest(undefined)
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("/suggest model override clears a retained suggestion", async () => {
  const harness = boot()
  try {
    harness.emitTurn("session.execution.succeeded", { id: "evt-1", data: { sessionID: "session-a" } })
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")

    await harness.dispatchSuggest("model other/model")
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")
  } finally {
    harness.unload()
  }
})

test("unload removes event listeners, the frame callback and the composer slot", () => {
  const harness = boot()
  expect(harness.listenerCount("session.execution.succeeded")).toBe(1)
  expect(harness.listenerCount("session.execution.started")).toBe(1)
  expect(harness.frame.callback).toBeDefined()
  expect(harness.slots.claims).toHaveLength(1)
  harness.unload()
  expect(harness.listenerCount("session.execution.succeeded")).toBe(0)
  expect(harness.listenerCount("session.execution.started")).toBe(0)
  expect(harness.frame.removed).toBe(true)
  expect(harness.slots.unregistered).toBe(1)
})

test("plugin unload disposes the theme memo without disposing its host owner", () => {
  const harness = boot()
  try {
    harness.setMuted(RGBA.fromValues(0.4, 0.4, 0.4, 1))
    harness.unloadPlugin()
    const reads = harness.themeReads()
    harness.setMuted(RGBA.fromValues(0.3, 0.3, 0.3, 1))
    expect(harness.themeReads()).toBe(reads)
  } finally {
    harness.unload()
  }
})

test("sync failures warn separately without consuming the model warning", async () => {
  const harness = boot()
  try {
    harness.messages.sync = async () => { throw new Error("offline") }
    for (const id of ["sync-1", "sync-2"]) {
      harness.emitTurn("session.execution.succeeded", { id, data: { sessionID: "session-a" } })
      await tick(30)
    }
    expect(harness.toasts).toHaveLength(1)
    expect(harness.toasts[0]?.message).toContain("sync")
    expect(harness.toasts[0]?.message).not.toContain("/suggest model")
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("offline")
    expect(harness.lastAlert()?.message).toMatch(/sync \d+ms/)
    harness.messages.sync = async () => {}
    harness.clientState.generateText = async () => { throw new Error("unsupported model") }
    harness.emitTurn("session.execution.succeeded", { id: "model-1", data: { sessionID: "session-a" } })
    await tick(30)
    expect(harness.toasts).toHaveLength(2)
    expect(harness.toasts[1]?.message).toContain("/suggest model")
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toMatch(/generation \d+ms/)
  } finally {
    harness.unload()
  }
})

test("generation logs separate stage durations and sends the configured soft budget", async () => {
  let clock = 1000
  const now = spyOn(Date, "now").mockImplementation(() => clock)
  const harness = boot()
  let prompt = ""
  try {
    harness.messages.sync = async () => { clock += 11 }
    harness.clientState.modelList = async () => { clock += 22; return { data: [stubModel] } }
    harness.context.client.generate.text = async (input) => { prompt = input.prompt; clock += 33; return { text: "run the new test suite" } }
    harness.emitTurn("session.execution.succeeded", { id: "timed", data: { sessionID: "session-a" } })
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("ok stub/suggest 66ms")
    expect(harness.lastAlert()?.message).toContain("sync 11ms, model 22ms, generation 33ms")
    expect(prompt).toContain("at most 120 characters")
  } finally {
    harness.unload()
    now.mockRestore()
  }
})

test("diagnostics use a centered bounded dialog with focused keyboard scrolling and resize support", async () => {
  const harness = boot(80, 24)
  try {
    for (let i = 0; i < 20; i++) {
      harness.emitTurn("session.execution.succeeded", { id: `log-${i}`, data: { sessionID: "session-a" } })
      await tick(10)
    }
    await harness.dispatchSuggest("log")
    expect(harness.dialog.options).toEqual({ size: "large", centered: true })
    const view = harness.dialog.view!
    expect(view).toBeDefined()
    const modal = view.renderer.root.findDescendantById("ghost-diagnostics")!
    const scroll = view.renderer.root.findDescendantById("ghost-diagnostics-scroll") as ScrollBoxRenderable
    expect(scroll).toBeInstanceOf(ScrollBoxRenderable)
    expect(scroll.focused).toBe(true)
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.height)
    expect(modal.y).toBeGreaterThan(0)
    expect(modal.y + modal.height).toBeLessThan(24)
    expect(Math.abs(modal.y - (24 - modal.height) / 2)).toBeLessThanOrEqual(1)
    const before = scroll.scrollTop
    await view.mockInput.pressKeys(["\u001b[6~"])
    await view.renderOnce()
    expect(scroll.scrollTop).toBeGreaterThan(before)
    expect(view.captureCharFrame()).toContain("Ghost — diagnostics")
    const afterKeyboard = scroll.scrollTop
    await view.mockMouse.scroll(scroll.x + 1, scroll.y + 1, "down")
    await view.renderOnce()
    expect(scroll.scrollTop).toBeGreaterThan(afterKeyboard)
    view.resize(40, 12)
    await view.renderOnce()
    expect(scroll.height).toBeLessThanOrEqual(4)
    expect(modal.x).toBeGreaterThanOrEqual(0)
    expect(modal.x + modal.width).toBeLessThanOrEqual(40)
    expect(modal.y).toBeGreaterThanOrEqual(0)
    expect(modal.y + modal.height).toBeLessThanOrEqual(12)
    expect(view.captureCharFrame()).toContain("Ghost — diagnostics")
  } finally {
    harness.unload()
  }
})

test("mid-flight session eligibility loss cancels and logs aborted instead of empty or echo", async () => {
  for (const reply of ["run the new test suite", "NONE", "please add a test"] as const) {
    const harness = boot()
    try {
      harness.clientState.generateText = async () => {
        harness.sessions.get("session-a")!.status = "running"
        return { text: reply }
      }
      harness.emitTurn("session.execution.succeeded", { id: `ineligible-${reply}`, data: { sessionID: "session-a" } })
      await tick(30)
      await harness.dispatchSuggest("log")
      const log = harness.lastAlert()?.message ?? ""
      expect(log).toContain("aborted")
      expect(log).not.toContain("empty")
      expect(log).not.toContain("echo")
    } finally {
      harness.unload()
    }
  }
})

test("overlong replies keep whole sentences or are skipped and logged", async () => {
  for (const [reply, shown] of [
    ["Run the tests. Then open the pull request.", true],
    ["run the tests and then open the pull request", false],
  ] as const) {
    const harness = boot(100, 40, plugin, { maxChars: 20 })
    try {
      harness.clientState.generateText = async () => ({ text: reply })
      harness.emitTurn("session.execution.succeeded", { id: `overlong-${shown}`, data: { sessionID: "session-a" } })
      await tick(30)
      await harness.dispatchSuggest("log")
      const log = harness.lastAlert()?.message ?? ""
      expect(log).toContain(shown ? "retained (14 chars)" : "suggestion none")
      expect(log.includes(`too long stub/suggest`)).toBe(!shown)
    } finally {
      harness.unload()
    }
  }
})

test("overlong refusals are logged as empty before and after shortening", async () => {
  for (const reply of ["None. The conversation is complete.", "*None.*The conversation is complete."]) {
    const harness = boot(100, 40, plugin, { maxChars: 20 })
    try {
      harness.clientState.generateText = async () => ({ text: reply })
      harness.emitTurn("session.execution.succeeded", { id: reply, data: { sessionID: "session-a" } })
      await tick(30)
      await harness.dispatchSuggest("log")
      const log = harness.lastAlert()?.message ?? ""
      expect(log).toContain("suggestion none")
      expect(log).toContain("empty stub/suggest")
    } finally {
      harness.unload()
    }
  }
})

test("NONE replies omit char count on empty diagnostics while whitespace replies retain it", async () => {
  const harness = boot()
  try {
    harness.clientState.generateText = async () => ({ text: "NONE" })
    harness.emitTurn("session.execution.succeeded", { id: "none-1", data: { sessionID: "session-a" } })
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("empty stub/suggest")
    expect(harness.lastAlert()?.message).not.toContain("4 chars")

    harness.clientState.generateText = async () => ({ text: "   " })
    harness.emitTurn("session.execution.succeeded", { id: "ws-1", data: { sessionID: "session-a" } })
    await tick(30)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("3 chars")
  } finally {
    harness.unload()
  }
})

test("cancels generation queued while updateState is awaiting during toggle or model change", async () => {
  for (const cmd of [undefined, "model other/model"] as const) {
    const harness = boot()
    try {
      harness.setBeforeStoreUpdate(async () => {
        harness.emitTurn("session.execution.succeeded", { id: `during-${cmd ?? "toggle"}`, data: { sessionID: "session-a" } })
      })
      await harness.dispatchSuggest(cmd)
      harness.setBeforeStoreUpdate(undefined)
      await tick(30)
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).toContain("suggestion none")
    } finally {
      harness.unload()
    }
  }
})

test("a quick double toggle flips twice and toasts the values actually written", async () => {
  for (const cmd of [undefined, "debug"] as const) {
    const harness = boot()
    try {
      harness.setBeforeStoreUpdate(async () => { await tick(10) })
      await Promise.all([harness.dispatchSuggest(cmd), harness.dispatchSuggest(cmd)])
      harness.setBeforeStoreUpdate(undefined)
      const messages = harness.toasts.map((toast) => toast.message)
      expect(messages).toEqual(cmd === "debug" ? ["Ghost debug: on", "Ghost debug: off"] : ["Prompt suggestions: off", "Prompt suggestions: on"])
    } finally {
      harness.unload()
    }
  }
})

test("accept layer has no target and its commands are enabled only for an eligible composer", async () => {
  const harness = boot()
  try {
    harness.emitTurn("session.execution.succeeded", { id: "evt-accept", data: { sessionID: "session-a" } })
    await tick(40)
    const accept = harness.commands.get("ghost.accept.tab")
    expect(accept).toBeDefined()
    expect(harness.layers.every((layer) => layer.target === undefined)).toBe(true)
    const enabled = accept!.enabled as () => boolean
    expect(enabled()).toBe(false)
  } finally {
    harness.unload()
  }
})

test("accepted suggestion is cleared and does not return after undo or emptying", async () => {
  const harness = boot()
  let editor!: TextareaRenderable
  const claim = harness.slots.claims[0] as { render: (input: object) => JSX.Element }
  const composer = await testRender(() => (
    <box>
      <textarea ref={(node: TextareaRenderable) => { editor = node }} />
      {claim.render({ sessionID: "session-a", mode: "normal" })}
    </box>
  ))
  const frame = () => harness.frame.callback!(0)
  const log = async () => {
    await harness.dispatchSuggest("log")
    return harness.lastAlert()?.message ?? ""
  }
  try {
    let generations = 0
    harness.clientState.generateText = async () => {
      generations++
      return { text: "run the new test suite" }
    }
    Object.assign(editor, { getClipboardText: () => "" })
    editor.focus()
    Object.assign(harness.context.renderer, { currentFocusedEditor: editor })
    harness.emitTurn("session.execution.succeeded", { id: "retain-1", data: { sessionID: "session-a" } })
    await tick(40)
    await frame()
    const accept = harness.commands.get("ghost.accept.tab")!
    const enabled = accept.enabled as () => boolean
    expect(enabled()).toBe(true)
    expect(accept.run()).not.toBe(false)
    expect(editor.plainText).toBe("run the new test suite")

    editor.undo()
    expect(editor.plainText).toBe("")
    await frame()
    expect(enabled()).toBe(false)
    expect(editor.plainText).toBe("")

    editor.setText("")
    await frame()
    expect(enabled()).toBe(false)
    expect(generations).toBe(1)
    expect(await log()).toContain("stub/suggest 1/1 accepted (100%)")
  } finally {
    composer.renderer.destroy()
    harness.unload()
  }
})

test("a suggestion counts as shown once and as accepted when inserted", async () => {
  const harness = boot()
  let editor!: TextareaRenderable
  const claim = harness.slots.claims[0] as { render: (input: object) => JSX.Element }
  const composer = await testRender(() => (
    <box>
      <textarea ref={(node: TextareaRenderable) => { editor = node }} />
      {claim.render({ sessionID: "session-a", mode: "normal" })}
    </box>
  ))
  const frame = () => harness.frame.callback!(0)
  const log = async () => {
    await harness.dispatchSuggest("log")
    return harness.lastAlert()?.message ?? ""
  }
  try {
    Object.assign(editor, { getClipboardText: () => "" })
    editor.focus()
    Object.assign(harness.context.renderer, { currentFocusedEditor: editor })
    expect(await log()).toContain("None shown yet.")

    harness.emitTurn("session.execution.succeeded", { id: "usage-1", data: { sessionID: "session-a" } })
    await tick(40)
    await frame()
    editor.setText("draft")
    await frame()
    editor.setText("")
    await frame()
    expect(await log()).toContain("stub/suggest 0/1 accepted (0%)")

    expect(harness.commands.get("ghost.accept.tab")!.run()).not.toBe(false)
    expect(editor.plainText).toBe("run the new test suite")
    expect(await log()).toContain("stub/suggest 1/1 accepted (100%)")

    editor.setText("")
    harness.emitTurn("session.execution.succeeded", { id: "usage-2", data: { sessionID: "session-a" } })
    await tick(40)
    await frame()
    expect(await log()).toContain("stub/suggest 1/2 accepted (50%)")
  } finally {
    composer.renderer.destroy()
    harness.unload()
  }
})

const quickRetries = () => boot(100, 40, createGhostPlugin([1, 1]))

const modelNotFound = () => Object.assign(new Error("Model not found: openai/nope"), { _tag: "ModelNotFoundError", name: "ModelNotFoundError", providerID: "openai", modelID: "nope" })

test("an unknown model override retries, then warns with the hint, and fails fast until the model changes", async () => {
  const harness = quickRetries()
  try {
    await harness.dispatchSuggest("model openai/nope")
    const before = harness.toasts.length
    let generations = 0
    const lists: unknown[] = []
    const list = harness.clientState.modelList
    harness.clientState.modelList = async (...args: unknown[]) => { lists.push(args[0]); return list() }
    harness.clientState.generateText = async () => { generations++; throw modelNotFound() }
    const turn = async (id: string) => {
      generations = 0
      lists.length = 0
      harness.emitTurn("session.execution.succeeded", { id, data: { sessionID: "session-a" } })
      await tick(60)
    }

    await turn("missing-1")
    expect(generations).toBe(3)
    expect(lists.at(-1)).toHaveProperty("location")
    expect(harness.toasts.slice(before).map((toast) => toast.message)).toEqual([
      "Suggestion model openai/nope was not found. Use /suggest model provider/model to select an available model.",
    ])
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("Model not found: openai/nope")
    expect(harness.lastAlert()?.message).toContain("no model openai/nope")

    await turn("missing-2")
    expect(generations).toBe(1)
    expect(lists).toHaveLength(1)

    await harness.dispatchSuggest("model openai/nope")
    await turn("missing-3")
    expect(generations).toBe(3)
  } finally {
    harness.unload()
  }
})

test("exhausted retries for a listed model warn with the server error and no hint", async () => {
  const harness = quickRetries()
  try {
    harness.clientState.generateText = async () => { throw new Error("Model unavailable: stub/suggest") }
    harness.emitTurn("session.execution.succeeded", { id: "unavailable-1", data: { sessionID: "session-a" } })
    await tick(60)
    expect(harness.toasts.map((toast) => toast.message)).toEqual(["Suggestions unavailable for stub/suggest: Model unavailable: stub/suggest"])
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("error stub/suggest")
  } finally {
    harness.unload()
  }
})

test("a provider request error warns with the server error, no hint, and logs as error", async () => {
  const harness = quickRetries()
  try {
    harness.clientState.generateText = async () => {
      throw Object.assign(new Error("Header 'Authorization' has invalid value"), { _tag: "ProviderRequestError", name: "ProviderRequestError" })
    }
    harness.emitTurn("session.execution.succeeded", { id: "provider-1", data: { sessionID: "session-a" } })
    await tick(60)
    expect(harness.toasts.map((toast) => toast.message)).toEqual(["Suggestions unavailable for stub/suggest: Header 'Authorization' has invalid value"])
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("error stub/suggest")
  } finally {
    harness.unload()
  }
})

test("a successful retry produces no toast", async () => {
  const harness = quickRetries()
  try {
    let calls = 0
    harness.clientState.generateText = async () => {
      if (++calls === 1) throw modelNotFound()
      return { text: "run the new test suite" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "retry-1", data: { sessionID: "session-a" } })
    await tick(60)
    expect(calls).toBe(2)
    expect(harness.toasts).toHaveLength(0)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("an empty catalog on the default model path logs without a toast", async () => {
  const harness = boot(100, 40, plugin, { model: undefined })
  try {
    harness.clientState.modelList = async () => ({ data: [] })
    harness.clientState.modelDefault = async () => ({ data: undefined })
    let generations = 0
    harness.clientState.generateText = async () => { generations++; return {} }
    harness.emitTurn("session.execution.succeeded", { id: "empty-catalog", data: { sessionID: "session-a" } })
    await tick(40)
    expect(generations).toBe(0)
    expect(harness.toasts).toHaveLength(0)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("model catalog is empty")
  } finally {
    harness.unload()
  }
})

const variantModel = { providerID: "stub", id: "suggest", enabled: true, status: "active", family: "gpt-luna", capabilities: { input: ["text"], output: ["text"] }, variants: [{ id: "low" }, { id: "high" }] }

async function variantRequests(options: Record<string, unknown>, run: (harness: ReturnType<typeof boot>, calls: string[]) => Promise<void>, failing: (variant: string | undefined) => boolean = () => true) {
  const harness = boot(100, 40, plugin, options)
  const calls: string[] = []
  try {
    harness.clientState.modelList = async () => ({ data: [variantModel] })
    harness.clientState.modelDefault = async () => ({ data: variantModel })
    harness.clientState.generateText = async (...args: unknown[]) => {
      const { model } = args[0] as { model: { providerID: string; id: string; variant?: string } }
      calls.push(model.id + "@" + (model.variant ?? "-"))
      if (failing(model.variant)) throw { status: 429, error: { code: "insufficient_quota" } }
      return { text: "run the new test suite" }
    }
    await run(harness, calls)
  } finally {
    harness.unload()
  }
  return calls
}

const turn = async (harness: ReturnType<typeof boot>, id: string) => {
  harness.emitTurn("session.execution.succeeded", { id, data: { sessionID: "session-a" } })
  await tick(60)
}

test("generation dedups by resolved model: automatic low equals explicit low, explicit high stays distinct", async () => {
  const options = { fallbackModels: ["stub/suggest", "stub/suggest@low", "stub/suggest@high", "stub/suggest@high"] }
  expect(await variantRequests(options, (harness) => turn(harness, "v1"))).toEqual(["suggest@low", "suggest@high"])
})

test("reverse order keeps the distinct automatic low after explicit high", async () => {
  const options = { model: "stub/suggest@high", fallbackModels: ["stub/suggest@low", "stub/suggest"] }
  expect(await variantRequests(options, (harness) => turn(harness, "v2"))).toEqual(["suggest@high", "suggest@low"])
})

test("a persisted /suggest model override joins the same resolved chain", async () => {
  const calls = await variantRequests({ fallbackModels: ["stub/suggest@low", "stub/suggest@high"] }, async (harness, calls) => {
    await harness.dispatchSuggest("model stub/suggest@high")
    await turn(harness, "v3")
    expect(calls).toEqual(["suggest@high", "suggest@low"])
    calls.length = 0
    await harness.dispatchSuggest("model clear")
    await turn(harness, "v4")
    expect(calls).toEqual(["suggest@low", "suggest@high"])
  })
  expect(calls).toEqual(["suggest@low", "suggest@high"])
})

test("doctor sends one probe per resolved model in either order and resets its cooldown", async () => {
  for (const [options, expected] of [
    [{ fallbackModels: ["stub/suggest", "stub/suggest@low", "stub/suggest@high"] }, ["suggest@low", "suggest@high"]],
    [{ model: "stub/suggest@high", fallbackModels: ["stub/suggest@low", "stub/suggest"] }, ["suggest@high", "suggest@low"]],
  ] as const) {
    const calls = await variantRequests(options, async (harness, calls) => {
      await turn(harness, "d1")
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).toMatch(/cooling stub\/suggest@/)
      calls.length = 0
      harness.clientState.generateText = async (...args: unknown[]) => {
        const { model } = args[0] as { model: { id: string; variant?: string } }
        calls.push(model.id + "@" + (model.variant ?? "-"))
        return { text: "OK" }
      }
      await harness.dispatchSuggest("doctor")
      expect(calls).toEqual(expected as unknown as string[])
      await harness.dispatchSuggest("log")
      expect(harness.lastAlert()?.message).not.toMatch(/cooling/)
    })
    expect(calls.length).toBeGreaterThan(0)
  }
})

test("doctor stops before sending when the location becomes disabled mid-check", async () => {
  const harness = boot(100, 40, plugin, { disabledPaths: ["/project/secret"], fallbackModels: ["backup/fast"] })
  const calls: string[] = []
  try {
    harness.sessions.get("session-a")!.location = { directory: "/project/open" }
    harness.clientState.generateText = async (...args: unknown[]) => {
      calls.push((args[0] as { model: { providerID: string } }).model.providerID)
      harness.sessions.get("session-a")!.location = { directory: "/project/secret/sub" }
      return { text: "OK" }
    }
    await harness.dispatchSuggest("doctor")
    expect(calls).toEqual(["stub"])
    expect(harness.lastAlert()?.message).toBe("Suggestions are disabled for this directory.")
  } finally {
    harness.unload()
  }
})

const doctorPlugin = () => createGhostPlugin(undefined, undefined, [1, 1])

test("/suggest doctor retries transient Model not found before succeeding", async () => {
  const harness = boot(100, 40, doctorPlugin())
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      if (calls === 1) throw Object.assign(new Error("Model not found: stub/suggest"), { _tag: "ModelNotFoundError" })
      return { text: "OK" }
    }
    await harness.dispatchSuggest("doctor")
    expect(calls).toBe(2)
    expect(harness.lastAlert()?.message).toContain("1. stub/suggest (primary): ok")
  } finally {
    harness.unload()
  }
})

test("/suggest doctor reports Model not found after exhausting retries without writing missing-model memory", async () => {
  const harness = boot(100, 40, doctorPlugin(), { model: "openai/nope" })
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      throw modelNotFound()
    }
    await harness.dispatchSuggest("doctor")
    expect(calls).toBe(3)
    expect(harness.lastAlert()?.message).toContain("1. openai/nope (primary): failed — Model not found: openai/nope")
    calls = 0
    await harness.dispatchSuggest("doctor")
    expect(calls).toBe(3)
  } finally {
    harness.unload()
  }
})

test("/suggest doctor success clears missing-model memory written by a failed normal turn", async () => {
  const harness = boot(100, 40, createGhostPlugin([1, 1], undefined, [1, 1]), { model: "openai/nope" })
  let calls = 0
  let ok = false
  try {
    harness.clientState.generateText = async () => {
      calls++
      if (ok) return { text: "OK" }
      throw modelNotFound()
    }
    harness.emitTurn("session.execution.succeeded", { id: "miss-1", data: { sessionID: "session-a" } })
    await tick(80)
    expect(calls).toBe(3)
    calls = 0
    ok = true
    await harness.dispatchSuggest("doctor")
    expect(harness.lastAlert()?.message).toContain("1. openai/nope (primary): ok")
    calls = 0
    ok = false
    harness.emitTurn("session.execution.succeeded", { id: "miss-2", data: { sessionID: "session-a" } })
    await tick(80)
    expect(calls).toBe(3)
  } finally {
    harness.unload()
  }
})

test("/suggest doctor exhausting retries on a catalog-listed model reports the server error", async () => {
  const harness = boot(100, 40, doctorPlugin())
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      throw Object.assign(new Error("Model not found: stub/suggest"), { _tag: "ModelNotFoundError" })
    }
    await harness.dispatchSuggest("doctor")
    expect(calls).toBe(3)
    expect(harness.lastAlert()?.message).toContain("1. stub/suggest (primary): failed — Model not found: stub/suggest")
  } finally {
    harness.unload()
  }
})

test("/suggest doctor does not retry a first-attempt provider request error", async () => {
  const harness = boot(100, 40, doctorPlugin())
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      throw { _tag: "ProviderRequestError", message: "bad credentials" }
    }
    await harness.dispatchSuggest("doctor")
    expect(calls).toBe(1)
    expect(harness.lastAlert()?.message).toContain("failed")
  } finally {
    harness.unload()
  }
})

test("/suggest doctor stops retrying when the location becomes disabled during backoff", async () => {
  const harness = boot(100, 40, createGhostPlugin(undefined, undefined, [60, 60]), { disabledPaths: ["/project/secret"] })
  let calls = 0
  try {
    harness.sessions.get("session-a")!.location = { directory: "/project/open" }
    harness.clientState.generateText = async () => {
      calls++
      throw modelNotFound()
    }
    const check = harness.dispatchSuggest("doctor")
    for (let index = 0; index < 20 && calls === 0; index++) await tick(5)
    harness.sessions.get("session-a")!.location = { directory: "/project/secret/sub" }
    await check
    expect(calls).toBe(1)
    expect(harness.lastAlert()?.message).toBe("Suggestions are disabled for this directory.")
  } finally {
    harness.unload()
  }
})

test("/suggest reset during a doctor backoff pause aborts without another probe or dialog", async () => {
  const harness = boot(100, 40, createGhostPlugin(undefined, undefined, [60, 60]))
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      throw modelNotFound()
    }
    const check = harness.dispatchSuggest("doctor")
    for (let index = 0; index < 20 && calls === 0; index++) await tick(5)
    await harness.dispatchSuggest("reset")
    await check
    await tick(100)
    expect(calls).toBe(1)
    expect(harness.lastAlert()).toBeUndefined()
  } finally {
    harness.unload()
  }
})


test("TUI subscribes to the same session events as Desktop and removes listeners on unload", () => {
  const harness = boot()
  try {
    for (const type of GHOST_SESSION_EVENTS) expect(harness.listenerCount(type)).toBe(1)
  } finally {
    harness.unload()
    for (const type of GHOST_SESSION_EVENTS) expect(harness.listenerCount(type)).toBe(0)
  }
})


test("TUI typing during debounce aborts pending generation", async () => {
  const harness = boot(100, 40, plugin, { idleDelayMs: 40 })
  let editor!: TextareaRenderable
  const claim = harness.slots.claims[0] as { render: (input: object) => JSX.Element }
  const composer = await testRender(() => (
    <box>
      <textarea ref={(node: TextareaRenderable) => { editor = node }} />
      {claim.render({ sessionID: "session-a", mode: "normal" })}
    </box>
  ))
  const frame = () => harness.frame.callback!(0)
  try {
    let calls = 0
    harness.clientState.generateText = async () => {
      calls++
      return { text: "run the test suite" }
    }
    Object.assign(editor, { getClipboardText: () => "" })
    editor.focus()
    Object.assign(harness.context.renderer, { currentFocusedEditor: editor })
    harness.emitTurn("session.execution.succeeded", { id: "typing-pending", data: { sessionID: "session-a" } })
    await tick(5)
    harness.context.renderer.keyInput.emit(
      "keypress",
      new KeyEvent({ name: "x", ctrl: false, meta: false, shift: false, option: false, sequence: "x", raw: "x", number: false, eventType: "press", source: "raw" }),
    )
    editor.insertText("draft")
    await frame()
    const acceptBefore = harness.commands.get("ghost.accept.tab")!
    expect(typeof acceptBefore.enabled === "function" ? acceptBefore.enabled() : acceptBefore.enabled).toBe(false)
    await tick(60)
    expect(calls).toBe(0)
    editor.setText("")
    await frame()
    const accept = harness.commands.get("ghost.accept.tab")!
    expect(typeof accept.enabled === "function" ? accept.enabled() : accept.enabled).toBe(false)
    expect(calls).toBe(0)
  } finally {
    composer.renderer.destroy()
    harness.unload()
  }
})

test("TUI compaction recovery regenerates once and dedupes the same turn", async () => {
  const harness = boot(100, 40, plugin, { idleDelayMs: 5 })
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "compact suggestion" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "before-compact", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(1)
    harness.emit("session.compaction.started", { id: "compact-start", data: { sessionID: "session-a" } })
    await tick(10)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion none")
    harness.emit("session.compaction.ended", { id: "compact-end", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(2)
    harness.emit("session.execution.succeeded", { id: "same-turn-success", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(2)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
    harness.emit("session.compaction.started", { id: "failed-start", data: { sessionID: "session-a" } })
    harness.emit("session.compaction.failed", { id: "failed-end", data: { sessionID: "session-a" } })
    await tick(30)
    expect(calls).toBe(3)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("TUI idle status keeps the debounce and recovers a busy completion after the delay", async () => {
  const harness = boot(100, 40, plugin, { idleDelayMs: 40 })
  let calls = 0
  try {
    harness.clientState.generateText = async () => {
      calls++
      return { text: "busy recovery suggestion" }
    }
    harness.emitTurn("session.execution.succeeded", { id: "idle-turn", data: { sessionID: "session-a" } })
    await tick(5)
    harness.emit("session.status", { id: "idle-event", data: { sessionID: "session-a", status: { type: "idle" } } })
    await tick(15)
    expect(calls).toBe(0)
    await tick(35)
    expect(calls).toBe(1)
    harness.emit("session.execution.started", { id: "busy-start", data: { sessionID: "session-a" } })
    harness.sessions.get("session-a")!.status = "running"
    harness.emitTurn("session.execution.succeeded", { id: "busy-turn", data: { sessionID: "session-a" } })
    await tick(60)
    expect(calls).toBe(1)
    harness.sessions.get("session-a")!.status = "idle"
    harness.emit("session.status", { id: "busy-idle-event", data: { sessionID: "session-a", status: { type: "idle" } } })
    await tick(15)
    expect(calls).toBe(1)
    await tick(35)
    expect(calls).toBe(2)
    await harness.dispatchSuggest("log")
    expect(harness.lastAlert()?.message).toContain("suggestion retained")
  } finally {
    harness.unload()
  }
})

test("TUI typing cancels a busy completion before idle status arrives", async () => {
  const harness = boot(100, 40, plugin, { idleDelayMs: 40 })
  let editor!: TextareaRenderable
  const claim = harness.slots.claims[0] as { render: (input: object) => JSX.Element }
  const composer = await testRender(() => (
    <box>
      <textarea ref={(node: TextareaRenderable) => { editor = node }} />
      {claim.render({ sessionID: "session-a", mode: "normal" })}
    </box>
  ))
  const frame = () => harness.frame.callback!(0)
  try {
    let calls = 0
    harness.clientState.generateText = async () => {
      calls++
      return { text: "busy recovery suggestion" }
    }
    Object.assign(editor, { getClipboardText: () => "" })
    editor.focus()
    Object.assign(harness.context.renderer, { currentFocusedEditor: editor })
    harness.sessions.get("session-a")!.status = "running"
    harness.emitTurn("session.execution.succeeded", { id: "busy-type-turn", data: { sessionID: "session-a" } })
    await tick(60)
    expect(calls).toBe(0)
    harness.context.renderer.keyInput.emit(
      "keypress",
      new KeyEvent({ name: "x", ctrl: false, meta: false, shift: false, option: false, sequence: "x", raw: "x", number: false, eventType: "press", source: "raw" }),
    )
    editor.insertText("draft")
    await frame()
    harness.sessions.get("session-a")!.status = "idle"
    harness.emit("session.status", { id: "busy-type-idle", data: { sessionID: "session-a", status: { type: "idle" } } })
    await tick(80)
    expect(calls).toBe(0)
  } finally {
    composer.renderer.destroy()
    harness.unload()
  }
})

test("/suggest doctor stops when the session moves to another allowed location", async () => {
  const harness = boot(100, 40, createGhostPlugin(undefined, undefined, [60, 60]), { disabledPaths: ["/project/secret"] })
  let calls = 0
  try {
    harness.sessions.get("session-a")!.location = { directory: "/project/open" }
    harness.clientState.generateText = async () => {
      calls++
      throw modelNotFound()
    }
    const check = harness.dispatchSuggest("doctor")
    for (let index = 0; index < 20 && calls === 0; index++) await tick(5)
    harness.sessions.get("session-a")!.location = { directory: "/project/other" }
    await check
    expect(calls).toBe(1)
    expect(harness.lastAlert()?.message).toBe("Session changed during the model check.")
  } finally {
    harness.unload()
  }
})
