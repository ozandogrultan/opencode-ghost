import type { LocationRef, ModelInfo } from "@opencode/client"
import { createSuggestCommands } from "../src/commands"
import {
  createDiagnostics,
  createDisplayTracker,
  createUsage,
  errorDetail,
  formatDiagnostic,
  type DiagnosticEntry,
} from "../src/diagnostics"
import { checkModelAvailability } from "../src/doctor"
import { restoreModelFailure, SuggestionModelError } from "../src/errors"
import { eventSessionID, sessionEventAction } from "../src/events"
import { createFallbacks } from "../src/fallback"
import { runSuggestion } from "../src/generation"
import {
  invalidDisabledPaths,
  invalidFallbackModels,
  removedOptionKeys,
  resolveOptions,
  stableStringify,
} from "../src/options"
import { parseDisabledPaths } from "../src/paths-browser"
import { createMemoryGhostState, initialGhostState, type GhostRuntimeState, type GhostStateStorage } from "../src/state"
import { createMissingModels } from "../src/stateless"
import { createCatalog, graphemeLength } from "../src/text"
import { createTurnTracker, type TranscriptMessage } from "../src/transcript"

const REQUEST_TIMEOUT_SECONDS = 20
const RPC_TIMEOUT_SECONDS = 30

type Suggestion = { sessionKey: string; sessionID: string; text: string; model: string }
type GuiMessage = TranscriptMessage & { id?: string }
type GuiLocation = LocationRef & { serverId?: string }
type Prediction = { timer?: ReturnType<typeof setTimeout>; controller?: AbortController; runId: number }

function sessionKey(session: Session): string {
  return `${session.serverId}\n${session.id}`
}

function statusOf(session: Session): string {
  return session.status ?? (session.busy ? "busy" : "idle")
}

function payload<T>(response: ServerResponse<T>): T | undefined {
  if (!response.ok) return undefined
  const body: unknown = response.json
  if (body !== null && typeof body === "object" && "data" in body) return (body as { data: T }).data
  return body as T | undefined
}

function locationFor(session: Session): GuiLocation {
  return { directory: session.directory, serverId: session.serverId } as GuiLocation
}

function sessionPromptInfo(session: Session) {
  return {
    ...(session.providerId ? { model: { providerID: session.providerId } } : {}),
    ...(session.agent ? { agent: session.agent } : {}),
  }
}

function getService<T>(ctx: WindowContext, name: string): T | undefined {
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

function rpcErrorBody(response: ServerResponse<unknown>): { type: string; message?: string; data?: unknown } | undefined {
  const candidates: unknown[] = []
  if (response.json !== undefined) candidates.push(response.json)
  if (response.text) {
    try {
      candidates.push(JSON.parse(response.text))
    } catch {
      // Keep looking at the structured response fields.
    }
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue
    const record = candidate as Record<string, unknown>
    for (const value of [record, record.error]) {
      if (!value || typeof value !== "object") continue
      const entry = value as Record<string, unknown>
      if (typeof entry.type !== "string") continue
      return {
        type: entry.type,
        ...(typeof entry.message === "string" ? { message: entry.message } : {}),
        ...(entry.data !== undefined ? { data: entry.data } : {}),
      }
    }
  }
  return undefined
}

export function createGuiController(ctx: WindowContext): { dispose(): void } {
  const sessions = ctx.GetService("Sessions")
  const server = ctx.GetService("Server")
  const composer = ctx.GetService("Composer")
  const toast = ctx.GetService("Toast")
  const dialog = getService<DialogService>(ctx, "Dialog")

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

  const storeService = getService<StoreService>(ctx, "Store")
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
  let suggestion: Suggestion | undefined
  const revertState = new Map<string, boolean>()
  const predictions = new Map<string, Prediction>()

  let disposed = false
  let warned = false
  let syncWarned = false
  let pathWarned = false
  let lastGhost: string | undefined
  let displayError: string | undefined
  let pathRequest = 0
  let pathStatus: "pending" | "resolved" | "failed" = "pending"
  let resolvedSessionKey: string | undefined
  let resolvedSourceDirectory: string | undefined
  let pathDirectory: string | undefined
  let resolvedDirectoryDisabled = true
  let latestRawDisabledPaths = rawDisabledPaths(rawOptions)
  let pathResolution: Promise<void> = Promise.resolve()
  let optionsReloadTimers: ReturnType<typeof setTimeout>[] = []
  let optionsRequest = 0
  let rpcRequestCounter = 0
  const pendingCompletions = new Set<string>()
  const rememberPending = (key: string) => {
    pendingCompletions.delete(key)
    pendingCompletions.add(key)
    if (pendingCompletions.size > 1024) pendingCompletions.delete(pendingCompletions.values().next().value!)
  }

  const currentSession = (): Session | null => sessions.Routed()
  const currentKey = (): string | undefined => {
    const session = currentSession()
    return session ? sessionKey(session) : undefined
  }
  const isCurrentKey = (key: string) => currentKey() === key
  const findSession = (sessionID: string, serverID?: string): Session | null => {
    const known = sessions.Get(sessionID, serverID)
    if (known) return known
    const routed = currentSession()
    return routed && routed.id === sessionID && (!serverID || routed.serverId === serverID) ? routed : null
  }
  const latestSession = (session: Session): Session =>
    findSession(session.id, session.serverId) ?? session
  const isReverted = (session: Session): boolean => {
    const key = sessionKey(session)
    const known = revertState.get(key)
    if (known !== undefined) return known
    // Documented session.revert.* events are authoritative. The internal revert
    // field is only a fallback for a session already reverted before this plugin loaded.
    const internal = (session as Session & { revert?: unknown }).revert
    return internal !== undefined && internal !== null
  }
  const isDisabledSession = (session: Session | null | undefined) => {
    if (latestRawDisabledPaths.length === 0) return false
    if (!session || pathStatus !== "resolved") return true
    if (resolvedSessionKey !== sessionKey(session)) return true
    if (resolvedSourceDirectory !== session.directory) return true
    return resolvedDirectoryDisabled
  }
  const canGenerate = (session: Session) => {
    const live = latestSession(session)
    return (
      !disposed &&
      stateStorage.get().enabled &&
      isCurrentKey(sessionKey(live)) &&
      !isDisabledSession(live) &&
      !isReverted(live) &&
      statusOf(live) === "idle"
    )
  }
  const canSchedule = (session: Session) => {
    const live = latestSession(session)
    return !disposed && stateStorage.get().enabled && isCurrentKey(sessionKey(live)) && !isReverted(live)
  }
  const setRevertState = (key: string, value: boolean) => {
    revertState.delete(key)
    revertState.set(key, value)
    if (revertState.size > 1024) revertState.delete(revertState.keys().next().value!)
  }

  const note = (entry: Omit<DiagnosticEntry, "at">) => {
    const recorded = diagnostics.record(entry)
    if (stateStorage.get().debug && recorded.outcome !== "aborted") notify(formatDiagnostic(recorded))
    return recorded
  }
  const displayTracker = createDisplayTracker(displayLog, usage, (entry) => {
    if (stateStorage.get().debug) notify(formatDiagnostic(entry))
  })

  const pickerOpen = () => composer.Picker() != null

  const displayStatusFor = (current: Suggestion, session = currentSession()): string => {
    if (!session || current.sessionKey !== sessionKey(session)) return "session changed"
    const status = statusOf(session)
    if (status !== "idle") return `session ${status}`
    if (isReverted(session)) return "session reverted"
    if (isDisabledSession(session)) return "session disabled"
    if (!composer.Active()) return "no active composer"
    if (composer.Composing()) return "composer composing"
    if (pickerOpen()) return "composer picker open"
    if (composer.Text() !== "") return "composer not empty"
    return "shown"
  }

  const currentSuggestion = (): Suggestion | undefined => {
    const session = currentSession()
    return session && suggestion?.sessionKey === sessionKey(session) ? suggestion : undefined
  }

  const syncGhost = () => {
    if (disposed) return
    const session = currentSession()
    const current = currentSuggestion()
    const ready =
      !!session &&
      !!current &&
      statusOf(session) === "idle" &&
      !isReverted(session) &&
      !isDisabledSession(session) &&
      composer.Active() &&
      !composer.Composing() &&
      !pickerOpen() &&
      composer.Text() === ""
    const desired = ready ? current.text : undefined
    let status = current ? displayStatusFor(current, session) : undefined
    if (desired !== lastGhost) {
      try {
        if (desired) composer.SetGhostText(desired, { kind: "suggestion" })
        else composer.ClearGhostText()
        lastGhost = desired
        displayError = undefined
      } catch (error) {
        const detail = errorDetail(error)
        status = "display failed"
        if (displayError !== detail) {
          displayError = detail
          notify(`Ghost display failed: ${detail}`, "error")
        }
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
    predictions.delete(key)
  }

  const cancelPredictionForKey = (key: string, clearSuggestion = true) => {
    interruptPrediction(key)
    if (clearSuggestion && suggestion?.sessionKey === key) suggestion = undefined
    if (isCurrentKey(key) || clearSuggestion) syncGhost()
  }

  const cancelAllPredictions = (clearSuggestions = true) => {
    for (const key of [...predictions.keys()]) interruptPrediction(key)
    if (clearSuggestions) {
      suggestion = undefined
      pendingCompletions.clear()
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

  const requestFailure = (response: ServerResponse<unknown>, label: string) =>
    new Error(response.error ?? `${label} failed (HTTP ${response.status})`)

  const fetchMessages = async (session: Session): Promise<GuiMessage[]> => {
    const response = await server.RequestAsync<unknown>(
      "GET",
      `/api/session/${server.EncodeUri(session.id)}/message?order=desc&limit=${Math.max(30, opts.recentMessages + 5)}`,
      undefined,
      { server: session.serverId, directory: session.directory, timeout: REQUEST_TIMEOUT_SECONDS },
    )
    if (!response.ok) throw requestFailure(response, "Session messages request")
    const data = payload<unknown>(response)
    if (!Array.isArray(data)) throw new Error("Session messages response was not a list")
    return [...data].reverse() as GuiMessage[]
  }

  const fetchAgentsAt = async (location: GuiLocation): Promise<unknown[]> => {
    const response = await server.RequestAsync<unknown>("GET", "/api/agent", undefined, {
      server: location.serverId,
      directory: location.directory,
      timeout: REQUEST_TIMEOUT_SECONDS,
    })
    if (!response.ok) throw requestFailure(response, "Agent request")
    const data = payload<unknown>(response)
    if (!Array.isArray(data)) throw new Error("Agent response was not a list")
    return data
  }

  const fetchModelsAt = async (location: GuiLocation, signal?: AbortSignal): Promise<ModelInfo[]> => {
    if (signal?.aborted) return []
    const response = await server.RequestAsync<unknown>("GET", "/api/model", undefined, {
      server: location.serverId,
      directory: location.directory,
      timeout: REQUEST_TIMEOUT_SECONDS,
    })
    if (!response.ok) throw requestFailure(response, "Model request")
    if (signal?.aborted) return []
    const data = payload<unknown>(response)
    if (!Array.isArray(data)) throw new Error("Model response was not a list")
    return data as ModelInfo[]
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
    session: Session,
    input: { prompt: string; model: { providerID: string; id: string; variant?: string } },
    requestOptions?: { signal?: AbortSignal },
  ): Promise<{ text: string }> => {
    const signal = requestOptions?.signal
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted")
    const requestID = `${Date.now().toString(36)}-${++rpcRequestCounter}`
    let cancelled = false
    const cancel = () => {
      if (cancelled) return
      cancelled = true
      void server.RpcAsync(
        "ghost",
        "cancel",
        { requestID, directory: session.directory },
        { server: session.serverId, directory: session.directory, timeout: 5 },
      ).catch(() => {})
    }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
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
          directory: session.directory,
          requestID,
        },
        { server: session.serverId, directory: session.directory, timeout: RPC_TIMEOUT_SECONDS },
      )
      if (signal?.aborted) throw signal.reason ?? new Error("Aborted")
      if (!response.ok) {
        const rpcError = rpcErrorBody(response)
        if (rpcError?.type === "generation_failed" && rpcError.data !== undefined) {
          throw restoreModelFailure(rpcError.message ?? response.error ?? "Ghost RPC failed", rpcError.data)
        }
        const error = new Error(rpcError?.message ?? response.error ?? `Ghost RPC failed (HTTP ${response.status})`) as Error & { statusCode?: number }
        error.statusCode = response.status
        throw error
      }
      const body = response.json as { output?: { text?: unknown }; data?: { text?: unknown }; text?: unknown } | undefined
      const text = body?.output?.text ?? body?.data?.text ?? body?.text
      if (typeof text !== "string") throw new Error("Ghost RPC returned no text")
      return { text }
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  }

  const clientFor = (session: Session) => {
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

  const resolveDisabledPaths = async (session: Session | null = currentSession()): Promise<void> => {
    const request = ++pathRequest
    const raw = latestRawDisabledPaths
    const key = session ? sessionKey(session) : undefined
    const sourceDirectory = session?.directory
    pathDirectory = sourceDirectory
    if (raw.length === 0) {
      pathStatus = "resolved"
      resolvedSessionKey = key
      resolvedSourceDirectory = sourceDirectory
      resolvedDirectoryDisabled = false
      pathWarned = false
      syncGhost()
      return
    }
    pathStatus = "pending"
    resolvedSessionKey = undefined
    resolvedSourceDirectory = undefined
    resolvedDirectoryDisabled = true
    syncGhost()
    try {
      const response = await server.RpcAsync<{ output?: { paths?: unknown; invalid?: unknown; directory?: unknown; disabled?: unknown } }>(
        "ghost",
        "resolvePaths",
        { paths: raw, ...(sourceDirectory ? { directory: sourceDirectory } : {}) },
        {
          ...(session?.serverId ? { server: session.serverId } : {}),
          ...(sourceDirectory ? { directory: sourceDirectory } : {}),
          timeout: RPC_TIMEOUT_SECONDS,
        },
      )
      if (request !== pathRequest || disposed) return
      if (!response.ok) throw requestFailure(response, "Ghost resolvePaths")
      const body = response.json as { output?: { paths?: unknown; directory?: unknown; disabled?: unknown }; data?: { paths?: unknown; directory?: unknown; disabled?: unknown }; paths?: unknown; directory?: unknown; disabled?: unknown } | undefined
      const output = body?.output ?? body?.data ?? body
      if (!output || !Array.isArray(output.paths)) throw new Error("Ghost resolvePaths returned invalid paths")
      if (sourceDirectory && typeof output.disabled !== "boolean") throw new Error("Ghost resolvePaths returned no directory state")
      pathStatus = "resolved"
      resolvedSessionKey = key
      resolvedSourceDirectory = sourceDirectory
      resolvedDirectoryDisabled = typeof output.disabled === "boolean" ? output.disabled : true
      pathWarned = false
      syncGhost()
    } catch (error) {
      if (request !== pathRequest || disposed) return
      pathStatus = "failed"
      resolvedSessionKey = key
      resolvedSourceDirectory = sourceDirectory
      resolvedDirectoryDisabled = true
      if (!pathWarned) {
        pathWarned = true
        notify(`Suggestions disabled: disabledPaths could not be resolved (${errorDetail(error)}).`, "error")
      }
      syncGhost()
    }
  }

  const generate = async (session: Session, signal: AbortSignal, run: number, prediction: Prediction): Promise<void> => {
    await pathResolution
    const live = latestSession(session)
    if (signal.aborted || run !== prediction.runId || !canGenerate(live)) return
    const key = sessionKey(live)
    pendingCompletions.delete(key)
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
        if (suggestion?.sessionKey === key) {
          suggestion = undefined
          if (isCurrentKey(key)) syncGhost()
        }
      },
      onIneligible: () => cancelPredictionForKey(key),
      record: note,
      warnGeneration,
      warnSync,
    })
    if (signal.aborted || run !== prediction.runId) return
    if (result.suggestion && isCurrentKey(key)) {
      suggestion = { sessionKey: key, ...result.suggestion }
      syncGhost()
    }
  }

  const predict = async (session: Session): Promise<void> => {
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

  const schedulePrediction = (session: Session) => {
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

  const scheduleCompletion = (session: Session) => {
    if (!canSchedule(session)) return
    rememberPending(sessionKey(latestSession(session)))
    schedulePrediction(session)
  }

  const canAccept = (session: Session | null = currentSession()): boolean => {
    if (disposed || !stateStorage.get().enabled || !session) return false
    if (dialog?.AnyOpen()) return false
    if (statusOf(session) !== "idle" || isReverted(session) || isDisabledSession(session) || !composer.Active() || composer.Composing() || pickerOpen() || composer.Text() !== "") return false
    const current = suggestion
    return !!current && current.sessionKey === sessionKey(session) && lastGhost === current.text
  }

  const accept = (requireFocus: boolean): boolean => {
    const session = currentSession()
    if (!canAccept(session) || !session) return false
    if (requireFocus && !composer.Focused()) return false
    const current = currentSuggestion()
    if (!current) return false
    try {
      usage.count(current.model, "accepted")
      composer.InsertText(current.text)
      composer.Focus()
      composer.ClearGhostText()
      lastGhost = undefined
      suggestion = undefined
      syncGhost()
      return true
    } catch (error) {
      notify(`Ghost insert failed: ${errorDetail(error)}`, "error")
      return false
    }
  }

  const checkModels = async (signal: AbortSignal): Promise<string[]> => {
    await pathResolution
    const initial = currentSession()
    if (!initial) return ["Open a session before running /suggest doctor."]
    if (isDisabledSession(initial)) return ["Suggestions are disabled for this directory."]
    const initialKey = sessionKey(initial)
    const live = () => currentSession()
    const stopped = () => {
      const session = live()
      if (!session || sessionKey(session) !== initialKey) return ["Suggestions are disabled for this directory."]
      if (isDisabledSession(session)) return ["Suggestions are disabled for this directory."]
      if (session.directory !== initial.directory || session.serverId !== initial.serverId) return ["Session changed during the model check."]
      return []
    }
    const allowed = () => !disposed && stopped().length === 0
    return checkModelAvailability({
      opts,
      modelOverride: stateStorage.get().model,
      location: locationFor(initial),
      session: sessionPromptInfo(initial) as Parameters<typeof checkModelAvailability>[0]["session"],
      client: clientFor(initial) as unknown as Parameters<typeof checkModelAvailability>[0]["client"],
      catalog,
      missingModels,
      fallbacks,
      signal,
      allowed,
      stop: stopped,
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

  const acceptContributions: Contribution[] = []
  const registerAcceptCommands = () => {
    for (const contribution of acceptContributions) contribution.Withdraw()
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
      acceptContributions.push(result)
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
      const session = currentSession()
      if (!session) return
      const request = ++optionsRequest
      const key = sessionKey(session)
      const directory = session.directory
      const response = await server.RpcAsync<{ output?: { options?: unknown }; data?: { options?: unknown }; options?: unknown }>(
        "ghost",
        "options",
        {},
        {
          server: session.serverId,
          directory,
          timeout: RPC_TIMEOUT_SECONDS,
        },
      )
      if (!response.ok || disposed || request !== optionsRequest) return
      const live = currentSession()
      if (!live || sessionKey(live) !== key || live.directory !== directory) return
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
    optionsRequest++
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
    resetWarning()
    catalog.clear()
    missingModels.clear()
    fallbacks.clear()
    turns.clear()
    cancelAllPredictions(true)
    if (acceptChanged) registerAcceptCommands()
    pathResolution = resolveDisabledPaths(currentSession())
  }

  const onExecutionStarted = (session: Session) => {
    const key = sessionKey(session)
    pendingCompletions.delete(key)
    cancelPredictionForKey(key)
  }

  sessions.RoutedChanged.Connect(() => {
    commands.abortDoctor()
    for (const timer of optionsReloadTimers) clearTimeout(timer)
    optionsReloadTimers = []
    optionsRequest++
    cancelAllPredictions(true)
    turns.clear()
    lastGhost = undefined
    displayError = undefined
    try {
      composer.ClearGhostText()
    } catch {
      // The host may already have torn down the composer.
    }
    const session = currentSession()
    pathResolution = resolveDisabledPaths(session)
    void fetchReloadedOptions()
    syncGhost()
  })

  sessions.Changed.Connect((session) => {
    const key = sessionKey(session)
    if (statusOf(session) !== "idle") {
      cancelPredictionForKey(key)
      return
    }
    if (isCurrentKey(key)) {
      if (latestRawDisabledPaths.length > 0 && pathDirectory !== session.directory) {
        pathResolution = resolveDisabledPaths(session)
      }
      syncGhost()
      if (pendingCompletions.has(key) && canSchedule(session)) schedulePrediction(session)
    }
  })

  composer.TextChanged.Connect(() => {
    const session = currentSession()
    if (session) {
      const key = sessionKey(session)
      pendingCompletions.delete(key)
      cancelPredictionForKey(key, false)
    }
    syncGhost()
  })
  composer.FocusChanged.Connect(() => syncGhost())
  composer.PickerChanged.Connect(() => syncGhost())

  server.OnEvent<unknown>("session.", { server: "*" }).Connect((event) => {
    const sessionID = eventSessionID(event.data)
    if (!sessionID) return
    const action = sessionEventAction(event.type, event.data)
    if (action.type === "ignore") return
    const eventKey = event.serverId ? `${event.serverId}\n${sessionID}` : undefined
    if (action.type === "deleted") {
      const keys = eventKey ? [eventKey] : (() => {
        const session = findSession(sessionID, event.serverId)
        return session ? [sessionKey(session)] : []
      })()
      for (const key of keys) {
        revertState.delete(key)
        pendingCompletions.delete(key)
        turns.clear(key)
        cancelPredictionForKey(key)
      }
      return
    }
    const session = findSession(sessionID, event.serverId)
    if (!session) return
    const key = sessionKey(session)
    if (action.type === "cancel") {
      if (event.type === "session.execution.started") setRevertState(key, false)
      if (event.type === "session.compaction.started") {
        onExecutionStarted(session)
        turns.clear(key)
      } else onExecutionStarted(session)
    } else if (action.type === "revert") {
      setRevertState(key, true)
      pendingCompletions.delete(key)
      turns.clear(key)
      cancelPredictionForKey(key)
    } else if (action.type === "revert-cleared") {
      setRevertState(key, false)
      if (isCurrentKey(key)) scheduleCompletion(session)
    } else if (action.type === "schedule") {
      if (isCurrentKey(key)) scheduleCompletion(session)
    }
  })

  server.OnEvent<unknown>("config.", { server: "*" }).Connect((event) => {
    const session = currentSession()
    if (event.type === "config.updated" && (!event.serverId || !session || event.serverId === session.serverId)) scheduleOptionsReload()
  })

  pathResolution = resolveDisabledPaths(currentSession())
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
    optionsRequest++
    pendingCompletions.clear()
    commands.abortDoctor()
    turns.clear()
    pathRequest++
    for (const key of [...predictions.keys()]) interruptPrediction(key)
    predictions.clear()
    suggestion = undefined
    revertState.clear()
    if (lastGhost !== undefined) {
      lastGhost = undefined
      try {
        composer.ClearGhostText()
      } catch {
        // The host may already have torn down the composer.
      }
    }
  }
  ctx.Disposing.Connect(() => dispose())
  return { dispose }
}
