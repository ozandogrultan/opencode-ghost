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
} from "../options"
import { isDisabledDirectory, parseDisabledPaths } from "../paths-browser"
import { createMemoryGhostState, initialGhostState, type GhostRuntimeState, type GhostStateStorage } from "../state"
import { createMissingModels } from "../stateless"
import { createCatalog, graphemeLength } from "../text"
import { createTurnTracker, type TranscriptMessage } from "../transcript"
import type {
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

export function createGuiController(ctx: GuiContext): { dispose(): void } {
  const sessions = ctx.GetService("Sessions") as GuiSessionsService
  const server = ctx.GetService("Server") as GuiServerService
  const composer = ctx.GetService("Composer") as GuiComposerService
  const toast = ctx.GetService("Toast") as GuiToastService
  const dialog = getService<GuiDialogService>(ctx, "Dialog")

  const opts = resolveOptions(ctx.options, parseDisabledPaths)
  const notify = (description: string, variant: "default" | "error" = "default") =>
    toast.Show({ title: "Ghost", description, variant, duration: 8000 })

  const removed = removedOptionKeys(ctx.options)
  if (removed.length > 0) notify(`Unsupported options ignored: ${removed.join(", ")}`)
  const invalidFallbacks = invalidFallbackModels(ctx.options)
  if (invalidFallbacks.length > 0) notify(`Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`)
  const invalidPaths = invalidDisabledPaths(ctx.options, parseDisabledPaths)
  if (invalidPaths.length > 0) notify(`Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`)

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

  let disposed = false
  let warned = false
  let syncWarned = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let runId = 0
  let suggestion: Suggestion | undefined
  let acceptedSuggestion: Suggestion | undefined
  let lastGhost: string | undefined
  let disabledPaths = opts.disabledPaths

  const currentSession = (): GuiSession | null => sessions.Routed()
  const currentKey = (): string | undefined => {
    const session = currentSession()
    return session ? sessionKey(session) : undefined
  }
  const isCurrent = (session: GuiSession) => currentKey() === sessionKey(session)
  const isDisabledSession = (session: GuiSession) =>
    disabledPaths.length > 0 && isDisabledDirectory(session.directory, disabledPaths)
  const canGenerate = (session: GuiSession) =>
    !disposed &&
    stateStorage.get().enabled &&
    !isDisabledSession(session) &&
    isCurrent(session) &&
    statusOf(session) === "idle"

  const note = (entry: Omit<DiagnosticEntry, "at">) => {
    const recorded = diagnostics.record(entry)
    if (stateStorage.get().debug && recorded.outcome !== "aborted") notify(formatDiagnostic(recorded))
    return recorded
  }
  const displayTracker = createDisplayTracker(displayLog, usage, (entry) => {
    if (stateStorage.get().debug) notify(formatDiagnostic(entry))
  })

  const pickerOpen = () => composer.Picker?.() != null

  const displayStatusFor = (current: Suggestion): string => {
    const session = currentSession()
    if (!session || current.sessionKey !== sessionKey(session)) return "session changed"
    const status = statusOf(session)
    if (status !== "idle") return `session ${status}`
    if (!composer.Active()) return "no active composer"
    if (composer.Composing()) return "composer composing"
    if (pickerOpen()) return "composer picker open"
    if (composer.Text() !== "") return "composer not empty"
    return "shown"
  }

  const syncGhost = () => {
    if (disposed) return
    const session = currentSession()
    const current = suggestion
    const ready =
      !!session &&
      !!current &&
      current.sessionKey === sessionKey(session) &&
      statusOf(session) === "idle" &&
      composer.Active() &&
      !composer.Composing() &&
      !pickerOpen() &&
      composer.Text() === ""
    const desired = ready ? current.text : undefined
    let status = current ? displayStatusFor(current) : undefined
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

  const cancelPrediction = (clearSuggestion = true) => {
    clearTimeout(timer)
    timer = undefined
    controller?.abort()
    controller = undefined
    runId++
    if (clearSuggestion) suggestion = undefined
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

  const rawDisabledPaths = Array.isArray((ctx.options as { disabledPaths?: unknown }).disabledPaths)
    ? ((ctx.options as { disabledPaths?: unknown }).disabledPaths as unknown[]).filter((value): value is string => typeof value === "string")
    : []
  let pathResolution: Promise<void> = Promise.resolve()
  const resolveDisabledPaths = async () => {
    if (rawDisabledPaths.length === 0) return
    try {
      const response = await server.RpcAsync<{ output?: { paths?: unknown; invalid?: unknown } }>(
        "ghost",
        "resolvePaths",
        { paths: rawDisabledPaths },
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

  const generate = async (session: GuiSession, signal: AbortSignal, run: number): Promise<void> => {
    await pathResolution
    if (signal.aborted || run !== runId || !canGenerate(session)) return
    const result = await runSuggestion({
      sessionID: session.id,
      location: locationFor(session),
      session: sessionPromptInfo(session) as Parameters<typeof runSuggestion>[0]["session"],
      opts,
      modelOverride: stateStorage.get().model,
      client: clientFor(session) as unknown as Parameters<typeof runSuggestion>[0]["client"],
      catalog,
      fallbacks,
      missingModels,
      signal,
      allowed: () => !disposed && run === runId && canGenerate(session),
      loadMessages: () => fetchMessages(session),
      claimTurn: (messages) => turns.claim(sessionKey(session), messages),
      onNewTurn: () => {
        if (suggestion) {
          suggestion = undefined
          syncGhost()
        }
      },
      record: note,
      warnGeneration,
      warnSync,
    })
    if (signal.aborted || run !== runId) return
    if (result.suggestion) {
      suggestion = { sessionKey: sessionKey(session), ...result.suggestion }
      syncGhost()
    }
  }

  const predict = async (session: GuiSession): Promise<void> => {
    if (disposed || !stateStorage.get().enabled || !isCurrent(session) || statusOf(session) !== "idle") return
    cancelPrediction(false)
    const run = ++runId
    const current = new AbortController()
    controller = current
    try {
      await generate(session, current.signal, run)
    } finally {
      if (controller === current) controller = undefined
    }
  }

  const schedulePrediction = (session: GuiSession) => {
    if (disposed || !stateStorage.get().enabled || !isCurrent(session) || statusOf(session) !== "idle") return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void predict(session)
    }, opts.idleDelayMs)
  }

  const canAccept = (session: GuiSession | null = currentSession()): boolean => {
    if (disposed || !stateStorage.get().enabled || !session) return false
    if (dialog?.AnyOpen?.()) return false
    const current = suggestion
    if (!current || current.sessionKey !== sessionKey(session)) return false
    if (statusOf(session) !== "idle" || !composer.Active() || composer.Composing() || pickerOpen() || composer.Text() !== "") return false
    return true
  }

  const accept = (requireFocus: boolean): boolean => {
    const session = currentSession()
    if (!canAccept(session) || !session) return false
    if (requireFocus && !composer.Focused()) return false
    const current = suggestion
    if (!current) return false
    try {
      if (acceptedSuggestion !== current) {
        acceptedSuggestion = current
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
    const allowed = () => !disposed && isCurrent(session) && !isDisabledSession(session)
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
      const current = suggestion
      return [
        `route ${session ? "session" : "home"}`,
        `suggestion ${current ? `retained (${graphemeLength(current.text)} chars)` : "none"}`,
        `display ${current ? displayStatusFor(current) : "n/a"}`,
        `focused ${composer.Active() ? (composer.Focused() ? "yes" : "no") : "n/a"}`,
        `mode ${composer.Active() ? "composer" : "no composer"}`,
      ].join("\n")
    },
    toast: (message, variant) => notify(message, variant === "warning" ? "error" : "default"),
    alert: async (title, message) => {
      if (dialog?.AlertAsync) await dialog.AlertAsync({ title, body: message })
      else notify(`${title}: ${message}`)
    },
    clearSuggestion: () => cancelPrediction(),
    onEnabled: () => {
      const session = currentSession()
      if (session) void predict(session)
    },
    resetWarning,
    doctor: checkModels,
  })

  opts.acceptKeys.forEach((key, index) => {
    const id = index === 0 ? "accept" : `accept-${key}`
    ctx.AddCommand({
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
  })
  ctx.AddCommand({
    id: "suggest",
    title: "Prompt suggestions",
    description: "Toggle, configure, debug or check Ghost prompt suggestions",
    section: "prompt",
    slash: { name: "suggest", arguments: true },
    run: (input) => commands.run(input),
  })

  const onExecutionStarted = (session: GuiSession) => {
    if (isCurrent(session)) cancelPrediction()
  }

  sessions.RoutedChanged.Connect(() => {
    commands.abortDoctor()
    cancelPrediction()
    syncGhost()
  })

  sessions.Changed.Connect((session) => {
    const routed = sessions.Routed()
    if (!routed || routed.id !== session.id || routed.serverId !== session.serverId) return
    if (statusOf(routed) !== "idle") {
      cancelPrediction()
      return
    }
    schedulePrediction(routed)
    syncGhost()
  })

  composer.TextChanged.Connect(() => syncGhost())
  composer.FocusChanged.Connect(() => syncGhost())
  composer.PickerChanged?.Connect(() => syncGhost())

  server.OnEvent<unknown>("session.", { server: "*" }).Connect((event) => {
    const session = sessions.Routed()
    if (!session || event.serverId !== session.serverId) return
    if (eventSessionID(event.data) !== session.id) return
    const action = sessionEventAction(event.type, event.data)
    if (action.type === "cancel") onExecutionStarted(session)
    else if (action.type === "deleted") {
      turns.clear()
      cancelPrediction()
    } else if (action.type === "schedule") schedulePrediction(session)
  })

  pathResolution = resolveDisabledPaths()
  if (storeValue?.Changed) {
    storeValue.Changed.Connect(() => {
      if (!stateStorage.get().enabled) cancelPrediction()
      else syncGhost()
    })
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    commands.abortDoctor()
    turns.clear()
    cancelPrediction(false)
    suggestion = undefined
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
