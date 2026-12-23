import type { LocationRef, ModelInfo } from "@opencode/client"
import { createDiagnostics, errorDetail, formatDiagnostic, modelLabel, type DiagnosticEntry, type StageTimings } from "../diagnostics"
import { SuggestionModelError } from "../errors"
import { createFallbacks } from "../fallback"
import {
  invalidDisabledPaths,
  invalidFallbackModels,
  removedOptionKeys,
  resolveOptions,
  suggestionModel,
} from "../options"
import { isDisabledDirectory, parseDisabledPaths } from "../paths-browser"
import { runGenerationPipeline } from "../pipeline"
import { createMissingModels, generateSuggestion, type GenerateClient, TimeoutError, withTimeout } from "../stateless"
import {
  catalogLists,
  createCatalog,
  graphemeLength,
  interpretReply,
  isNoSmallModel,
  resolveExplicitModel,
  resolveSmallModel,
  type SuggestionModel,
  type SmallModelClient,
} from "../text"
import { buildTranscript, lastUserText, suggestionPrompt, type TranscriptMessage } from "../transcript"
import type {
  GuiComposerService,
  GuiContext,
  GuiServerResponse,
  GuiServerService,
  GuiSession,
  GuiSessionsService,
  GuiToastService,
} from "./types"

const REQUEST_TIMEOUT_SECONDS = 20
const RPC_TIMEOUT_SECONDS = 30
const LOOKUP_TIMEOUT_MS = 5000

type Suggestion = { sessionKey: string; sessionID: string; text: string; model: string }
type GuiMessage = TranscriptMessage & { id?: string }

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

function messageID(message: GuiMessage, index: number): string {
  return typeof message.id === "string" && message.id ? message.id : `${message.type}:${index}`
}

function lastTurnKey(messages: readonly GuiMessage[]): string | undefined {
  let lastAssistant: string | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message) continue
    if (message.type === "assistant") {
      lastAssistant ??= messageID(message, index)
      continue
    }
    if (message.type === "user") return `${messageID(message, index)}:${lastAssistant ?? ""}`
  }
  return undefined
}

function eventSessionID(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined
  const record = data as Record<string, unknown>
  const id = record.sessionID ?? record.sessionId ?? record.id
  return typeof id === "string" ? id : undefined
}

function eventStatusType(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined
  const status = (data as Record<string, unknown>).status
  if (!status || typeof status !== "object") return undefined
  const type = (status as Record<string, unknown>).type
  return typeof type === "string" ? type : undefined
}

export function createGuiController(ctx: GuiContext): { dispose(): void } {
  const sessions = ctx.GetService("Sessions") as GuiSessionsService
  const server = ctx.GetService("Server") as GuiServerService
  const composer = ctx.GetService("Composer") as GuiComposerService
  const toast = ctx.GetService("Toast") as GuiToastService

  const opts = resolveOptions(ctx.options, parseDisabledPaths)
  const notify = (description: string, variant: "default" | "error" = "default") =>
    toast.Show({ title: "Ghost", description, variant, duration: 8000 })

  const removed = removedOptionKeys(ctx.options)
  if (removed.length > 0) notify(`Unsupported options ignored: ${removed.join(", ")}`)
  const invalidFallbacks = invalidFallbackModels(ctx.options)
  if (invalidFallbacks.length > 0) notify(`Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`)
  const invalidPaths = invalidDisabledPaths(ctx.options, parseDisabledPaths)
  if (invalidPaths.length > 0) notify(`Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`)

  const fallbacks = createFallbacks()
  const missingModels = createMissingModels()
  const diagnostics = createDiagnostics()
  const turnKeys = new Map<string, string>()

  let disposed = false
  let warned = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let runId = 0
  let suggestion: Suggestion | undefined
  let lastGhost: string | undefined

  const currentSession = (): GuiSession | null => sessions.Routed()
  const currentKey = (): string | undefined => {
    const session = currentSession()
    return session ? sessionKey(session) : undefined
  }
  const isCurrent = (session: GuiSession) => currentKey() === sessionKey(session)
  const isDisabledSession = (session: GuiSession) =>
    opts.disabledPaths.length > 0 && isDisabledDirectory(session.directory, opts.disabledPaths)
  const canGenerate = (session: GuiSession) =>
    !disposed && opts.enabled && !isDisabledSession(session) && isCurrent(session) && statusOf(session) === "idle"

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
      composer.Text() === ""
    const desired = ready ? current.text : undefined
    if (desired === lastGhost) return
    lastGhost = desired
    try {
      if (desired) composer.SetGhostText(desired, { kind: "suggestion" })
      else composer.ClearGhostText()
    } catch (error) {
      notify(`Ghost display failed: ${errorDetail(error)}`, "error")
    }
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

  const fetchAgents = async (session: GuiSession): Promise<unknown[]> => {
    const response = await server.RequestAsync<unknown>("GET", "/api/agent", undefined, {
      server: session.serverId,
      directory: session.directory,
      timeout: REQUEST_TIMEOUT_SECONDS,
    })
    const data = payload<unknown>(response)
    return Array.isArray(data) ? data : []
  }

  const fetchModels = async (session: GuiSession): Promise<ModelInfo[]> => {
    const response = await server.RequestAsync<unknown>("GET", "/api/model", undefined, {
      server: session.serverId,
      directory: session.directory,
      timeout: REQUEST_TIMEOUT_SECONDS,
    })
    const data = payload<unknown>(response)
    return Array.isArray(data) ? (data as ModelInfo[]) : []
  }

  const generate = async (session: GuiSession, signal: AbortSignal, run: number): Promise<void> => {
    if (!canGenerate(session)) return
    let model: SuggestionModel | undefined
    let failure: unknown
    let syncing = true
    const started = Date.now()
    const stages: StageTimings = {}
    const note = (entry: Omit<DiagnosticEntry, "at">) => diagnostics.record(entry)

    try {
      const messages = await fetchMessages(session)
      if (signal.aborted || run !== runId || !canGenerate(session)) return
      const turnKey = lastTurnKey(messages)
      if (!turnKey || turnKeys.get(sessionKey(session)) === turnKey) return
      turnKeys.set(sessionKey(session), turnKey)
      syncing = false

      if (suggestion) {
        suggestion = undefined
        syncGhost()
      }
      const transcript = buildTranscript(messages, opts.recentMessages)
      if (!transcript) return

      const [agents, models] = await Promise.all([fetchAgents(session), fetchModels(session)])
      if (signal.aborted || run !== runId || !canGenerate(session)) return

      const client = {
        model: {
          list: async () => ({ data: models }),
          default: async () => ({
            data:
              session.providerId && session.modelId
                ? (models.find((item) => item.providerID === session.providerId && item.id === session.modelId) ?? null)
                : null,
          }),
        },
        agent: { list: async () => ({ data: agents as never[] }) },
      } as unknown as SmallModelClient
      const catalog = createCatalog(client)
      const location = { directory: session.directory } as LocationRef
      const explicit = suggestionModel(undefined, opts.model)
      const modelStart = Date.now()
      model = await withTimeout(
        (current) =>
          explicit
            ? resolveExplicitModel(client, location, current, explicit, catalog)
            : resolveSmallModel(
                client,
                location,
                current,
                {
                  ...(session.providerId ? { model: { providerID: session.providerId } } : {}),
                  ...(session.agent ? { agent: session.agent } : {}),
                },
                catalog,
              ),
        signal,
        LOOKUP_TIMEOUT_MS,
      ).catch((error) => {
        const timedOut = error instanceof TimeoutError
        if (signal.aborted || (!timedOut && !isNoSmallModel(error))) throw error
        if (!explicit && opts.fallbackModels.length === 0) throw error
        if (!explicit) return undefined
        const { literalID: _, ...spec } = explicit
        return spec
      })
      stages.modelMs = Date.now() - modelStart
      if (signal.aborted || run !== runId || !canGenerate(session)) return
      if (!model && opts.fallbackModels.length === 0) {
        note({ sessionID: session.id, outcome: "unavailable", detail: "model catalog is empty" })
        return
      }

      const prompt = suggestionPrompt(opts.system, transcript, opts.maxChars)
      const generateClient: GenerateClient = {
        generate: {
          text: async (input, requestOptions) => {
            if (requestOptions?.signal?.aborted) throw requestOptions.signal.reason ?? new Error("Aborted")
            const response = await server.RpcAsync<{ text?: unknown }>(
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
          },
        },
      }
      const generationStart = Date.now()
      const result = await runGenerationPipeline({
        client: generateClient,
        prompt,
        primary: model,
        fallbacks,
        fallbackModels: opts.fallbackModels,
        location,
        signal,
        allowed: () => canGenerate(session),
        resolveCandidate: (candidate, current) => resolveExplicitModel(client, location, current, candidate, catalog),
        listed: (selected, current) => catalogLists(catalog, location, selected, current),
        missing: missingModels.at(location),
      })
      stages.generationMs = Date.now() - generationStart
      failure = result.failure
      model = result.model ?? model
      if (signal.aborted || run !== runId) return
      if (failure) warnGeneration(failure)
      if (failure || !model || !result.raw) {
        note({
          sessionID: session.id,
          outcome: failure ? "error" : "empty",
          ...(model ? { model: modelLabel(model) } : {}),
          durationMs: Date.now() - started,
          stages,
          ...(failure ? { detail: errorDetail(failure) } : {}),
        })
        return
      }
      const { text, ...outcome } = interpretReply(result.raw, lastUserText(messages), opts.maxChars)
      if (!text || !canGenerate(session)) {
        note({
          sessionID: session.id,
          outcome: text ? "aborted" : outcome.outcome,
          model: modelLabel(model),
          durationMs: Date.now() - started,
          stages,
        })
        return
      }
      suggestion = { sessionKey: sessionKey(session), sessionID: session.id, text, model: modelLabel(model) }
      note({ sessionID: session.id, ...outcome, model: modelLabel(model), durationMs: Date.now() - started, stages, chars: graphemeLength(text) })
      syncGhost()
    } catch (error) {
      if (signal.aborted) {
        note({ sessionID: session.id, outcome: "aborted", ...(model ? { model: modelLabel(model) } : {}) })
        return
      }
      if (syncing) {
        if (!disposed) notify("Suggestions unavailable: session messages could not be loaded.", "error")
      } else warnGeneration(error)
      note({
        sessionID: session.id,
        outcome: isNoSmallModel(error) ? "unavailable" : "error",
        ...(model ? { model: modelLabel(model) } : {}),
        durationMs: Date.now() - started,
        stages,
        detail: errorDetail(error),
      })
    }
  }

  const predict = async (session: GuiSession): Promise<void> => {
    if (!canGenerate(session)) return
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
    if (!canGenerate(session)) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void predict(session)
    }, opts.idleDelayMs)
  }

  const canAccept = (session: GuiSession | null = currentSession()): boolean => {
    if (disposed || !session) return false
    const current = suggestion
    if (!current || current.sessionKey !== sessionKey(session)) return false
    if (statusOf(session) !== "idle" || !composer.Active() || composer.Text() !== "") return false
    return true
  }

  const accept = (requireFocus: boolean): boolean => {
    const session = currentSession()
    if (!canAccept(session) || !session) return false
    if (requireFocus && !composer.Focused()) return false
    const current = suggestion
    if (!current) return false
    try {
      composer.InsertText(current.text)
      composer.Focus()
      composer.ClearGhostText()
      lastGhost = undefined
      suggestion = undefined
      return true
    } catch (error) {
      notify(`Ghost insert failed: ${errorDetail(error)}`, "error")
      return false
    }
  }

  ctx.AddCommand({
    id: "accept",
    title: "Accept Ghost suggestion",
    description: "Fill the empty composer with the predicted next message",
    section: "prompt",
    bind: opts.acceptKeys[0] ?? "tab",
    editable: true,
    enabled: () => canAccept(sessions.Routed()),
    run: () => (accept(true) ? undefined : false),
  })

  const onExecutionStarted = (session: GuiSession) => {
    if (isCurrent(session)) cancelPrediction()
  }

  sessions.RoutedChanged.Connect(() => {
    turnKeys.clear()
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

  server.OnEvent<unknown>("session.", { server: "*" }).Connect((event) => {
    const session = sessions.Routed()
    if (!session || event.serverId !== session.serverId) return
    if (eventSessionID(event.data) !== session.id) return
    switch (event.type) {
      case "session.execution.started":
      case "session.compaction.started":
      case "session.revert.staged":
      case "session.revert.committed":
        onExecutionStarted(session)
        return
      case "session.revert.cleared":
      case "session.execution.succeeded":
      case "session.execution.interrupted":
      case "session.execution.failed":
      case "session.compaction.ended":
      case "session.idle":
        schedulePrediction(session)
        return
      case "session.status": {
        const type = eventStatusType(event.data)
        if (type === "busy") cancelPrediction()
        else if (type === "idle") schedulePrediction(session)
        return
      }
      case "session.deleted":
        cancelPrediction()
        return
    }
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    turnKeys.clear()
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
