import { expect, test } from "bun:test"
import { createGuiController } from "./controller"

const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function createSignal<T extends unknown[]>() {
  const listeners = new Set<(...args: T) => void>()
  return {
    signal: {
      Connect(callback: (...args: T) => void) {
        listeners.add(callback)
        return { Connected: true, Disconnect: () => listeners.delete(callback) }
      },
    } as unknown as Signal<T>,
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

function enabled(spec: CommandSpec | undefined): boolean {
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

type HarnessConfig = {
  resolvePaths?: string[]
  resolvePathsGate?: ReturnType<typeof deferred<void>>
  store?: StoreService
  serverOptions?: Record<string, unknown>
}

function createStoreService() {
  const values = new Map<string, unknown>()
  const signals = new Map<string, ReturnType<typeof createSignal<[unknown]>>>()
  const service = {
    Value<T>(name: string, defaultValue: T) {
      if (!values.has(name)) values.set(name, defaultValue)
      let signal = signals.get(name)
      if (!signal) {
        signal = createSignal<[unknown]>()
        signals.set(name, signal)
      }
      return {
        Get: () => values.get(name) as T,
        Set: (value: T) => {
          values.set(name, value)
          signal!.fire(value)
        },
        Changed: signal.signal as Signal<[T]>,
      }
    },
  } as unknown as StoreService
  return { service, values }
}

function harness(options: Record<string, unknown> = {}, config: HarnessConfig = {}) {
  let routed: Session = {
    id: "session-1",
    serverId: "local",
    directory: "/project",
    title: "Test",
    cost: 0,
    busy: false,
    version: 1,
    messagesVersion: 1,
    status: "idle",
    providerId: "stub",
    modelId: "small",
  }
  const changed = createSignal<[Session]>()
  const routedChanged = createSignal<[Session | undefined]>()
  const serverEvents = createSignal<[ServerEvent<unknown>]>()
  const textChanged = createSignal<[string]>()
  const focusChanged = createSignal<[boolean]>()
  const pickerChanged = createSignal<[string | null | undefined]>()
  const disposing = createSignal<[string]>()

  let text = ""
  let focused = true
  let picker: string | null | undefined
  let ghost: string | undefined
  let messages = [...MESSAGES]
  let dialogOpen = false
  const ghostWrites: Array<string | undefined> = []
  const commands: CommandSpec[] = []
  const toasts: Array<{ title: string; description: string; variant?: string }> = []
  const alerts: Array<{ title: string; body?: string }> = []
  const rpcCalls: Array<{ model: { providerID: string; id: string; variant?: string }; prompt: string }> = []
  const resolvePathInputs: unknown[] = []
  const requests = { message: 0, model: 0, agent: 0 }
  let rpcGate: ReturnType<typeof deferred<void>> | undefined
  let rpcText = "run the tests"
  let serverOptions: Record<string, unknown> = {
    model: "stub/small",
    idleDelayMs: 5,
    acceptKeys: ["tab", "right"],
    maxChars: 200,
    ...options,
  }

  const knownSessions = new Map<string, Session>([["local\nsession-1", routed]])
  const sessions = {
    Routed: () => routed,
    Get: (sessionId: string, server?: string) => knownSessions.get(`${server ?? routed.serverId}\n${sessionId}`) ?? null,
    Changed: changed.signal,
    RoutedChanged: routedChanged.signal,
  } as unknown as SessionsService
  const composer = {
    Active: () => true,
    Text: () => text,
    InsertText: (value: string) => {
      text += value
      textChanged.fire(text)
    },
    Focus: () => {
      focused = true
      focusChanged.fire(true)
    },
    Focused: () => focused,
    Composing: () => false,
    Picker: () => picker,
    PickerChanged: pickerChanged.signal,
    SetGhostText: (value?: string) => {
      ghost = value
      ghostWrites.push(value)
    },
    ClearGhostText: () => {
      ghost = undefined
      ghostWrites.push(undefined)
    },
    TextChanged: textChanged.signal,
    FocusChanged: focusChanged.signal,
  } as unknown as ComposerService
  const server = {
    async RequestAsync<T>(_method: "GET", path: string) {
      let data: unknown
      if (path.includes("/message")) {
        requests.message++
        data = messages
      } else if (path === "/api/agent") {
        requests.agent++
        data = []
      } else if (path === "/api/model") {
        requests.model++
        data = [MODEL]
      }
      return { ok: true, status: 200, text: "", json: { data } as T } satisfies ServerResponse<T>
    },
    async RpcAsync<T>(_rpcId: string, _method: string, input?: unknown) {
      if (_method === "resolvePaths") {
        resolvePathInputs.push(input)
        if (config.resolvePathsGate) await config.resolvePathsGate.promise
        const paths = config.resolvePaths
          ?? ((input as { paths?: unknown }).paths as unknown[]).filter((value): value is string => typeof value === "string")
        return { ok: true, status: 200, text: "", json: { output: { paths, invalid: [] } } as T } satisfies ServerResponse<T>
      }
      if (_method === "options") {
        return {
          ok: true,
          status: 200,
          text: "",
          json: { output: { options: config.serverOptions ?? serverOptions } } as T,
        } satisfies ServerResponse<T>
      }
      rpcCalls.push(input as (typeof rpcCalls)[number])
      if (rpcGate) await rpcGate.promise
      const json = { output: { text: rpcText } } as T
      return { ok: true, status: 200, text: JSON.stringify(json), json } satisfies ServerResponse<T>
    },
    OnEvent: (() => serverEvents.signal) as ServerService["OnEvent"],
    EncodeUri: (value: string) => encodeURIComponent(value),
  } as unknown as ServerService
  const toast = {
    Show: (spec: { title: string; description: string; variant?: string }) => {
      toasts.push(spec)
      return {}
    },
  } as unknown as ToastService
  const dialog = {
    AnyOpen: () => dialogOpen,
    AlertAsync: async (spec: { title: string; body?: string }) => {
      alerts.push(spec)
    },
  } as unknown as DialogService
  const store = config.store ? undefined : createStoreService()
  const storeService = config.store ?? store!.service
  const initialOptions = { model: "stub/small", idleDelayMs: 5, acceptKeys: ["tab", "right"], maxChars: 200, ...options }
  serverOptions = { ...initialOptions }
  const ctx = {
    options: initialOptions,
    AddCommand: (spec: CommandSpec) => {
      commands.push(spec)
      return {
        Withdraw: () => {
          const index = commands.indexOf(spec)
          if (index >= 0) commands.splice(index, 1)
        },
      }
    },
    GetService: (name: string) =>
      name === "Sessions" ? sessions
        : name === "Server" ? server
          : name === "Composer" ? composer
            : name === "Toast" ? toast
              : name === "Dialog" ? dialog
                : name === "Store" ? storeService
                  : {},
    Disposing: disposing.signal,
  } as unknown as WindowContext
  const controller = createGuiController(ctx)
  return {
    controller,
    commands,
    toasts,
    alerts,
    rpcCalls,
    resolvePathInputs,
    requests,
    ghostWrites,
    sessions,
    serverEvents,
    disposing,
    storeValues: store?.values,
    storeService,
    get suggest() {
      return commands.find((command) => command.slash?.name === "suggest")
    },
    get accept() {
      return commands.find((command) => command.id === "accept")
    },
    setMessages(next: typeof MESSAGES) {
      messages = [...next]
    },
    setPicker(value: string | null | undefined) {
      picker = value
      pickerChanged.fire(value)
    },
    setDialogOpen(value: boolean) {
      dialogOpen = value
    },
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
    updateSession(patch: Partial<Session> & { revert?: unknown }) {
      routed = { ...routed, ...patch }
      knownSessions.set(`${routed.serverId}\n${routed.id}`, routed)
      changed.fire(routed)
    },
    addSession(session: Session) {
      knownSessions.set(`${session.serverId}\n${session.id}`, session)
    },
    changeSession(session: Session) {
      knownSessions.set(`${session.serverId}\n${session.id}`, session)
      changed.fire(session)
    },
    route(session: Session | null) {
      routed = session as Session
      if (session) knownSessions.set(`${session.serverId}\n${session.id}`, session)
      routedChanged.fire(session ?? undefined)
    },
    setServerOptions(next: Record<string, unknown>) {
      serverOptions = next
    },
    get session() {
      return routed
    },
  }
}

test("shows ghost text after a finished turn, hides while typing, restores when empty, and accepts without submitting", async () => {
  const h = harness()
  try {
    expect(h.commands).toHaveLength(3)
    expect(h.commands[0]?.bind).toBe("tab")
    expect(h.commands[0]?.editable).toBe(true)
    expect(h.commands[1]?.bind).toBe("right")
    expect(h.commands[1]?.hidden).toBe(true)
    expect(h.commands[2]?.slash).toEqual({ name: "suggest", arguments: true })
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

function turnMessages(suffix: string) {
  return MESSAGES.map((message, index) => ({ ...message, id: `${suffix}-${index}` }))
}

test("Desktop /suggest supports toggle, model, debug, log, doctor and reset with shared state", async () => {
  const h = harness({ idleDelayMs: 0, fallbackModels: ["backup/fast"] })
  const event = () => h.serverEvents.fire({
    type: "session.execution.succeeded",
    serverId: "local",
    data: { sessionID: "session-1" },
  })
  try {
    expect(h.suggest?.slash).toEqual({ name: "suggest", arguments: true })
    expect(h.suggest?.section).toBe("prompt")

    await h.suggest!.run(undefined)
    expect(h.storeValues?.get("state")).toMatchObject({ enabled: false, debug: false })
    expect(h.toasts.at(-1)?.description).toBe("Prompt suggestions: off")
    event()
    await tick(20)
    expect(h.rpcCalls).toHaveLength(0)

    await h.suggest!.run(undefined)
    expect(h.storeValues?.get("state")).toMatchObject({ enabled: true })
    expect(h.toasts.at(-1)?.description).toBe("Prompt suggestions: on")
    event()
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")

    await h.suggest!.run("model other/model")
    expect(h.storeValues?.get("state")).toMatchObject({ model: "other/model" })
    expect(h.ghost).toBeUndefined()
    h.setMessages(turnMessages("turn-2"))
    event()
    await tick(20)
    expect(h.rpcCalls.at(-1)?.model).toEqual({ providerID: "other", id: "model" })
    expect(h.ghost).toBe("run the tests")

    await h.suggest!.run("debug on")
    expect(h.storeValues?.get("state")).toMatchObject({ debug: true })
    expect(h.toasts.some((toast) => toast.description === "Ghost debug: on")).toBe(true)

    expect(h.accept?.run()).toBeUndefined()
    expect(h.text).toBe("run the tests")
    await h.suggest!.run("log")
    const log = h.alerts.at(-1)
    expect(log?.title).toBe("Ghost — diagnostics")
    expect(log?.body).toContain("other/model 1/1 accepted (100%)")
    expect(log?.body).toContain("ok other/model")
    expect(log?.body).toContain("Display changes")
    expect(log?.body).not.toContain("None recorded yet.")

    await h.suggest!.run("doctor")
    const doctor = h.alerts.at(-1)
    expect(doctor?.title).toBe("Ghost — model check")
    expect(doctor?.body).toContain("other/model (primary): ok")
    expect(doctor?.body).toContain("backup/fast (fallback): ok")

    h.text = ""
    h.setMessages(turnMessages("turn-3"))
    event()
    await tick(20)
    expect(h.ghost).toBe("run the tests")
    const modelRequestsBeforeReset = h.requests.model
    await h.suggest!.run("reset")
    expect(h.toasts.at(-1)?.description).toBe("Suggestion retry state reset")
    expect(h.ghost).toBeUndefined()
    h.setMessages(turnMessages("turn-4"))
    event()
    await tick(20)
    expect(h.requests.model).toBeGreaterThan(modelRequestsBeforeReset)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop /suggest state survives a controller restart through Store", async () => {
  const store = createStoreService()
  const first = harness({ idleDelayMs: 0 }, { store: store.service })
  try {
    await first.suggest!.run(undefined)
    await first.suggest!.run("debug on")
    await first.suggest!.run("model other/model")
  } finally {
    first.controller.dispose()
  }
  expect(store.values.get("state")).toMatchObject({ enabled: false, debug: true, model: "other/model" })

  const second = harness({ idleDelayMs: 0 }, { store: store.service })
  try {
    second.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(second.rpcCalls).toHaveLength(0)
    await second.suggest!.run(undefined)
    second.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(second.rpcCalls).toHaveLength(1)
    expect(second.rpcCalls[0]?.model).toEqual({ providerID: "other", id: "model" })
    expect(second.toasts.some((toast) => toast.description.includes("ok other/model"))).toBe(true)
  } finally {
    second.controller.dispose()
  }
})

test("Desktop binds every acceptKeys entry and protects acceptance from pickers and dialogs", async () => {
  const h = harness({ acceptKeys: ["tab", "ctrl+enter", "right"], idleDelayMs: 0 })
  try {
    expect(h.commands.map((command) => command.bind)).toEqual(["tab", "ctrl+enter", "right", undefined])
    expect(h.commands.filter((command) => command.id.startsWith("accept")).map((command) => command.hidden)).toEqual([undefined, true, true])
    expect(enabled(h.commands[0])).toBe(false)

    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(h.ghost).toBe("run the tests")
    expect(h.commands.slice(0, 3).every((command) => enabled(command))).toBe(true)

    h.setPicker("model")
    expect(h.ghost).toBeUndefined()
    expect(h.commands.slice(0, 3).every((command) => !enabled(command))).toBe(true)
    h.setPicker(undefined)
    expect(h.ghost).toBe("run the tests")

    h.setDialogOpen(true)
    expect(h.commands.slice(0, 3).every((command) => !enabled(command))).toBe(true)
    h.setDialogOpen(false)

    h.focused = false
    expect(h.commands[1]?.run()).toBe(false)
    h.focused = true
    expect(h.commands[1]?.run()).toBeUndefined()
    expect(h.text).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop catalogs are cached across turns by location", async () => {
  const h = harness({ idleDelayMs: 0 })
  const event = () => h.serverEvents.fire({
    type: "session.execution.succeeded",
    serverId: "local",
    data: { sessionID: "session-1" },
  })
  try {
    event()
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.requests.model).toBe(1)
    h.setMessages(turnMessages("cache-2"))
    event()
    await tick(20)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.requests.model).toBe(1)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop resolves paths through the server RPC and blocks canonical matches", async () => {
  const h = harness(
    { disabledPaths: ["~/secret"], idleDelayMs: 0 },
    { resolvePaths: ["/home/user/secret"] },
  )
  try {
    h.updateSession({ directory: "/home/user/secret/sub" })
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(30)
    expect(h.resolvePathInputs).toEqual([{ paths: ["~/secret"] }])
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
    await h.suggest!.run("doctor")
    expect(h.alerts.at(-1)?.body).toBe("Suggestions are disabled for this directory.")

    h.updateSession({ directory: "/project" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop follows shared session event policy", async () => {
  const h = harness({ idleDelayMs: 0 })
  const fire = (type: string, data: unknown) =>
    h.serverEvents.fire({ type, serverId: "local", data })
  try {
    fire("session.execution.failed", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")

    fire("session.compaction.started", { sessionID: "session-1" })
    expect(h.ghost).toBeUndefined()
    expect(h.rpcCalls).toHaveLength(1)

    h.setMessages(turnMessages("events-2"))
    fire("session.execution.interrupted", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.ghost).toBe("run the tests")

    fire("session.status", { sessionID: "session-1", status: { type: "busy" } })
    expect(h.ghost).toBeUndefined()
    fire("session.deleted", { sessionID: "session-1" })
    expect(h.ghost).toBeUndefined()
    expect(h.rpcCalls).toHaveLength(2)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop ignores duplicate completion scheduling while a prediction is in flight", async () => {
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
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(1)

    gate.resolve()
    await tick(30)
    expect(h.ghost).toBe("run the tests")
  } finally {
    gate.resolve()
    h.controller.dispose()
  }
})

test("Desktop keeps suggestions per session and generates for background completions", async () => {
  const h = harness({ idleDelayMs: 0 })
  const first = h.session
  const second: Session = {
    id: "session-2",
    serverId: "local",
    directory: "/project-two",
    title: "Test two",
    cost: 0,
    busy: false,
    version: 1,
    messagesVersion: 1,
    status: "idle",
    providerId: "stub",
    modelId: "small",
  }
  h.addSession(second)
  try {
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")

    h.route(second)
    expect(h.ghost).toBeUndefined()
    h.route(first)
    expect(h.ghost).toBe("run the tests")
    expect(h.rpcCalls).toHaveLength(1)

    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-2" },
    })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.ghost).toBe("run the tests")

    h.route(second)
    expect(h.ghost).toBe("run the tests")
    h.route(first)
    expect(h.ghost).toBe("run the tests")
    expect(h.rpcCalls).toHaveLength(2)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop clears and blocks suggestions while a session is reverted", async () => {
  const h = harness({ idleDelayMs: 0 })
  try {
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(h.ghost).toBe("run the tests")
    expect(h.rpcCalls).toHaveLength(1)

    h.serverEvents.fire({
      type: "session.revert.staged",
      serverId: "local",
      data: { sessionID: "session-1", revert: { messageID: "a-0" } },
    })
    expect(h.ghost).toBeUndefined()
    h.text = "restored previous message"
    h.text = ""
    expect(h.ghost).toBeUndefined()

    h.setMessages(turnMessages("revert-2"))
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBeUndefined()

    h.changeSession({ ...h.session, status: "idle" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBeUndefined()

    h.serverEvents.fire({
      type: "session.revert.cleared",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop treats documented revert events as authoritative and internal revert as startup fallback", async () => {
  const h = harness({ idleDelayMs: 0 })
  const fire = (type: string, data: unknown) =>
    h.serverEvents.fire({ type, serverId: "local", data })
  try {
    h.changeSession({ ...h.session, revert: { messageID: "a-0" } } as Session & { revert?: unknown })
    fire("session.execution.succeeded", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()

    fire("session.revert.cleared", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop resumes suggestions after a new execution replaces a staged revert", async () => {
  const h = harness({ idleDelayMs: 0 })
  const fire = (type: string, data: unknown) =>
    h.serverEvents.fire({ type, serverId: "local", data })
  try {
    fire("session.execution.succeeded", { sessionID: "session-1" })
    await tick(20)
    expect(h.ghost).toBe("run the tests")
    expect(h.rpcCalls).toHaveLength(1)

    fire("session.revert.staged", { sessionID: "session-1", revert: { messageID: "a-0" } })
    expect(h.ghost).toBeUndefined()

    h.updateSession({ revert: undefined })
    fire("session.execution.started", { sessionID: "session-1" })
    h.setMessages(turnMessages("revert-replaced"))
    fire("session.execution.succeeded", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop reloads plugin options after config.updated", async () => {
  const h = harness({ idleDelayMs: 0 })
  try {
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(20)
    expect(h.rpcCalls[0]?.model).toEqual({ providerID: "stub", id: "small" })
    expect(h.ghost).toBe("run the tests")

    h.setServerOptions({
      model: "other/model",
      idleDelayMs: 0,
      acceptKeys: ["tab", "right", "ctrl+enter"],
      maxChars: 200,
    })
    h.serverEvents.fire({ type: "config.updated", serverId: "local", data: {} })
    await tick(150)
    expect(h.rpcCalls.at(-1)?.model).toEqual({ providerID: "other", id: "model" })
    expect(h.commands.filter((command) => command.bind).map((command) => command.bind).sort()).toEqual(["ctrl+enter", "right", "tab"])
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})
