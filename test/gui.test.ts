import { expect, test } from "bun:test"
import { createGuiController } from "../src/gui/controller"
import type {
  GuiCommandSpec,
  GuiComposerService,
  GuiContext,
  GuiServerEvent,
  GuiServerResponse,
  GuiServerService,
  GuiSession,
  GuiSessionsService,
  GuiSignal,
  GuiToastService,
} from "../src/gui/types"

const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function createSignal<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>()
  return {
    signal: {
      Connect(callback: (...args: T) => void) {
        listeners.add(callback)
        return { dispose: () => listeners.delete(callback) }
      },
    } satisfies GuiSignal<T>,
    fire(...args: T) {
      for (const listener of [...listeners]) listener(...args)
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function enabled(spec: GuiCommandSpec | undefined): boolean {
  const value = spec?.enabled
  return typeof value === "function" ? value() : value === true
}

const MODEL = {
  providerID: "stub",
  id: "small",
  name: "Small",
  enabled: true,
  status: "active",
  variants: [],
  capabilities: { input: ["text"], output: ["text"] },
  cost: [],
}

const MESSAGES = [
  { id: "u1", type: "user", text: "add a test for this" },
  {
    id: "a1",
    type: "assistant",
    content: [{ type: "text", text: "The change is in. Want me to run the tests?" }],
    time: { completed: 1 },
  },
]

function harness(options: Record<string, unknown> = {}) {
  let routed: GuiSession = {
    id: "session-1",
    serverId: "local",
    directory: "/project",
    busy: false,
    version: 1,
    messagesVersion: 1,
    status: "idle",
    providerId: "stub",
    modelId: "small",
  }
  const changed = createSignal<[GuiSession]>()
  const routedChanged = createSignal<[GuiSession | undefined]>()
  const serverEvents = createSignal<[GuiServerEvent<unknown>]>()
  const textChanged = createSignal<[string]>()
  const focusChanged = createSignal<[boolean]>()
  const disposing = createSignal<[string]>()

  let text = ""
  let focused = true
  let ghost: string | undefined
  const ghostWrites: Array<string | undefined> = []
  const commands: GuiCommandSpec[] = []
  const toasts: Array<{ title: string; description: string; variant?: string }> = []
  const rpcCalls: Array<{ model: { providerID: string; id: string; variant?: string }; prompt: string }> = []
  let rpcGate: ReturnType<typeof deferred<void>> | undefined
  let rpcText = "run the tests"

  const sessions: GuiSessionsService = {
    Routed: () => routed,
    Changed: changed.signal,
    RoutedChanged: routedChanged.signal,
  }
  const composer: GuiComposerService = {
    Active: () => true,
    Text: () => text,
    InsertText: (value) => {
      text += value
      textChanged.fire(text)
    },
    Focus: () => {
      focused = true
      focusChanged.fire(true)
    },
    Focused: () => focused,
    Composing: () => false,
    SetGhostText: (value) => {
      ghost = value
      ghostWrites.push(value)
    },
    ClearGhostText: () => {
      ghost = undefined
      ghostWrites.push(undefined)
    },
    TextChanged: textChanged.signal,
    FocusChanged: focusChanged.signal,
  }
  const server: GuiServerService = {
    async RequestAsync<T>(_method: "GET", path: string) {
      const data = path.includes("/message")
        ? MESSAGES
        : path === "/api/agent"
          ? []
          : path === "/api/model"
            ? [MODEL]
            : undefined
      return { ok: true, status: 200, text: "", json: { data } as T } satisfies GuiServerResponse<T>
    },
    async RpcAsync<T>(_rpcId: string, _method: string, input?: unknown) {
      rpcCalls.push(input as (typeof rpcCalls)[number])
      if (rpcGate) await rpcGate.promise
      const json = { output: { text: rpcText } } as T
      return { ok: true, status: 200, text: JSON.stringify(json), json } satisfies GuiServerResponse<T>
    },
    OnEvent: (() => serverEvents.signal) as GuiServerService["OnEvent"],
    EncodeUri: (value) => encodeURIComponent(value),
  }
  const toast: GuiToastService = {
    Show: (spec) => {
      toasts.push(spec)
      return {}
    },
  }
  const ctx = {
    options: { model: "stub/small", idleDelayMs: 5, acceptKeys: ["tab", "right"], maxChars: 200, ...options },
    AddCommand: (spec: GuiCommandSpec) => {
      commands.push(spec)
      return {}
    },
    GetService: (name: string) =>
      name === "Sessions" ? sessions : name === "Server" ? server : name === "Composer" ? composer : name === "Toast" ? toast : {},
    Disposing: disposing.signal,
  } as unknown as GuiContext
  const controller = createGuiController(ctx)
  return {
    controller,
    commands,
    toasts,
    rpcCalls,
    ghostWrites,
    sessions,
    serverEvents,
    disposing,
    get ghost() {
      return ghost
    },
    get text() {
      return text
    },
    set text(value: string) {
      text = value
      textChanged.fire(value)
    },
    set focused(value: boolean) {
      focused = value
      focusChanged.fire(value)
    },
    setRpcGate(gate: ReturnType<typeof deferred<void>> | undefined) {
      rpcGate = gate
    },
    setRpcText(value: string) {
      rpcText = value
    },
    updateSession(patch: Partial<GuiSession>) {
      routed = { ...routed, ...patch }
      changed.fire(routed)
    },
    route(session: GuiSession | null) {
      routed = session as GuiSession
      routedChanged.fire(session ?? undefined)
    },
    get session() {
      return routed
    },
  }
}

test("shows ghost text after a finished turn, hides while typing, restores when empty, and accepts without submitting", async () => {
  const h = harness()
  try {
    expect(h.commands).toHaveLength(1)
    expect(h.commands[0]?.bind).toBe("tab")
    expect(h.commands[0]?.editable).toBe(true)
    expect(enabled(h.commands[0])).toBe(false)

    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(40)

    expect(h.rpcCalls).toHaveLength(1)
    expect(h.rpcCalls[0]?.model).toEqual({ providerID: "stub", id: "small" })
    expect(h.rpcCalls[0]?.prompt).toContain("add a test for this")
    expect(h.ghost).toBe("run the tests")
    expect(enabled(h.commands[0])).toBe(true)

    h.text = "typing my own message"
    expect(h.ghost).toBeUndefined()
    expect(enabled(h.commands[0])).toBe(false)
    expect(h.commands[0]?.run()).toBe(false)

    h.text = ""
    expect(h.ghost).toBe("run the tests")

    expect(h.commands[0]?.run()).toBeUndefined()
    expect(h.text).toBe("run the tests")
    expect(h.ghost).toBeUndefined()
    expect(enabled(h.commands[0])).toBe(false)

    h.text = "edited after accepting"
    expect(h.ghost).toBeUndefined()
    h.text = ""
    expect(h.ghost).toBe("run the tests")
    expect(enabled(h.commands[0])).toBe(true)
    expect(h.commands[0]?.run()).toBeUndefined()
    expect(h.text).toBe("run the tests")
    expect(h.rpcCalls).toHaveLength(1)
  } finally {
    h.controller.dispose()
  }
})

test("drops a late prediction after a new execution starts", async () => {
  const h = harness({ idleDelayMs: 0 })
  const gate = deferred<void>()
  h.setRpcGate(gate)
  try {
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(1)

    h.serverEvents.fire({
      type: "session.execution.started",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    gate.resolve()
    await tick(30)

    expect(h.ghost).toBeUndefined()
    expect(enabled(h.commands[0])).toBe(false)
  } finally {
    h.controller.dispose()
  }
})

test("does not generate for a disabled directory", async () => {
  const h = harness({ disabledPaths: ["/project"], idleDelayMs: 0 })
  try {
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
  } finally {
    h.controller.dispose()
  }
})
