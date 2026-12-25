import { expect, test } from "bun:test"
import { createGuiController } from "./controller"
import { isDisabledDirectory, parseDisabledPaths } from "../src/paths"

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

const BACKUP = {
  ...MODEL,
  providerID: "backup",
  id: "fast",
  name: "Fast",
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
  resolvePathsFail?: boolean
  resolvePathsDirectory?: string
  resolvePathsDisabled?: boolean
  resolvePathsGates?: Array<ReturnType<typeof deferred<void>>>
  resolvePathsResults?: Array<{ paths: string[]; directory?: string; disabled?: boolean }>
  optionsGates?: Array<ReturnType<typeof deferred<void>>>
  serverOptionsByServer?: Record<string, Record<string, unknown>>
  models?: unknown[]
  rpcFailures?: Array<{ status: number; error?: string; text?: string; json?: unknown }>
  httpError?: "message" | "agent" | "model"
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
  const rpcCalls: Array<{ model: { providerID: string; id: string; variant?: string }; prompt: string; requestID?: string }> = []
  const rpcCancels: unknown[] = []
  const resolvePathInputs: unknown[] = []
  const resolvePathOptions: unknown[] = []
  const rpcOptions: unknown[] = []
  const requests = { message: 0, model: 0, agent: 0 }
  let rpcGate: ReturnType<typeof deferred<void>> | undefined
  let rpcText = "run the tests"
  let rpcGenerateFail = false
  let failGhost = false
  let resolvePathCalls = 0
  let optionCalls = 0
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
      if (failGhost) throw new Error("display unavailable")
      ghost = value
      ghostWrites.push(value)
    },
    ClearGhostText: () => {
      if (failGhost) throw new Error("display unavailable")
      ghost = undefined
      ghostWrites.push(undefined)
    },
    TextChanged: textChanged.signal,
    FocusChanged: focusChanged.signal,
  } as unknown as ComposerService
  const server = {
    async RequestAsync<T>(_method: "GET", path: string) {
      const kind = path.includes("/message") ? "message" : path === "/api/agent" ? "agent" : path === "/api/model" ? "model" : undefined
      if (kind === "message") requests.message++
      if (kind === "agent") requests.agent++
      if (kind === "model") requests.model++
      if (kind && config.httpError === kind) {
        return { ok: false, status: 500, text: "boom", error: "boom", json: undefined as T } satisfies ServerResponse<T>
      }
      let data: unknown
      if (kind === "message") data = messages
      else if (kind === "agent") data = []
      else if (kind === "model") data = config.models ?? [MODEL]
      return { ok: true, status: 200, text: "", json: { data } as T } satisfies ServerResponse<T>
    },
    async RpcAsync<T>(rpcId: string, _method: string, input?: unknown, options?: unknown) {
      if (rpcId === "ghost") rpcOptions.push({ method: _method, options })
      if (_method === "cancel") {
        rpcCancels.push(input)
        return { ok: true, status: 200, text: "", json: { output: { cancelled: true } } as T } satisfies ServerResponse<T>
      }
      if (_method === "resolvePaths") {
        const call = resolvePathCalls++
        resolvePathInputs.push(input)
        resolvePathOptions.push(options)
        if (config.resolvePathsGate) await config.resolvePathsGate.promise
        if (config.resolvePathsGates?.[call]) await config.resolvePathsGates[call].promise
        if (config.resolvePathsFail) {
          return { ok: false, status: 500, text: "boom", error: "resolve failed", json: undefined as T } satisfies ServerResponse<T>
        }
        const response = config.resolvePathsResults?.[call]
        const paths = response?.paths ?? config.resolvePaths
          ?? parseDisabledPaths(((input as { paths?: unknown }).paths as unknown[]).filter((value): value is string => typeof value === "string")).paths
        const directory = response?.directory ?? config.resolvePathsDirectory ?? (input as { directory?: string }).directory
        const disabled = response?.disabled ?? config.resolvePathsDisabled ?? (directory ? paths.length > 0 && isDisabledDirectory(directory, paths) : undefined)
        return {
          ok: true,
          status: 200,
          text: "",
          json: { output: { paths, invalid: [], ...(directory ? { directory } : {}), ...(disabled !== undefined ? { disabled } : {}) } } as T,
        } satisfies ServerResponse<T>
      }
      if (_method === "options") {
        const call = optionCalls++
        if (config.optionsGates?.[call]) await config.optionsGates[call].promise
        const serverId = (options as { server?: string } | undefined)?.server ?? "local"
        const optionsForServer = config.serverOptionsByServer?.[serverId] ?? config.serverOptions ?? serverOptions
        return {
          ok: true,
          status: 200,
          text: "",
          json: { output: { options: optionsForServer } } as T,
        } satisfies ServerResponse<T>
      }
      rpcCalls.push(input as (typeof rpcCalls)[number])
      if (rpcGate) await rpcGate.promise
      const declaredFailure = config.rpcFailures?.shift()
      if (declaredFailure) {
        return {
          ok: false,
          status: declaredFailure.status,
          text: declaredFailure.text ?? (declaredFailure.json === undefined ? "" : JSON.stringify(declaredFailure.json)),
          error: declaredFailure.error,
          json: declaredFailure.json as T,
        } satisfies ServerResponse<T>
      }
      if (rpcGenerateFail) {
        return { ok: false, status: 500, text: "boom", error: "generate failed", json: undefined as T } satisfies ServerResponse<T>
      }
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
    rpcCancels,
    resolvePathInputs,
    resolvePathOptions,
    rpcOptions,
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
    setFailGhost(value: boolean) {
      failGhost = value
    },
    setRpcGenerateFail(value: boolean) {
      rpcGenerateFail = value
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

test("shows ghost text after a finished turn, hides while typing, restores when empty, and accept clears it", async () => {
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
    expect(h.ghost).toBeUndefined()
    expect(enabled(h.commands[0])).toBe(false)
    expect(h.commands[0]?.run()).toBe(false)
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

test("Desktop resolves canonical paths and directory state through the server RPC", async () => {
  const h = harness(
    { disabledPaths: ["~/secret"], idleDelayMs: 0 },
    { resolvePaths: ["/home/user/secret"] },
  )
  try {
    h.updateSession({ directory: "/home/user/secret/sub" })
    await tick(20)
    expect(h.resolvePathInputs.at(-1)).toEqual({ paths: ["~/secret"], directory: "/home/user/secret/sub" })
    expect(h.resolvePathOptions.at(-1)).toMatchObject({ server: "local", directory: "/home/user/secret/sub" })
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
    await h.suggest!.run("doctor")
    expect(h.alerts.at(-1)?.body).toBe("Suggestions are disabled for this directory.")

    h.updateSession({ directory: "/project" })
    await tick(10)
    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-1" },
    })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.rpcCalls[0]).toMatchObject({ directory: "/project" })
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop follows shared session event policy and recovers after compaction", async () => {
  const h = harness({ idleDelayMs: 0 })
  const fire = (type: string, data: unknown) =>
    h.serverEvents.fire({ type, serverId: "local", data })
  try {
    fire("session.execution.failed", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()

    fire("session.execution.succeeded", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")

    fire("session.idle", { sessionID: "session-1" })
    fire("session.status", { sessionID: "session-1", status: { type: "idle" } })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)

    fire("session.compaction.started", { sessionID: "session-1" })
    expect(h.ghost).toBeUndefined()
    fire("session.compaction.ended", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.ghost).toBe("run the tests")

    fire("session.compaction.started", { sessionID: "session-1" })
    expect(h.ghost).toBeUndefined()
    fire("session.compaction.failed", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(3)
    expect(h.ghost).toBe("run the tests")

    fire("session.execution.interrupted", { sessionID: "session-1" })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(3)

    fire("session.status", { sessionID: "session-1", status: { type: "busy" } })
    expect(h.ghost).toBeUndefined()
    fire("session.deleted", { sessionID: "session-1" })
    expect(h.ghost).toBeUndefined()
    expect(h.rpcCalls).toHaveLength(3)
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

test("Desktop discards suggestions on route change and ignores background completions", async () => {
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
    expect(h.ghost).toBeUndefined()
    expect(h.rpcCalls).toHaveLength(1)

    h.serverEvents.fire({
      type: "session.execution.succeeded",
      serverId: "local",
      data: { sessionID: "session-2" },
    })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBeUndefined()

    h.serverEvents.fire({
      type: "session.execution.succeeded",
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
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.commands.filter((command) => command.bind).map((command) => command.bind).sort()).toEqual(["ctrl+enter", "right", "tab"])
    expect(h.ghost).toBeUndefined()
    h.setMessages(turnMessages("options-turn"))
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls.at(-1)?.model).toEqual({ providerID: "other", id: "model" })
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})


test("Desktop fails closed when disabledPaths cannot be resolved", async () => {
  const h = harness({ disabledPaths: ["~/secret"], idleDelayMs: 0 }, { resolvePathsFail: true })
  try {
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
    expect(h.toasts.some((toast) => toast.description.includes("disabledPaths"))).toBe(true)
    await h.suggest!.run("doctor")
    expect(h.alerts.at(-1)?.body).toBe("Suggestions are disabled for this directory.")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop ignores stale resolvePaths responses after options reload", async () => {
  const stale = deferred<void>()
  const fresh = deferred<void>()
  const h = harness(
    { disabledPaths: ["/other"], idleDelayMs: 0 },
    {
      resolvePathsGates: [stale, fresh],
      resolvePathsResults: [
        { paths: ["/other"], directory: "/project", disabled: false },
        { paths: ["/project"], directory: "/project", disabled: true },
      ],
    },
  )
  try {
    await tick(1)
    h.setServerOptions({ model: "stub/small", idleDelayMs: 0, acceptKeys: ["tab", "right"], maxChars: 200, disabledPaths: ["/project"] })
    h.serverEvents.fire({ type: "config.updated", serverId: "local", data: {} })
    await tick(120)
    fresh.resolve()
    await tick(20)
    stale.resolve()
    await tick(20)
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
  } finally {
    stale.resolve()
    fresh.resolve()
    h.controller.dispose()
  }
})

test("Desktop surfaces HTTP failures for messages, agents, and models", async () => {
  for (const kind of ["message", "agent", "model"] as const) {
    const h = harness({ idleDelayMs: 0, ...(kind === "message" ? {} : { model: undefined }) }, { httpError: kind })
    try {
      h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
      await tick(30)
      expect(h.rpcCalls).toHaveLength(0)
      expect(h.ghost).toBeUndefined()
      expect(h.toasts.length).toBeGreaterThan(0)
      await h.suggest!.run("log")
      expect(h.alerts.at(-1)?.body).toContain("boom")
    } finally {
      h.controller.dispose()
    }
  }
})

test("Desktop typing during debounce cancels pending generation", async () => {
  const h = harness({ idleDelayMs: 30 })
  try {
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(5)
    h.text = "typing before debounce"
    await tick(60)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
    h.text = ""
    expect(h.ghost).toBeUndefined()
    expect(h.rpcCalls).toHaveLength(0)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop retries failed ghost display and blocks accepting an invisible ghost", async () => {
  const h = harness({ idleDelayMs: 0 })
  try {
    h.setFailGhost(true)
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBeUndefined()
    expect(enabled(h.commands[0])).toBe(false)
    expect(h.toasts.some((toast) => toast.description.includes("display failed"))).toBe(true)
    h.setFailGhost(false)
    h.text = ""
    expect(h.ghost).toBe("run the tests")
    expect(enabled(h.commands[0])).toBe(true)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop resets the generation warning after options reload", async () => {
  const h = harness({ idleDelayMs: 0 })
  try {
    h.setRpcGenerateFail(true)
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    const warnings = () => h.toasts.filter((toast) => toast.description.includes("Suggestions unavailable")).length
    expect(warnings()).toBe(1)
    h.setServerOptions({ model: "other/model", idleDelayMs: 0, acceptKeys: ["tab", "right"], maxChars: 200 })
    h.serverEvents.fire({ type: "config.updated", serverId: "local", data: {} })
    await tick(150)
    expect(h.rpcCalls).toHaveLength(1)
    expect(warnings()).toBe(1)
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls.at(-1)?.model).toEqual({ providerID: "other", id: "model" })
    expect(warnings()).toBe(2)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop doctor stops when the routed session location becomes disabled", async () => {
  const h = harness({ disabledPaths: ["/private-project"], idleDelayMs: 0 })
  const gate = deferred<void>()
  h.setRpcGate(gate)
  try {
    const check = h.suggest!.run("doctor")
    for (let index = 0; index < 20 && h.rpcCalls.length === 0; index++) await tick(5)
    expect(h.rpcCalls).toHaveLength(1)
    h.updateSession({ directory: "/private-project/sub" })
    await tick(20)
    gate.resolve()
    await check
    expect(h.alerts.at(-1)?.body).toBe("Suggestions are disabled for this directory.")
  } finally {
    gate.resolve()
    h.controller.dispose()
  }
})

test("Desktop schedules a succeeded event that arrives while status is still busy", async () => {
  const h = harness({ idleDelayMs: 20 })
  try {
    h.updateSession({ status: "busy" })
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(5)
    h.updateSession({ status: "idle" })
    await tick(50)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop options reloads target the routed session server and ignore other servers", async () => {
  const h = harness({ idleDelayMs: 0 })
  const other: Session = {
    id: "session-2",
    serverId: "other",
    directory: "/remote-project",
    title: "Remote",
    cost: 0,
    busy: false,
    version: 1,
    messagesVersion: 1,
    status: "idle",
    providerId: "stub",
    modelId: "small",
  }
  h.addSession(other)
  try {
    await tick(20)
    h.route(other)
    await tick(50)
    const optionsCalls = () => h.rpcOptions.filter((entry) => (entry as { method?: string }).method === "options")
    expect(optionsCalls().at(-1)).toMatchObject({ method: "options", options: { server: "other", directory: "/remote-project" } })
    const before = optionsCalls().length
    h.serverEvents.fire({ type: "config.updated", serverId: "local", data: {} })
    await tick(150)
    expect(optionsCalls()).toHaveLength(before)
    h.serverEvents.fire({ type: "config.updated", serverId: "other", data: {} })
    await tick(150)
    expect(optionsCalls().length).toBeGreaterThan(before)
    expect(optionsCalls().at(-1)).toMatchObject({ method: "options", options: { server: "other", directory: "/remote-project" } })
  } finally {
    h.controller.dispose()
  }
})

test("Desktop doctor stops when the routed session directory changes", async () => {
  const h = harness({ disabledPaths: ["/secret"], idleDelayMs: 0 })
  const gate = deferred<void>()
  h.setRpcGate(gate)
  try {
    const check = h.suggest!.run("doctor")
    for (let index = 0; index < 20 && h.rpcCalls.length === 0; index++) await tick(5)
    expect(h.rpcCalls).toHaveLength(1)
    h.updateSession({ directory: "/allowed-other" })
    await tick(20)
    gate.resolve()
    await check
    expect(h.alerts.at(-1)?.body).toContain("Session changed during the model check.")
  } finally {
    gate.resolve()
    h.controller.dispose()
  }
})

test("Desktop retains a busy completion until status becomes idle after the debounce", async () => {
  const h = harness({ idleDelayMs: 0 })
  try {
    h.updateSession({ status: "busy" })
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(0)
    h.updateSession({ status: "idle" })
    await tick(40)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBe("run the tests")
  } finally {
    h.controller.dispose()
  }
})

test("Desktop refreshes options for the routed server on session switch", async () => {
  const h = harness({ idleDelayMs: 0 })
  const other: Session = {
    id: "session-2",
    serverId: "other",
    directory: "/remote-project",
    title: "Remote",
    cost: 0,
    busy: false,
    version: 1,
    messagesVersion: 1,
    status: "idle",
    providerId: "stub",
    modelId: "small",
  }
  h.addSession(other)
  try {
    await tick(20)
    h.route(other)
    await tick(50)
    const optionCall = h.rpcOptions.filter((entry) => (entry as { method?: string }).method === "options").at(-1)
    expect(optionCall).toMatchObject({ method: "options", options: { server: "other", directory: "/remote-project" } })
  } finally {
    h.controller.dispose()
  }
})

test("Desktop ignores stale options responses after a route switch", async () => {
  const stale = deferred<void>()
  const fresh = deferred<void>()
  const h = harness(
    { idleDelayMs: 0 },
    {
      optionsGates: [stale, fresh],
      serverOptionsByServer: {
        other: { model: "other/model", idleDelayMs: 0, acceptKeys: ["tab", "right"], maxChars: 200 },
      },
    },
  )
  const other: Session = {
    id: "session-2",
    serverId: "other",
    directory: "/remote-project",
    title: "Remote",
    cost: 0,
    busy: false,
    version: 1,
    messagesVersion: 1,
    status: "idle",
    providerId: "stub",
    modelId: "small",
  }
  h.addSession(other)
  try {
    await tick(20)
    h.serverEvents.fire({ type: "config.updated", serverId: "local", data: {} })
    await tick(120)
    h.route(other)
    await tick(20)
    fresh.resolve()
    await tick(30)
    stale.resolve()
    await tick(30)
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "other", data: { sessionID: "session-2" } })
    await tick(40)
    expect(h.rpcCalls.at(-1)?.model).toEqual({ providerID: "other", id: "model" })
    expect(h.ghost).toBe("run the tests")
  } finally {
    stale.resolve()
    fresh.resolve()
    h.controller.dispose()
  }
})
test("Desktop restores structured provider errors from declared RPC failures", async () => {
  const failure = {
    status: 400,
    error: "RPC call failed",
    json: {
      _tag: "RpcError",
      type: "generation_failed",
      message: "blocked by content filter",
      data: {
        message: "blocked by content filter",
        tag: "ProviderRequestError",
        name: "ProviderRequestError",
        reason: "content_filter",
        status: 403,
      },
    },
  }
  const h = harness({ idleDelayMs: 0 }, { rpcFailures: [failure] })
  try {
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBeUndefined()
    expect(h.toasts.some((toast) => toast.description.includes("blocked by content filter"))).toBe(true)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop does not fall through on a content-filter RPC failure", async () => {
  const failure = {
    status: 400,
    error: "RPC call failed",
    json: {
      _tag: "RpcError",
      type: "generation_failed",
      message: "content filter",
      data: {
        message: "content filter",
        tag: "ProviderRequestError",
        name: "ProviderRequestError",
        reason: "content_filter",
        status: 403,
      },
    },
  }
  const h = harness({ idleDelayMs: 0, fallbackModels: ["backup/fast"] }, { rpcFailures: [failure] })
  try {
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.ghost).toBeUndefined()
  } finally {
    h.controller.dispose()
  }
})

test("Desktop ignores structured RPC errors that are not generation_failed", async () => {
  const failure = {
    status: 400,
    error: "RPC call failed",
    json: {
      _tag: "RpcError",
      type: "rpc.internal",
      message: "RPC call failed",
      data: { message: "hidden provider detail", reason: "rate_limit", status: 429 },
    },
  }
  const h = harness({ idleDelayMs: 0 }, { rpcFailures: [failure] })
  try {
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(30)
    expect(h.ghost).toBeUndefined()
    expect(h.toasts.some((toast) => toast.description.includes("hidden provider detail"))).toBe(false)
    expect(h.toasts.some((toast) => toast.description.includes("Configure a supported model"))).toBe(true)
  } finally {
    h.controller.dispose()
  }
})

test("Desktop applies declared rate-limit errors to fallback cooldowns", async () => {
  const failure = {
    status: 400,
    error: "RPC call failed",
    json: {
      _tag: "RpcError",
      type: "generation_failed",
      message: "slow down",
      data: {
        message: "slow down",
        tag: "ProviderRequestError",
        name: "ProviderRequestError",
        reason: "rate_limit",
        status: 429,
        retryAfterMs: 1200,
      },
    },
  }
  const h = harness({ idleDelayMs: 0, fallbackModels: ["backup/fast"] }, { models: [MODEL, BACKUP], rpcFailures: [failure] })
  try {
    const event = () => h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    event()
    await tick(30)
    expect(h.rpcCalls.map((call) => call.model)).toEqual([
      { providerID: "stub", id: "small" },
      { providerID: "backup", id: "fast" },
    ])
    expect(h.ghost).toBe("run the tests")
    h.setMessages(turnMessages("after-cooldown"))
    event()
    await tick(30)
    expect(h.rpcCalls).toHaveLength(3)
    expect(h.rpcCalls.at(-1)?.model).toEqual({ providerID: "backup", id: "fast" })
  } finally {
    h.controller.dispose()
  }
})

test("Desktop aborts an in-flight generation and cancels the server request on typing", async () => {
  const h = harness({ idleDelayMs: 0 })
  const gate = deferred<void>()
  h.setRpcGate(gate)
  try {
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(20)
    expect(h.rpcCalls).toHaveLength(1)
    h.text = "draft"
    await tick(5)
    expect(h.rpcCancels).toHaveLength(1)
    expect(h.rpcCancels[0]).toMatchObject({ requestID: h.rpcCalls[0]?.requestID, directory: "/project" })
    gate.resolve()
    await tick(30)
    expect(h.ghost).toBeUndefined()
    expect(h.rpcCalls).toHaveLength(1)
  } finally {
    gate.resolve()
    h.controller.dispose()
  }
})

test("Desktop clearing a draft to empty cancels pending generation", async () => {
  const h = harness({ idleDelayMs: 30 })
  try {
    h.text = "draft"
    h.serverEvents.fire({ type: "session.execution.succeeded", serverId: "local", data: { sessionID: "session-1" } })
    await tick(5)
    h.text = ""
    await tick(60)
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.ghost).toBeUndefined()
  } finally {
    h.controller.dispose()
  }
})
