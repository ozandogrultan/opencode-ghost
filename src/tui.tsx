/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { type TextareaRenderable, type BoxRenderable, type Renderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createRoot, createSignal, on, onCleanup } from "solid-js"
import { composerAction, composerBlocker, isComposerTextarea, isEmptyComposer, keyName, locateComposerEditor, observeComposerInput, removesOnly, type ComposerLookup } from "./composer"
import { createDiagnostics, errorDetail, formatDiagnostic, formatDiagnostics, modelLabel, type DiagnosticEntry, type StageTimings } from "./diagnostics"
import { createLifecycle } from "./lifecycle"
import { acceptCommand, acceptShortcuts, ghostBaseLayer, ghostSuggestLayer } from "./keymap"
import { invalidDisabledPaths, invalidFallbackModels, parseSuggestCommand, removedOptionKeys, resolveOptions, suggestionModel } from "./options"
import { createInlinePlaceholder, dimPlaceholderColor } from "./placeholder"
import { SuggestionModelError } from "./errors"
import { createFallbacks } from "./fallback"
import { isDisabledDirectory } from "./paths"
import { runGenerationPipeline } from "./pipeline"
import { createMissingModels, generateSuggestion, type GenerateClient, TimeoutError, withTimeout } from "./stateless"
import { catalogLists, createCatalog, modelKey, fitSentences, graphemeLength, isEcho, isNone, isNoSmallModel, normalize, resolveExplicitModel, resolveSmallModel, type SuggestionModel } from "./text"
import { buildTranscript, lastUserText, suggestionPrompt, type TranscriptMessage } from "./transcript"

type Suggestion = { sessionID: string; text: string }

const DOCTOR_PROMPT = "Reply with OK."
const DOCTOR_TIMEOUT_MS = 5000
const DOCTOR_RETRY_MS: readonly number[] = [250, 500, 1000]
const LOOKUP_TIMEOUT_MS = 5000

function formatRemaining(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
}

function lookupComposer(marker: Renderable | undefined): ComposerLookup<TextareaRenderable> {
  return locateComposerEditor(marker,
    isComposerTextarea,
    (editor) => typeof (editor as unknown as { getClipboardText?: unknown }).getClipboardText === "function",
  )
}

export const createGhostPlugin = (retryDelays?: readonly number[], lookupMs = LOOKUP_TIMEOUT_MS, doctorRetryDelays: readonly number[] = DOCTOR_RETRY_MS) => Plugin.define({
  id: "ghost",
  setup(context) {
    const opts = resolveOptions(context.options)

    const removed = removedOptionKeys(context.options)
    if (removed.length > 0) {
      context.ui.toast.show({
        title: "Ghost",
        message: `Unsupported options ignored: ${removed.join(", ")}`,
        variant: "warning",
      })
    }
    const invalidFallbacks = invalidFallbackModels(context.options)
    if (invalidFallbacks.length > 0) {
      context.ui.toast.show({
        title: "Ghost",
        message: `Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`,
        variant: "warning",
      })
    }
    const invalidPaths = invalidDisabledPaths(context.options)
    if (invalidPaths.length > 0) {
      context.ui.toast.show({
        title: "Ghost",
        message: `Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`,
        variant: "warning",
      })
    }

    const [state, updateState] = context.storage.store("state", {
      initial: { enabled: opts.enabled, model: undefined as string | undefined, debug: false },
    })

    const [suggestion, setSuggestion] = createSignal<Suggestion | undefined>()
    const [composerRevision, setComposerRevision] = createSignal(0)
    const inline = createInlinePlaceholder()
    let ghostColor: () => ReturnType<typeof dimPlaceholderColor>
    const diagnostics = createDiagnostics()
    const catalog = createCatalog(context.client)
    const missingModels = createMissingModels()
    const fallbacks = createFallbacks()

    const note = (entry: Omit<DiagnosticEntry, "at">) => {
      const recorded = diagnostics.record(entry)
      if (state.debug === true && recorded.outcome !== "aborted") {
        context.ui.toast.show({ title: "Ghost", message: formatDiagnostic(recorded) })
      }
      return recorded
    }

    let disposed = false
    let syncWarned = false
    let doctorController: AbortController | undefined
    const abortDoctor = () => {
      doctorController?.abort()
      doctorController = undefined
    }
    const composers = new Map<string, { marker: BoxRenderable; normal: () => boolean }>()

    const sessionLocation = (sessionID: string) => context.data.session.get(sessionID)?.location
    const locationFor = (sessionID: string) =>
      sessionLocation(sessionID) ?? context.location ?? context.data.location.default()

    const isCurrentSession = (sessionID: string) => {
      const route = context.ui.router.current()
      return route.type === "session" && route.sessionID === sessionID
    }

    const isDisabledSession = (sessionID: string) =>
      opts.disabledPaths.length > 0 && isDisabledDirectory(sessionLocation(sessionID)?.directory, opts.disabledPaths)

    const canGenerate = (sessionID: string) =>
      !disposed && state.enabled && !isDisabledSession(sessionID) && isCurrentSession(sessionID) && context.data.session.status(sessionID) === "idle"

    const warnGeneration = (error: unknown) => {
      lifecycle.warn(() => context.ui.toast.show({
        title: "Ghost",
        message: error instanceof SuggestionModelError || error instanceof Error && /^(No suggestion model|No default small model|Invalid suggestion model)/.test(error.message)
          ? error.message
          : "Suggestions unavailable. Use /suggest model provider/model to select a supported generation model.",
        variant: "warning",
      }))
    }

    const generate = async (sessionID: string, signal: AbortSignal) => {
      if (!canGenerate(sessionID)) return
      const started = Date.now()
      const elapsed = () => Date.now() - started
      const stages: StageTimings = {}
      const measure = async <T,>(stage: keyof StageTimings, run: () => Promise<T>): Promise<T> => {
        const start = Date.now()
        try {
          return await run()
        } finally {
          stages[stage] = Date.now() - start
        }
      }
      const skips: string[] = []
      const noteGeneration = (entry: Omit<DiagnosticEntry, "at" | "sessionID" | "durationMs" | "stages">) =>
        note({ ...entry, detail: [...skips, entry.detail].filter(Boolean).join("; ") || undefined,
          sessionID, durationMs: elapsed(), stages: { ...stages } })
      let model: SuggestionModel | undefined
      let failure: unknown
      let syncing = true
      try {
        await measure("syncMs", () => context.data.session.message.sync(sessionID))
        syncing = false
        if (signal.aborted) return
        if (!canGenerate(sessionID)) {
          cancelSuggestion()
          return
        }
        const messages = context.data.session.message.list(sessionID) as readonly TranscriptMessage[]
        const transcript = buildTranscript(messages, opts.recentMessages)
        if (!transcript) return
        const session = context.data.session.get(sessionID)
        const location = locationFor(sessionID)
        const explicit = suggestionModel(state.model, opts.model)
        model = await measure("modelMs", () => withTimeout((current) => explicit
          ? resolveExplicitModel(context.client, location, current, explicit, catalog)
          : resolveSmallModel(context.client, location, current, session, catalog), signal, lookupMs).catch((error) => {
          const timedOut = error instanceof TimeoutError
          if (signal.aborted || !timedOut && !isNoSmallModel(error)) throw error
          if (!explicit && !opts.fallbackModels.length) throw error
          if (timedOut) skips.push("primary model lookup timed out")
          if (!explicit) return undefined
          const { literalID: _, ...spec } = explicit
          return spec
        }))
        if (signal.aborted) return
        if (!canGenerate(sessionID)) {
          cancelSuggestion()
          return
        }
        if (!model && !opts.fallbackModels.length) {
          noteGeneration({ outcome: "unavailable", detail: "model catalog is empty" })
          return
        }
        const prompt = suggestionPrompt(opts.system, transcript, opts.maxChars)
        const primary = model
        if (!primary) skips.push("no default model")
        const result = await measure("generationMs", () => runGenerationPipeline({
          client: context.client,
          prompt,
          primary,
          fallbacks,
          fallbackModels: opts.fallbackModels,
          location,
          signal,
          allowed: () => canGenerate(sessionID),
          resolveCandidate: (candidate, current) => resolveExplicitModel(context.client, location, current, candidate, catalog),
          retryDelays,
          listed: (selected, current) => catalogLists(catalog, location, selected, current),
          missing: missingModels.at(location),
        }))
        skips.push(...result.skips)
        failure = result.failure
        model = result.model ?? primary
        if (signal.aborted) return
        if (failure) warnGeneration(failure)
        const label = model ? modelLabel(model) : undefined
        const raw = result.raw
        if (failure) {
          const modelError = failure instanceof SuggestionModelError ? failure : undefined
          noteGeneration({
            outcome: modelError && modelError.kind !== "unavailable" ? "unavailable" : "error",
            ...(label ? { model: label } : {}),
            detail: errorDetail(modelError ? modelError.cause : failure),
          })
          return
        }
        if (!model) return
        if (!canGenerate(sessionID)) {
          cancelSuggestion()
          return
        }
        if (!raw) {
          noteGeneration({ outcome: "empty", model: label })
          return
        }
        const reply = normalize(raw)
        if (!reply) {
          const none = isNone(raw.trim().split(/\r?\n/)[0] ?? "")
          noteGeneration({ outcome: "empty", model: label, ...(none ? {} : { chars: graphemeLength(raw) }) })
          return
        }
        const clean = fitSentences(reply, opts.maxChars)
        if (!clean) {
          noteGeneration({ outcome: "too-long", model: label, chars: graphemeLength(reply) })
          return
        }
        if (isNone(clean)) {
          noteGeneration({ outcome: "empty", model: label })
          return
        }
        const previous = lastUserText(messages)
        if (previous && isEcho(clean, previous)) {
          noteGeneration({ outcome: "echo", model: label, chars: graphemeLength(clean) })
          return
        }
        setSuggestion({ sessionID, text: clean })
        noteGeneration({ outcome: "ok", model: label, chars: graphemeLength(clean) })
      } catch (error) {
        if (signal.aborted) return
        if (syncing) {
          if (!disposed && !syncWarned) {
            syncWarned = true
            context.ui.toast.show({ title: "Ghost", message: "Suggestions unavailable: session messages could not sync.", variant: "warning" })
          }
        } else warnGeneration(error)
        noteGeneration({
          outcome: isNoSmallModel(error) ? "unavailable" : "error",
          ...(model ? { model: modelLabel(model) } : {}),
          detail: errorDetail(error),
        })
      } finally {
        if (signal.aborted) noteGeneration({ outcome: "aborted", ...(model ? { model: modelLabel(model) } : {}) })
      }
    }

    const lifecycle = createLifecycle(opts.idleDelayMs, canGenerate, generate, () => {
      inline.clear()
      setSuggestion(undefined)
    }, (sessionID) => !disposed && state.enabled && !isDisabledSession(sessionID) && isCurrentSession(sessionID), (error, sessionID) => {
      warnGeneration(error)
      note({ sessionID, outcome: "error", detail: errorDetail(error) })
    })
    const cancelSuggestion = lifecycle.cancel

    const offSucceeded = context.data.on("session.execution.succeeded", (event) => {
      lifecycle.succeeded(event.id, event.data.sessionID)
    })

    const offStarted = context.data.on("session.execution.started", (event) => {
      if (isCurrentSession(event.data.sessionID)) cancelSuggestion()
    })

    const getComposer = (sessionID: string) => {
      const entry = composers.get(sessionID)
      return { editor: lookupComposer(entry?.marker).editor, normal: entry?.normal() === true }
    }

    const displayLog = createDiagnostics()
    let lastDisplay: string | undefined
    let frameError: string | undefined

    const inspect = (current: Suggestion) => {
      const entry = composers.get(current.sessionID)
      const found = lookupComposer(entry?.marker)
      const allowed = canGenerate(current.sessionID)
      const blocker = found.editor
        ? composerBlocker(found.editor, context.keymap.mode.current(), entry?.normal() === true, context.renderer.hasSelection)
        : found.reason
      return { editor: found.editor, allowed, blocker }
    }

    const displayStatus = (current: Suggestion, view = inspect(current)): string => {
      if (!view.allowed) return "session busy, hidden or suggestions disabled"
      if (view.blocker) return view.blocker
      return inline.visible(view.editor, current.text) ? "shown" : "placeholder not applied (host overrode it)"
    }

    const trackDisplay = (current: Suggestion | undefined, view?: ReturnType<typeof inspect>) => {
      if (!current) {
        lastDisplay = undefined
        return
      }
      const status = displayStatus(current, view)
      if (status === lastDisplay) return
      lastDisplay = status
      const recorded = displayLog.record({
        sessionID: current.sessionID,
        outcome: status === "shown" ? "shown" : "hidden",
        chars: graphemeLength(current.text),
        ...(status === "shown" ? {} : { detail: status }),
      })
      if (state.debug === true) context.ui.toast.show({ title: "Ghost", message: formatDiagnostic(recorded) })
    }

    const isComposerEmpty = (sessionID: string) => {
      const { editor, normal } = getComposer(sessionID)
      return isEmptyComposer(editor, context.renderer.currentFocusedEditor, context.keymap.mode.current(), normal, context.renderer.hasSelection)
    }

    const syncInline = () => {
      composerRevision()
      const current = suggestion()
      const color = ghostColor()
      if (!current) {
        inline.sync(undefined, undefined, color, false)
        trackDisplay(undefined)
        return
      }
      const view = inspect(current)
      inline.sync(view.editor, current.text, color, view.allowed && !view.blocker)
      trackDisplay(current, view)
    }

    const disposeRouteWatcher = createRoot((dispose) => {
      ghostColor = createMemo(() => dimPlaceholderColor(context.theme.text.muted))
      createEffect(on(() => {
        const route = context.ui.router.current()
        return route.type === "session" ? route.sessionID : route.type
      }, () => {
        abortDoctor()
        cancelSuggestion()
      }, { defer: true }))
      createEffect(() => {
        const route = context.ui.router.current()
        if (!state.enabled || (route.type === "session" && context.data.session.status(route.sessionID) !== "idle")) cancelSuggestion()
      })
      createEffect(syncInline)
      return dispose
    })
    const beforeRender = async () => {
      try {
        syncInline()
        frameError = undefined
      } catch (error) {
        // A transiently detached host tree must not reject the render loop; the next frame retries.
        const detail = errorDetail(error)
        if (disposed || detail === frameError) return
        frameError = detail
        note({ sessionID: "frame", outcome: "error", detail: `display sync: ${detail}` })
      }
    }
    context.renderer.setFrameCallback(beforeRender)

    const act = (sessionID: string) => {
      syncInline()
      const current = suggestion()
      if (!current || current.sessionID !== sessionID) return false
      const { editor, normal } = getComposer(sessionID)
      if (!inline.visible(editor, current.text) || !isComposerEmpty(sessionID)) return false
      if (!composerAction(editor, () => context.renderer.currentFocusedEditor, context.keymap.mode.current(), normal, canGenerate(sessionID), current.text)) return false
      inline.clear()
      setSuggestion(undefined)
      return true
    }

    const targetedEditor = () => {
      const route = context.ui.router.current()
      if (route.type !== "session") return undefined
      const editor = getComposer(route.sessionID).editor
      return editor && editor === context.renderer.currentFocusedEditor ? editor : undefined
    }

    const pending = () => lifecycle.active() || suggestion() !== undefined

    const offInput = observeComposerInput(context.renderer.keyInput, (event) => {
      if (!pending()) return true
      const editor = targetedEditor()
      if (!editor) return true
      if (editor.plainText === "" && removesOnly(event)) return true
      const current = suggestion()
      if (!current) return false
      syncInline()
      return Boolean(inline.visible(editor, current.text) && acceptShortcuts(opts.acceptKeys, context.keymap.shortcuts).has(keyName(event)) && canGenerate(current.sessionID) && isComposerEmpty(current.sessionID))
    }, () => {
      if (!pending() || !targetedEditor()) return
      lifecycle.interrupt()
      inline.clear()
    })

    const canAccept = (sessionID: string) => {
      const current = suggestion()
      if (!current || current.sessionID !== sessionID) return false
      if (!canGenerate(sessionID)) return false
      return inline.visible(getComposer(sessionID).editor, current.text) && isComposerEmpty(sessionID)
    }

    const showTextDialog = (title: string, message: string) => {
      context.ui.dialog.set({ size: "large", centered: true })
      context.ui.dialog.show(() => {
        const dimensions = useTerminalDimensions()
        return (
          <box id="ghost-diagnostics" width="100%" paddingX={2} paddingY={1} gap={1}>
            <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
              <text fg={context.theme.text.base}><b>{title}</b></text>
              <text fg={context.theme.text.muted}>esc</text>
            </box>
            <scrollbox id="ghost-diagnostics-scroll" height={Math.max(1, Math.min(28, dimensions().height - 8))} flexShrink={0} focused scrollX={false} scrollY>
              <text id="ghost-diagnostics-body" fg={context.theme.text.base} wrapMode="word" content={message} />
            </scrollbox>
          </box>
        )
      })
    }

    const checkModels = async (signal: AbortSignal): Promise<string[]> => {
      const route = context.ui.router.current()
      if (route.type !== "session") return ["Open a session before running /suggest doctor."]
      const sessionID = route.sessionID
      if (isDisabledSession(sessionID)) return ["Suggestions are disabled for this directory."]
      let explicit: SuggestionModel | undefined
      try {
        explicit = suggestionModel(state.model, opts.model)
      } catch (error) {
        return [`primary: ${errorDetail(error)}`]
      }
      const lines = ["Minimal check; no conversation transcript is sent."]
      const location = locationFor(sessionID)
      const seen = new Set<string>()
      const specs = [{ spec: explicit, role: "primary" as const }, ...opts.fallbackModels.map((spec) => ({ spec, role: "fallback" as const }))]
      let count = 0
      const allowed = () => isCurrentSession(sessionID) && !isDisabledSession(sessionID)
      const stop = () => isDisabledSession(sessionID) ? ["Suggestions are disabled for this directory."] : []
      for (const { spec, role } of specs) {
        if (signal.aborted || !allowed()) return stop()
        const name = role === "primary" ? "primary" : `${modelLabel(spec!)} (fallback)`
        let resolved: SuggestionModel | undefined
        let label = ""
        let started = 0
        try {
          const text = await withTimeout(async (current) => {
            resolved = spec
              ? await resolveExplicitModel(context.client, location, current, spec, catalog)
              : await resolveSmallModel(context.client, location, current, context.data.session.get(sessionID), catalog)
            if (!resolved || current.aborted || !allowed() || seen.has(modelKey(resolved))) return undefined
            seen.add(modelKey(resolved))
            label = `${++count}. ${modelLabel(resolved)} (${role})`
            started = Date.now()
            let failed = false
            let failure: unknown
            const timed: GenerateClient = {
              ...context.client,
              generate: {
                ...context.client.generate,
                text: (...args: Parameters<GenerateClient["generate"]["text"]>) => {
                  started = Date.now()
                  return context.client.generate.text(...args)
                },
              },
            }
            const missing = missingModels.at(location)
            const raw = await generateSuggestion(timed, DOCTOR_PROMPT, resolved, current, {
              onError: (error) => { failed = true; failure = error },
              allowed,
              retryDelays: doctorRetryDelays,
              listed: (selected, lookupSignal) => catalogLists(catalog, location, selected, lookupSignal),
              missing: { has: missing.has, delete: missing.delete, add: () => {} },
            })
            if (failed) throw failure instanceof SuggestionModelError ? failure.cause : failure
            if (current.aborted || !allowed()) return undefined
            return raw ?? ""
          }, signal, DOCTOR_TIMEOUT_MS)
          if (signal.aborted || !allowed()) return stop()
          if (!resolved && role === "primary") lines.push(explicit ? "primary: not available in the model catalog" : "primary: no default small model resolved")
          if (text === undefined) continue
          fallbacks.resetModel(location, resolved!)
          lines.push(`${label}: ok${text.trim() ? "" : " (empty response)"} ${Date.now() - started}ms`)
        } catch (error) {
          if (signal.aborted || !allowed()) return stop()
          lines.push(label ? `${label}: failed — ${errorDetail(error)}` : `${name}: ${role === "primary" ? "" : "failed — "}${errorDetail(error)}`)
        }
      }
      return lines
    }

    const acceptLayer = () => ghostBaseLayer(
      opts.acceptKeys.map((key) => acceptCommand(key, () => {
        const route = context.ui.router.current()
        return route.type === "session" ? route.sessionID : undefined
      }, () => suggestion()?.sessionID, act, canAccept)),
    )
    const suggestLayer = () => ghostSuggestLayer(state.enabled, async (input) => {
      const command = parseSuggestCommand(input)
      if (command.type === "model") {
        abortDoctor()
        cancelSuggestion()
        lifecycle.resetWarning()
        catalog.clear()
        missingModels.clear()
        fallbacks.clear()
        await updateState((draft) => { draft.model = command.model })
        cancelSuggestion()
        context.ui.toast.show({ message: `Suggestion model: ${state.model ?? opts.model ?? "OpenCode small default"}` })
        return
      }
      if (command.type === "debug") {
        let next = false
        await updateState((draft) => {
          next = command.value ?? (draft.debug !== true)
          draft.debug = next
        })
        context.ui.toast.show({ message: `Ghost debug: ${next ? "on" : "off"}` })
        return
      }
      if (command.type === "doctor") {
        cancelSuggestion()
        abortDoctor()
        const controller = new AbortController()
        doctorController = controller
        context.ui.toast.show({ title: "Ghost", message: "Checking suggestion models..." })
        let lines: string[]
        try {
          lines = await checkModels(controller.signal)
        } catch (error) {
          lines = [`Model check failed: ${errorDetail(error)}`]
        }
        if (controller.signal.aborted) return
        if (doctorController === controller) doctorController = undefined
        showTextDialog("Ghost — model check", lines.join("\n"))
        return
      }
      if (command.type === "reset") {
        abortDoctor()
        cancelSuggestion()
        catalog.clear()
        missingModels.clear()
        fallbacks.clear()
        lifecycle.resetWarning()
        context.ui.toast.show({ message: "Suggestion retry state reset" })
        return
      }
      if (command.type === "log") {
        const override = state.model ?? opts.model
        const route = context.ui.router.current()
        const location = route.type === "session" ? locationFor(route.sessionID) : context.location ?? context.data.location.default()
        const configured = opts.fallbackModels.length ? opts.fallbackModels.map(modelLabel).join(" -> ") : "none"
        const cooling = fallbacks.snapshot(location).map(({ model, remainingMs }) => `${modelLabel(model)} ${formatRemaining(remainingMs)}`)
        const summary = `suggestions ${state.enabled ? "on" : "off"}, debug ${state.debug === true ? "on" : "off"}, model ${override ?? "OpenCode small default"}\nfallbacks ${configured}${cooling.length ? `; cooling ${cooling.join(", ")}` : ""}`
        const current = suggestion()
        const color = ghostColor()
        const entry = route.type === "session" ? composers.get(route.sessionID) : undefined
        const editor = lookupComposer(entry?.marker).editor
        const live = [
          `route ${route.type}`,
          `suggestion ${current ? `retained (${graphemeLength(current.text)} chars)` : "none"}`,
          `display ${current ? displayStatus(current) : "n/a"}`,
          `focused ${editor ? (editor === context.renderer.currentFocusedEditor && editor.focused ? "yes" : "no") : "n/a"}`,
          `mode ${context.keymap.mode.current()}`,
          `color rgba(${[color.r, color.g, color.b, color.a].map((value) => value.toFixed(2)).join(", ")})`,
        ].join("\n")
        const message = `${summary}\n\nNow\n${live}\n\nDisplay changes\n${displayLog.list().length ? formatDiagnostics(displayLog.list()) : "None recorded yet."}\n\nGenerations\n${formatDiagnostics(diagnostics.list())}`
        showTextDialog("Ghost — diagnostics", message)
        return
      }
      if (command.type === "invalid") {
        context.ui.toast.show({ message: "Use /suggest, /suggest model provider/model[@variant], /suggest model clear, /suggest debug [on|off], /suggest log, /suggest doctor, or /suggest reset", variant: "warning" })
        return
      }
      abortDoctor()
      cancelSuggestion()
      let next = false
      await updateState((draft) => {
        next = !draft.enabled
        draft.enabled = next
      })
      cancelSuggestion()
      if (!next) {
        context.ui.toast.show({ message: "Prompt suggestions: off" })
        return
      }
      context.ui.toast.show({ message: "Prompt suggestions: on" })
      catalog.clear()
      missingModels.clear()
      fallbacks.clear()
      const route = context.ui.router.current()
      if (route.type === "session") void lifecycle.run(route.sessionID)
      })
    context.keymap.layer(acceptLayer)
    context.keymap.layer(suggestLayer)

    const offComposer = context.ui.slot({
      append: "prompt.footer",
      render: (input) => {
        const [marker, setMarker] = createSignal<BoxRenderable>()
        createEffect(() => {
          const sessionID = input.sessionID
          const node = marker()
          if (!sessionID || !node) return
          composers.set(sessionID, { marker: node, normal: () => input.mode === "normal" })
          setComposerRevision((value) => value + 1)
          onCleanup(() => {
            if (composers.get(sessionID)?.marker === node) {
              composers.delete(sessionID)
              setComposerRevision((value) => value + 1)
              syncInline()
            }
          })
        })
        return <box width={0} height={0} ref={setMarker} />
      },
    })

    return () => {
      disposed = true
      abortDoctor()
      lifecycle.dispose()
      context.renderer.removeFrameCallback(beforeRender)
      disposeRouteWatcher()
      offSucceeded()
      offStarted()
      offInput()
      offComposer()
    }
  },
})

export default createGhostPlugin()
