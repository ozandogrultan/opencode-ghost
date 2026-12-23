import type { LocationRef, ModelInfo } from "@opencode/client"
import { createSuggestCommands } from "../commands"
import {
  createDiagnostics,
  createDisplayTracker,
  createUsage,
  errorDetail,
  formatDiagnostic,
  type DiagnosticEntry,
} from "../diagnostics"
import { checkModelAvailability } from "../doctor"
import { SuggestionModelError } from "../errors"
import { eventSessionID, sessionEventAction } from "../events"
import { createFallbacks } from "../fallback"
import { runSuggestion } from "../generation"
import {
  invalidDisabledPaths,
  invalidFallbackModels,
  removedOptionKeys,
  resolveOptions,
  stableStringify,
} from "../options"
import { isDisabledDirectory, parseDisabledPaths } from "../paths-browser"
import { createMemoryGhostState, initialGhostState, type GhostRuntimeState, type GhostStateStorage } from "../state"
import { createMissingModels } from "../stateless"
import { createCatalog, graphemeLength } from "../text"
import { createTurnTracker, type TranscriptMessage } from "../transcript"
import type {
  GuiCommandContribution,
  GuiComposerService,
  GuiContext,
  GuiDialogService,
  GuiServerResponse,
  GuiServerService,
  GuiSession,
  GuiSessionsService,
  GuiStoreService,
  GuiToastService,
} from "./types"

const REQUEST_TIMEOUT_SECONDS = 20
const RPC_TIMEOUT_SECONDS = 30

type Suggestion = { sessionKey: string; sessionID: string; text: string; model: string }
type GuiMessage = TranscriptMessage & { id?: string }
type GuiLocation = LocationRef & { serverId?: string }
type Prediction = { timer?: ReturnType<typeof setTimeout>; controller?: AbortController; runId: number }

function sessionKey(session: GuiSession): string {
  return `${session.serverId}\n${session.id}`
}

function statusOf(session: GuiSession): string {
  return session.status ?? (session.busy ? "busy" : "idle")
}

function payload<T>(response: GuiServerResponse<T>): T | undefined {
  if (!response.ok) return undefined
  const body: unknown = response.json
  if (body !== null && typeof body === "object" && "data" in body) return (body as { data: T }).data
  return body as T | undefined
}

function locationFor(session: GuiSession): GuiLocation {
  return { directory: session.directory, serverId: session.serverId } as GuiLocation
}

function sessionPromptInfo(session: GuiSession) {
  return {
    ...(session.providerId ? { model: { providerID: session.providerId } } : {}),
    ...(session.agent ? { agent: session.agent } : {}),
  }
}

function getService<T>(ctx: GuiContext, name: string): T | undefined {
  try {
    const service = (ctx.GetService as (name: string) => unknown)(name)
    return service && typeof service === "object" ? (service as T) : undefined
  } catch {
    return undefined
  }
}

function rawDisabledPaths(options: Readonly<Record<string, unknown>>): string[] {
  const value = (options as { disabledPaths?: unknown }).disabledPaths
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

export function createGuiController(ctx: GuiContext): { dispose(): void } {
  const sessions = ctx.GetService("Sessions") as GuiSessionsService
  const server = ctx.GetService("Server") as GuiServerService
  const composer = ctx.GetService("Composer") as GuiComposerService
  const toast = ctx.GetService("Toast") as GuiToastService
  const dialog = getService<GuiDialogService>(ctx, "Dialog")

  let rawOptions: Readonly<Record<string, unknown>> = ctx.options
  const opts = resolveOptions(rawOptions, parseDisabledPaths)
  const notify = (description: string, variant: "default" | "error" = "default") =>
    toast.Show({ title: "Ghost", description, variant, duration: 8000 })
  const notifyOptionWarnings = (raw: Readonly<Record<string, unknown>>) => {
    const removed = removedOptionKeys(raw)
    if (removed.length > 0) notify(`Unsupported options ignored: ${removed.join(", ")}`)
    const invalidFallbacks = invalidFallbackModels(raw)
    if (invalidFallbacks.length > 0) notify(`Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`)
    const invalidPaths = invalidDisabledPaths(raw, parseDisabledPaths)
    if (invalidPaths.length > 0) notify(`Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`)
  }
  notifyOptionWarnings(rawOptions)

  const storeService = getService<GuiStoreService>(ctx, "Store")
  const storeValue = storeService && typeof storeService.Value === "function"
    ? storeService.Value<GhostRuntimeState>("state", initialGhostState(opts))
    : undefined
  const stateStorage: GhostStateStorage = storeValue
    ? {
        get: () => storeValue.Get(),
        update: (mutation) => {
          const draft = { ...storeValue.Get() }
          mutation(draft)
          storeValue.Set(draft)
        },
      }
    : createMemoryGhostState(initialGhostState(opts))

  const fallbacks = createFallbacks()
  const missingModels = createMissingModels()
  const diagnostics = createDiagnostics()
  const displayLog = createDiagnostics()
  const usage = createUsage()
  const turns = createTurnTracker()
  const suggestions = new Map<string, Suggestion>()
  const reverted = new Set<string>()
  const predictions = new Map<string, Prediction>()
  let acceptedSuggestions = new WeakSet<Suggestion>()

  let disposed = false
  let warned = false
  let syncWarned = false
  let lastGhost: string | undefined
  let disabledPaths = opts.disabledPaths
  let latestRawDisabledPaths = rawDisabledPaths(rawOptions)
  let pathResolution: Promise<void> = Promise.resolve()
  let optionsReloadTimers: ReturnType<typeof setTimeout>[] = []

  const currentSession = (): GuiSession | null => sessions.Routed()
  const currentKey = (): string | undefined => {
    const session = currentSession()
    return session ? sessionKey(session) : undefined
  }
  const isCurrentKey = (key: string) => currentKey() === key
  const findSession = (sessionID: string, serverID?: string): GuiSession | null => {
    const known = sessions.Get?.(sessionID, serverID)
    if (known) return known
    const routed = currentSession()
    return routed && routed.id === sessionID && (!serverID || routed.serverId === serverID) ? routed : null
  }
  const latestSession = (session: GuiSession): GuiSession =>
    findSession(session.id, session.serverId) ?? session
  const isReverted = (session: GuiSession): boolean => {
    const key = sessionKey(session)
    const state = (session as { revert?: unknown }).revert
    if (state === null) {
      reverted.delete(key)
      return false
    }
    if (state !== undefined) {
      reverted.add(key)
      return true
    }
    return reverted.has(key)
  }
  const isDisabledSession = (session: GuiSession) =>
    disabledPaths.length > 0 && isDisabledDirectory(session.directory, disabledPaths)
  const canGenerate = (session: GuiSession) => {
    const live = latestSession(session)
    return (
      !disposed &&
      stateStorage.get().enabled &&
      !isDisabledSession(live) &&
      !isReverted(live) &&
      statusOf(live) === "idle"
    )
  }
  const canSchedule = (session: GuiSession) => {
    const live = latestSession(session)
    return !disposed && stateStorage.get().enabled && !isReverted(live) && statusOf(live) === "idle"
  }

  const note = (entry: Omit<DiagnosticEntry, "at">) => {
    const recorded = diagnostics.record(entry)
    if (stateStorage.get().debug && recorded.outcome !== "aborted") notify(formatDiagnostic(recorded))
    return recorded
  }
  const displayTracker = createDisplayTracker(displayLog, usage, (entry) => {
    if (stateStorage.get().debug) notify(formatDiagnostic(entry))
  })

  const pickerOpen = () => composer.Picker?.() != null

  const displayStatusFor = (current: Suggestion, session = currentSession()): string => {
    if (!session || current.sessionKey !== sessionKey(session)) return "session changed"
    const status = statusOf(session)
    if (status !== "idle") return `session ${status}`
    if (isReverted(session)) return "session reverted"
    if (!composer.Active()) return "no active composer"
    if (composer.Composing()) return "composer composing"
    if (pickerOpen()) return "composer picker open"
    if (composer.Text() !== "") return "composer not empty"
    return "shown"
  }

  const currentSuggestion = (): Suggestion | undefined => {
    const session = currentSession()
    return session ? suggestions.get(sessionKey(session)) : undefined
  }

  const syncGhost = () => {
    if (disposed) return
    const session = currentSession()
    const current = session ? suggestions.get(sessionKey(session)) : undefined
    const ready =
      !!session &&
      !!current &&
      current.sessionKey === sessionKey(session) &&
      statusOf(session) === "idle" &&
      !isReverted(session) &&
      composer.Active() &&
      !composer.Composing() &&
      !pickerOpen() &&
      composer.Text() === ""
    const desired = ready ? current.text : undefined
    let status = current ? displayStatusFor(current, session) : undefined
    if (desired !== lastGhost) {
      lastGhost = desired
      try {
        if (desired) composer.SetGhostText(desired, { kind: "suggestion" })
        else composer.ClearGhostText()
      } catch (error) {
        status = "display failed"
        notify(`Ghost display failed: ${errorDetail(error)}`, "error")
      }
    }
    displayTracker.track(current ? {
      id: current,
      sessionID: current.sessionID,
      model: current.model,
      chars: graphemeLength(current.text),
      status: status ?? "hidden",
    } : undefined)
  }

  const predictionFor = (key: string): Prediction => {
    let prediction = predictions.get(key)
    if (!prediction) {
      prediction = { runId: 0 }
      predictions.set(key, prediction)
    }
    return prediction
  }

  const interruptPrediction = (key: string) => {
    const prediction = predictions.get(key)
    if (!prediction) return
    if (prediction.timer !== undefined) {
      clearTimeout(prediction.timer)
      prediction.timer = undefined
    }
    prediction.controller?.abort()
    prediction.controller = undefined
    prediction.runId++
  }

  const cancelPredictionForKey = (key: string, clearSuggestion = true) => {
    interruptPrediction(key)
    if (clearSuggestion) suggestions.delete(key)
    if (isCurrentKey(key)) syncGhost()
  }

  const cancelAllPredictions = (clearSuggestions = true) => {
    for (const key of [...predictions.keys()]) interruptPrediction(key)
    if (clearSuggestions) {
      suggestions.clear()
      acceptedSuggestions = new WeakSet<Suggestion>()
    }
    syncGhost()
  }

  const warnGeneration = (error: unknown) => {
    if (warned) return
    warned = true
    const message =
      error instanceof SuggestionModelError ||
      (error instanceof Error && /^(No suggestion model|No default small model|Invalid suggestion model)/.test(error.message))
        ? error.message
        : "Suggestions unavailable. Configure a supported model in the Ghost plugin options."
    notify(message, "error")
  }
  const resetWarning = () => {
    warned = false
  }
  const warnSync = () => {
    if (disposed || syncWarned) return
    syncWarned = true
    notify("Suggestions unavailable: session messages could not sync.", "error")
  }

  const fetchMessages = async (session: GuiSession): Promise<GuiMessage[]> => {
    const response = await server.RequestAsync<unknown>(
      "GET",
      `/api/session/${server.EncodeUri(session.id)}/message?order=desc&limit=${Math.max(30, opts.recentMessages + 5)}`,
      undefined,
      { server: session.serverId, directory: session.directory, timeout: REQUEST_TIMEOUT_SECONDS },
    )
    const data = payload<unknown>(response)
    return Array.isArray(data) ? ([...data].reverse() as GuiMessage[]) : []
  }

  const fetchAgentsAt = async (location: GuiLocation): Promise<unknown[]> => {
    const response = await server.RequestAsync<unknown>("GET", "/api/agent", undefined, {
      server: location.serverId,
      directory: location.directory,
      timeout: REQUEST_TIMEOUT_SECONDS,
    })
    const data = payload<unknown>(response)
    return Array.isArray(data) ? data : []
  }

  const fetchModelsAt = async (location: GuiLocation, signal?: AbortSignal): Promise<ModelInfo[]> => {
    if (signal?.aborted) return []
    const response = await server.RequestAsync<unknown>("GET", "/api/model", undefined, {
      server: location.serverId,
      directory: location.directory,
      timeout: REQUEST_TIMEOUT_SECONDS,
    })
    const data = payload<unknown>(response)
    return Array.isArray(data) ? (data as ModelInfo[]) : []
  }

  const locationRef = (location: GuiLocation) => ({ directory: location.directory }) as never
  const catalog = createCatalog({
    model: {
      list: async (
        input?: { location?: { directory?: string; serverId?: string } },
        requestOptions?: { signal?: AbortSignal },
      ) => {
        const location = {
          directory: input?.location?.directory ?? "",
          ...(input?.location?.serverId ? { serverId: input.location.serverId } : {}),
        } as GuiLocation
        return { location: locationRef(location), data: await fetchModelsAt(location, requestOptions?.signal) }
      },
      default: async () => ({ location: locationRef({ directory: "" } as GuiLocation), data: null }),
    },
  })

  const rpcGenerate = async (
    session: GuiSession,
    input: { prompt: string; model: { providerID: string; id: string; variant?: string } },
    requestOptions?: { signal?: AbortSignal },
  ): Promise<{ text: string }> => {
    if (requestOptions?.signal?.aborted) throw requestOptions.signal.reason ?? new Error("Aborted")
    const response = await server.RpcAsync<{ output?: { text?: unknown } }>(
      "ghost",
      "generate",
      {
        prompt: input.prompt,
        model: {
          providerID: input.model.providerID,
          id: input.model.id,
          ...(input.model.variant ? { variant: input.model.variant } : {}),
        },
      },
      { server: session.serverId, directory: session.directory, timeout: RPC_TIMEOUT_SECONDS },
    )
    if (!response.ok) {
      const error = new Error(response.error ?? `Ghost RPC failed (HTTP ${response.status})`) as Error & { statusCode?: number }
      error.statusCode = response.status
      throw error
    }
    const body = response.json as { output?: { text?: unknown }; data?: { text?: unknown }; text?: unknown } | undefined
    const text = body?.output?.text ?? body?.data?.text ?? body?.text
    if (typeof text !== "string") throw new Error("Ghost RPC returned no text")
    return { text }
  }

  const clientFor = (session: GuiSession) => {
    const location = locationFor(session)
    return {
      model: {
        list: async (_input?: unknown, options?: { signal?: AbortSignal }) => ({
          location: locationRef(location),
          data: await fetchModelsAt(location, options?.signal),
        }),
        default: async (_args: unknown, options?: { signal?: AbortSignal }) => {
          const models = await fetchModelsAt(location, options?.signal)
          return {
            location: locationRef(location),
            data:
              session.providerId && session.modelId
                ? (models.find((item) => item.providerID === session.providerId && item.id === session.modelId) ?? null)
                : null,
          }
        },
      },
      agent: { list: async () => ({ location: locationRef(location), data: (await fetchAgentsAt(location)) as never[] }) },
      generate: { text: (input: { prompt: string; model: { providerID: string; id: string; variant?: string } }, options?: { signal?: AbortSignal }) => rpcGenerate(session, input, options) },
    }
  }

  const resolveDisabledPaths = async () => {
    disabledPaths = opts.disabledPaths
    if (latestRawDisabledPaths.length === 0) {
      syncGhost()
      return
    }
    try {
      const response = await server.RpcAsync<{ output?: { paths?: unknown; invalid?: unknown } }>(
        "ghost",
        "resolvePaths",
        { paths: latestRawDisabledPaths },
        { timeout: RPC_TIMEOUT_SECONDS },
      )
      const body = response.ok
        ? (response.json as { output?: { paths?: unknown }; data?: { paths?: unknown }; paths?: unknown } | undefined)
        : undefined
      const output = body?.output ?? body?.data ?? body
      if (output && Array.isArray(output.paths)) {
        disabledPaths = output.paths.filter((value): value is string => typeof value === "string")
        syncGhost()
      }
    } catch {
      // Keep the browser-safe paths when the server cannot resolve them.
    }
  }

  const generate = async (session: GuiSession, signal: AbortSignal, run: number, prediction: Prediction): Promise<void> => {
    await pathResolution
    const live = latestSession(session)
    if (signal.aborted || run !== prediction.runId || !canGenerate(live)) return
    const key = sessionKey(live)
    const result = await runSuggestion({
      sessionID: live.id,
      location: locationFor(live),
      session: sessionPromptInfo(live) as Parameters<typeof runSuggestion>[0]["session"],
      opts,
      modelOverride: stateStorage.get().model,
      client: clientFor(live) as unknown as Parameters<typeof runSuggestion>[0]["client"],
      catalog,
      fallbacks,
      missingModels,
      signal,
      allowed: () => !disposed && run === prediction.runId && canGenerate(latestSession(live)),
      loadMessages: () => fetchMessages(live),
      claimTurn: (messages) => turns.claim(key, messages),
      onNewTurn: () => {
        if (suggestions.delete(key) && isCurrentKey(key)) syncGhost()
      },
      onIneligible: () => cancelPredictionForKey(key),
      record: note,
      warnGeneration,
      warnSync,
    })
    if (signal.aborted || run !== prediction.runId) return
    if (result.suggestion) {
      suggestions.set(key, { sessionKey: key, ...result.suggestion })
      if (isCurrentKey(key)) syncGhost()
    }
  }

  const predict = async (session: GuiSession): Promise<void> => {
    const live = latestSession(session)
    if (!canSchedule(live)) return
    const key = sessionKey(live)
    const prediction = predictionFor(key)
    if (prediction.timer !== undefined) {
      clearTimeout(prediction.timer)
      prediction.timer = undefined
    }
    if (prediction.controller !== undefined) {
      prediction.controller.abort()
      turns.clear(key)
    }
    const run = ++prediction.runId
    const current = new AbortController()
    prediction.controller = current
    try {
      await generate(live, current.signal, run, prediction)
    } finally {
      if (prediction.controller === current) prediction.controller = undefined
    }
  }

  const schedulePrediction = (session: GuiSession) => {
    if (!canSchedule(session)) return
    const live = latestSession(session)
    const key = sessionKey(live)
    const prediction = predictionFor(key)
    if (prediction.controller !== undefined) return
    if (prediction.timer !== undefined) clearTimeout(prediction.timer)
    prediction.timer = setTimeout(() => {
      prediction.timer = undefined
      void predict(live)
    }, opts.idleDelayMs)
  }

  const canAccept = (session: GuiSession | null = currentSession()): boolean => {
    if (disposed || !stateStorage.get().enabled || !session) return false
    if (dialog?.AnyOpen?.()) return false
    if (statusOf(session) !== "idle" || isReverted(session) || !composer.Active() || composer.Composing() || pickerOpen() || composer.Text() !== "") return false
    const current = suggestions.get(sessionKey(session))
    return !!current && current.sessionKey === sessionKey(session)
  }

  const accept = (requireFocus: boolean): boolean => {
    const session = currentSession()
    if (!canAccept(session) || !session) return false
    if (requireFocus && !composer.Focused()) return false
    const current = currentSuggestion()
    if (!current) return false
    try {
      if (!acceptedSuggestions.has(current)) {
        acceptedSuggestions.add(current)
        usage.count(current.model, "accepted")
      }
      composer.InsertText(current.text)
      composer.Focus()
      composer.ClearGhostText()
      lastGhost = undefined
      return true
    } catch (error) {
      notify(`Ghost insert failed: ${errorDetail(error)}`, "error")
      return false
    }
  }

  const checkModels = async (signal: AbortSignal): Promise<string[]> => {
    await pathResolution
    const session = currentSession()
    if (!session) return ["Open a session before running /suggest doctor."]
    if (isDisabledSession(session)) return ["Suggestions are disabled for this directory."]
    const allowed = () => !disposed && isCurrentKey(sessionKey(session)) && !isDisabledSession(session)
    return checkModelAvailability({
      opts,
      modelOverride: stateStorage.get().model,
      location: locationFor(session),
      session: sessionPromptInfo(session) as Parameters<typeof checkModelAvailability>[0]["session"],
      client: clientFor(session) as unknown as Parameters<typeof checkModelAvailability>[0]["client"],
      catalog,
      missingModels,
      fallbacks,
      signal,
      allowed,
      stop: () => (isDisabledSession(session) ? ["Suggestions are disabled for this directory."] : []),
    })
  }

  const commands = createSuggestCommands({
    options: opts,
    state: stateStorage,
    catalog,
    missingModels,
    fallbacks,
    usage,
    diagnostics,
    displayLog,
    location: () => {
      const session = currentSession()
      return session ? locationFor(session) : {}
    },
    live: () => {
      const session = currentSession()
      const current = currentSuggestion()
      return [
        `route ${session ? "session" : "home"}`,
        `suggestion ${current ? `retained (${graphemeLength(current.text)} chars)` : "none"}`,
        `display ${current ? displayStatusFor(current, session) : "n/a"}`,
        `focused ${composer.Active() ? (composer.Focused() ? "yes" : "no") : "n/a"}`,
        `mode ${composer.Active() ? "composer" : "no composer"}`,
      ].join("\n")
    },
    toast: (message, variant) => notify(message, variant === "warning" ? "error" : "default"),
    alert: async (title, message) => {
      if (dialog?.AlertAsync) await dialog.AlertAsync({ title, body: message })
      else notify(`${title}: ${message}`)
    },
    clearSuggestion: () => cancelAllPredictions(true),
    onEnabled: () => {
      const session = currentSession()
      if (!session) return
      turns.clear(sessionKey(session))
      void predict(session)
    },
    resetWarning,
    doctor: checkModels,
  })

  const acceptContributions: Array<{ Withdraw?(): void }> = []
  const registerAcceptCommands = () => {
    for (const contribution of acceptContributions) contribution.Withdraw?.()
    acceptContributions.length = 0
    opts.acceptKeys.forEach((key, index) => {
      const id = index === 0 ? "accept" : `accept-${key}`
      const result = ctx.AddCommand({
        id,
        title: "Accept Ghost suggestion",
        description: "Fill the empty composer with the predicted next message",
        section: "prompt",
        bind: key,
        editable: true,
        ...(index > 0 ? { hidden: true } : {}),
        enabled: () => canAccept(sessions.Routed()),
        run: () => (accept(true) ? undefined : false),
      })
      if (result && typeof result === "object" && "Withdraw" in result && typeof result.Withdraw === "function") {
        acceptContributions.push(result as GuiCommandContribution)
      }
    })
  }
  registerAcceptCommands()
  ctx.AddCommand({
    id: "suggest",
    title: "Prompt suggestions",
    description: "Toggle, configure, debug or check Ghost prompt suggestions",
    section: "prompt",
    slash: { name: "suggest", arguments: true },
    run: (input) => commands.run(input),
  })

  const fetchReloadedOptions = async () => {
    try {
      const response = await server.RpcAsync<{ output?: { options?: unknown }; data?: { options?: unknown }; options?: unknown }>(
        "ghost",
        "options",
        {},
        { timeout: RPC_TIMEOUT_SECONDS },
      )
      if (!response.ok) return
      const body = response.json
      const output = body?.output ?? body?.data ?? body
      const raw = output && typeof output === "object" ? output.options : undefined
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return
      if (stableStringify(raw) === stableStringify(rawOptions)) return
      applyOptions(raw as Readonly<Record<string, unknown>>)
    } catch {
      // Keep the current options when the server cannot report them.
    }
  }

  const scheduleOptionsReload = () => {
    for (const timer of optionsReloadTimers) clearTimeout(timer)
    optionsReloadTimers = [
      setTimeout(() => void fetchReloadedOptions(), 100),
      setTimeout(() => void fetchReloadedOptions(), 700),
    ]
  }

  const applyOptions = (raw: Readonly<Record<string, unknown>>) => {
    const next = resolveOptions(raw, parseDisabledPaths)
    const acceptChanged = opts.acceptKeys.join("\0") !== next.acceptKeys.join("\0")
    Object.assign(opts, next)
    rawOptions = raw
    latestRawDisabledPaths = rawDisabledPaths(rawOptions)
    notifyOptionWarnings(raw)
    catalog.clear()
    missingModels.clear()
    fallbacks.clear()
    turns.clear()
    cancelAllPredictions(true)
    if (acceptChanged) registerAcceptCommands()
    pathResolution = resolveDisabledPaths()
    const session = currentSession()
    if (session) schedulePrediction(session)
  }

  const onExecutionStarted = (session: GuiSession) => {
    cancelPredictionForKey(sessionKey(session))
  }

  sessions.RoutedChanged.Connect(() => {
    commands.abortDoctor()
    lastGhost = undefined
    try {
      composer.ClearGhostText()
    } catch {
      // The host may already have torn down the composer.
    }
    syncGhost()
  })

  sessions.Changed.Connect((session) => {
    const key = sessionKey(session)
    if (statusOf(session) !== "idle") {
      cancelPredictionForKey(key)
      return
    }
    schedulePrediction(session)
    if (isCurrentKey(key)) syncGhost()
  })

  composer.TextChanged.Connect(() => syncGhost())
  composer.FocusChanged.Connect(() => syncGhost())
  composer.PickerChanged?.Connect(() => syncGhost())

  server.OnEvent<unknown>("session.", { server: "*" }).Connect((event) => {
    const sessionID = eventSessionID(event.data)
    if (!sessionID) return
    const action = sessionEventAction(event.type, event.data)
    if (action.type === "ignore") return
    const eventKey = (event as { serverId?: string }).serverId ? `${(event as { serverId?: string }).serverId}\n${sessionID}` : undefined
    if (action.type === "deleted") {
      if (eventKey) {
        reverted.delete(eventKey)
        turns.clear(eventKey)
        cancelPredictionForKey(eventKey)
        suggestions.delete(eventKey)
      } else {
        const session = findSession(sessionID, event.serverId)
        if (session) {
          const key = sessionKey(session)
          reverted.delete(key)
          turns.clear(key)
          cancelPredictionForKey(key)
          suggestions.delete(key)
        }
      }
      return
    }
    const session = findSession(sessionID, event.serverId)
    if (!session) return
    const key = sessionKey(session)
    if (action.type === "cancel") {
      if (event.type === "session.execution.started") reverted.delete(key)
      onExecutionStarted(session)
    } else if (action.type === "revert") {
      reverted.add(key)
      turns.clear(key)
      cancelPredictionForKey(key)
    } else if (action.type === "revert-cleared") {
      reverted.delete(key)
      schedulePrediction(session)
    } else if (action.type === "schedule") schedulePrediction(session)
  })

  server.OnEvent<unknown>("config.", { server: "*" }).Connect((event) => {
    if (event.type === "config.updated") scheduleOptionsReload()
  })

  pathResolution = resolveDisabledPaths()
  if (storeValue?.Changed) {
    storeValue.Changed.Connect(() => {
      if (!stateStorage.get().enabled) cancelAllPredictions(true)
      else syncGhost()
    })
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const timer of optionsReloadTimers) clearTimeout(timer)
    optionsReloadTimers = []
    commands.abortDoctor()
    turns.clear()
    for (const key of [...predictions.keys()]) interruptPrediction(key)
    predictions.clear()
    suggestions.clear()
    reverted.clear()
    if (lastGhost !== undefined) {
      lastGhost = undefined
      try {
        composer.ClearGhostText()
      } catch {
        // The host may already have torn down the composer.
      }
    }
  }
  ctx.Disposing?.Connect(() => dispose())
  return { dispose }
}
