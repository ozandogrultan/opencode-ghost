/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { type TextareaRenderable, type BoxRenderable, type Renderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createRoot, createSignal, on, onCleanup } from "solid-js"
import { composerAction, composerBlocker, isComposerTextarea, isEmptyComposer, keyName, locateComposerEditor, observeComposerInput, removesOnly, type ComposerLookup } from "./composer"
import { createSuggestCommands } from "./commands"
import { createDiagnostics, createDisplayTracker, createUsage, errorDetail, formatDiagnostic, type DiagnosticEntry } from "./diagnostics"
import { checkModelAvailability, DOCTOR_RETRY_MS } from "./doctor"
import { GHOST_SESSION_EVENTS, eventSessionID, sessionEventAction } from "./events"
import { LOOKUP_TIMEOUT_MS, runSuggestion } from "./generation"
import { createSessionLifecycle } from "./lifecycle"
import { acceptCommand, acceptShortcuts, ghostBaseLayer, ghostSuggestLayer } from "./keymap"
import { invalidDisabledPaths, invalidFallbackModels, removedOptionKeys, resolveOptions, stableStringify } from "./options"
import { createInlinePlaceholder, dimPlaceholderColor } from "./placeholder"
import { SuggestionModelError } from "./errors"
import { createFallbacks } from "./fallback"
import { isDisabledDirectory, parseDisabledPaths } from "./paths"
import { initialGhostState, type GhostRuntimeState, type GhostStateStorage } from "./state"
import { createMissingModels } from "./stateless"
import { createCatalog, graphemeLength } from "./text"
import type { TranscriptMessage } from "./transcript"

type Suggestion = { sessionID: string; text: string; model: string }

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
    let rawOptions: Readonly<Record<string, unknown>> = context.options
    const opts = resolveOptions(rawOptions, parseDisabledPaths)
    const notifyOptionWarnings = (raw: Readonly<Record<string, unknown>>) => {
      const removed = removedOptionKeys(raw)
      if (removed.length > 0) {
        context.ui.toast.show({
          title: "Ghost",
          message: `Unsupported options ignored: ${removed.join(", ")}`,
          variant: "warning",
        })
      }
      const invalidFallbacks = invalidFallbackModels(raw)
      if (invalidFallbacks.length > 0) {
        context.ui.toast.show({
          title: "Ghost",
          message: `Invalid fallbackModels ignored: ${invalidFallbacks.join(", ")}`,
          variant: "warning",
        })
      }
      const invalidPaths = invalidDisabledPaths(raw, parseDisabledPaths)
      if (invalidPaths.length > 0) {
        context.ui.toast.show({
          title: "Ghost",
          message: `Invalid disabledPaths ignored: ${invalidPaths.join(", ")}`,
          variant: "warning",
        })
      }
    }
    notifyOptionWarnings(rawOptions)

    const [state, updateState] = context.storage.store("state", {
      initial: initialGhostState(opts),
    })
    const stateStorage: GhostStateStorage = {
      get: () => ({ enabled: state.enabled, model: state.model, debug: state.debug === true }),
      update: (mutation) => updateState((draft: GhostRuntimeState) => mutation(draft)),
    }

    const [suggestion, setSuggestion] = createSignal<Suggestion | undefined>()
    const [optionsRevision, setOptionsRevision] = createSignal(0)
    const suggestions = new Map<string, Suggestion>()
    const reverted = new Set<string>()
    const acceptedSuggestions = new WeakSet<Suggestion>()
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
    let abortDoctor = () => {}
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

    const setSessionSuggestion = (sessionID: string, value: Suggestion | undefined) => {
      if (value) suggestions.set(sessionID, value)
      else suggestions.delete(sessionID)
      const route = context.ui.router.current()
      if (route.type === "session" && route.sessionID === sessionID) setSuggestion(value)
    }
    const refreshCurrentSuggestion = () => {
      const route = context.ui.router.current()
      setSuggestion(route.type === "session" ? suggestions.get(route.sessionID) : undefined)
    }
    const canGenerate = (sessionID: string) =>
      !disposed &&
      state.enabled &&
      context.data.session.get(sessionID) != null &&
      !isDisabledSession(sessionID) &&
      !reverted.has(sessionID) &&
      context.data.session.status(sessionID) === "idle"

    const warnGeneration = (error: unknown) => {
      lifecycle.warn(() => context.ui.toast.show({
        title: "Ghost",
        message: error instanceof SuggestionModelError || error instanceof Error && /^(No suggestion model|No default small model|Invalid suggestion model)/.test(error.message)
          ? error.message
          : "Suggestions unavailable. Use /suggest model provider/model to select a supported generation model.",
        variant: "warning",
      }))
    }

    const warnSync = () => {
      if (disposed || syncWarned) return
      syncWarned = true
      context.ui.toast.show({ title: "Ghost", message: "Suggestions unavailable: session messages could not sync.", variant: "warning" })
    }

    const generate = async (sessionID: string, signal: AbortSignal) => {
      if (!canGenerate(sessionID)) return
      const result = await runSuggestion({
        sessionID,
        location: locationFor(sessionID),
        session: context.data.session.get(sessionID) as Parameters<typeof runSuggestion>[0]["session"],
        opts,
        modelOverride: state.model,
        client: context.client as unknown as Parameters<typeof runSuggestion>[0]["client"],
        catalog,
        fallbacks,
        missingModels,
        signal,
        allowed: () => canGenerate(sessionID),
        loadMessages: async () => {
          await context.data.session.message.sync(sessionID)
          return context.data.session.message.list(sessionID) as readonly TranscriptMessage[]
        },
        lookupTimeoutMs: lookupMs,
        retryDelays,
        record: note,
        warnGeneration,
        warnSync,
        onIneligible: () => cancelSuggestion(sessionID),
        onNewTurn: () => setSessionSuggestion(sessionID, undefined),
      })
      if (signal.aborted) return
      if (result.suggestion) setSessionSuggestion(sessionID, result.suggestion)
    }

    const lifecycle = createSessionLifecycle(opts.idleDelayMs, canGenerate, generate, (sessionID) => {
      setSessionSuggestion(sessionID, undefined)
      if (isCurrentSession(sessionID)) inline.clear()
    }, (sessionID) =>
      !disposed &&
      state.enabled &&
      context.data.session.get(sessionID) != null &&
      !isDisabledSession(sessionID) &&
      !reverted.has(sessionID), (error, sessionID) => {
      warnGeneration(error)
      note({ sessionID, outcome: "error", detail: errorDetail(error) })
    })
    const cancelSuggestion = (sessionID?: string) => {
      if (sessionID === undefined) {
        lifecycle.cancelAll()
        suggestions.clear()
        setSuggestion(undefined)
        return
      }
      lifecycle.cancel(sessionID)
    }

    let eventSequence = 0
    const offEvents = GHOST_SESSION_EVENTS.map((type) =>
      context.data.on(type, (event: { id?: string; data?: unknown }) => {
        const action = sessionEventAction(type, event.data)
        if (action.type === "ignore") return
        const sessionID = eventSessionID(event.data)
        if (!sessionID) return
        if (action.type === "cancel") {
          if (type === "session.execution.started") reverted.delete(sessionID)
          cancelSuggestion(sessionID)
          return
        }
        if (action.type === "revert") {
          reverted.add(sessionID)
          lifecycle.forget(sessionID)
          cancelSuggestion(sessionID)
          return
        }
        if (action.type === "deleted") {
          reverted.delete(sessionID)
          lifecycle.forget(sessionID)
          cancelSuggestion(sessionID)
          suggestions.delete(sessionID)
          if (isCurrentSession(sessionID)) setSuggestion(undefined)
          return
        }
        const id = typeof event.id === "string" ? event.id : `${type}:${sessionID}:${++eventSequence}`
        if (action.type === "revert-cleared") {
          reverted.delete(sessionID)
          lifecycle.succeeded(id, sessionID)
          return
        }
        if (action.type === "schedule") lifecycle.succeeded(id, sessionID)
      }),
    )

    const getComposer = (sessionID: string) => {
      const entry = composers.get(sessionID)
      return { editor: lookupComposer(entry?.marker).editor, normal: entry?.normal() === true }
    }

    const displayLog = createDiagnostics()
    const usage = createUsage()
    let frameError: string | undefined
    const displayTracker = createDisplayTracker(displayLog, usage, (entry) => {
      if (state.debug === true) context.ui.toast.show({ title: "Ghost", message: formatDiagnostic(entry) })
    })

    const inspect = (current: Suggestion) => {
      const entry = composers.get(current.sessionID)
      const found = lookupComposer(entry?.marker)
      const allowed = isCurrentSession(current.sessionID) && canGenerate(current.sessionID)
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
      displayTracker.track(current ? {
        id: current,
        sessionID: current.sessionID,
        model: current.model,
        chars: graphemeLength(current.text),
        status: displayStatus(current, view),
      } : undefined)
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
        refreshCurrentSuggestion()
        syncInline()
      }, { defer: true }))
      createEffect(() => {
        const route = context.ui.router.current()
        if (!state.enabled) {
          cancelSuggestion()
          return
        }
        if (route.type === "session" && context.data.session.status(route.sessionID) !== "idle") cancelSuggestion(route.sessionID)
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
      if (!acceptedSuggestions.has(current)) {
        acceptedSuggestions.add(current)
        usage.count(current.model, "accepted")
      }
      inline.clear()
      return true
    }

    const routeSessionID = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const targetedEditor = () => {
      const sessionID = routeSessionID()
      if (!sessionID) return undefined
      const editor = getComposer(sessionID).editor
      return editor && editor === context.renderer.currentFocusedEditor ? editor : undefined
    }

    const pending = () => {
      const sessionID = routeSessionID()
      return (sessionID ? lifecycle.active(sessionID) : false) || suggestion() !== undefined
    }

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
      const sessionID = routeSessionID()
      if (sessionID) lifecycle.interrupt(sessionID)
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
      const allowed = () => isCurrentSession(sessionID) && !isDisabledSession(sessionID)
      return checkModelAvailability({
        opts,
        modelOverride: state.model,
        location: locationFor(sessionID),
        session: context.data.session.get(sessionID) as Parameters<typeof checkModelAvailability>[0]["session"],
        client: context.client as unknown as Parameters<typeof checkModelAvailability>[0]["client"],
        catalog,
        missingModels,
        fallbacks,
        signal,
        allowed,
        stop: () => isDisabledSession(sessionID) ? ["Suggestions are disabled for this directory."] : [],
        retryDelays: doctorRetryDelays,
      })
    }

    const liveStatus = () => {
      const route = context.ui.router.current()
      const current = suggestion()
      const color = ghostColor()
      const entry = route.type === "session" ? composers.get(route.sessionID) : undefined
      const editor = lookupComposer(entry?.marker).editor
      return [
        `route ${route.type}`,
        `suggestion ${current ? `retained (${graphemeLength(current.text)} chars)` : "none"}`,
        `display ${current ? displayStatus(current) : "n/a"}`,
        `focused ${editor ? (editor === context.renderer.currentFocusedEditor && editor.focused ? "yes" : "no") : "n/a"}`,
        `mode ${context.keymap.mode.current()}`,
        `color rgba(${[color.r, color.g, color.b, color.a].map((value) => value.toFixed(2)).join(", ")})`,
      ].join("\n")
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
        const route = context.ui.router.current()
        return route.type === "session" ? locationFor(route.sessionID) : context.location ?? context.data.location.default()
      },
      live: liveStatus,
      toast: (message, variant) => context.ui.toast.show({ message, ...(variant ? { variant } : {}) }),
      alert: (title, message) => { showTextDialog(title, message) },
      clearSuggestion: () => cancelSuggestion(),
      onEnabled: () => {
        const route = context.ui.router.current()
        if (route.type === "session") void lifecycle.run(route.sessionID)
      },
      resetWarning: () => lifecycle.resetWarning(),
      doctor: checkModels,
    })
    abortDoctor = commands.abortDoctor

    let optionsReloadTimers: ReturnType<typeof setTimeout>[] = []
    const fetchReloadedOptions = async () => {
      try {
        const response = await context.client.rpc?.call?.({
          rpcID: "ghost",
          method: "options",
          input: {},
          ...(context.location ? { location: context.location } : {}),
        })
        const raw = response?.output?.options
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return
        if (stableStringify(raw) === stableStringify(rawOptions)) return
        rawOptions = raw as Readonly<Record<string, unknown>>
        Object.assign(opts, resolveOptions(rawOptions, parseDisabledPaths))
        notifyOptionWarnings(rawOptions)
        catalog.clear()
        missingModels.clear()
        fallbacks.clear()
        lifecycle.resetWarning()
        cancelSuggestion()
        setOptionsRevision((value) => value + 1)
        const route = context.ui.router.current()
        if (route.type === "session") void lifecycle.run(route.sessionID)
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
    const offConfig = context.data.on("config.updated", () => scheduleOptionsReload())
    optionsReloadTimers = [
      setTimeout(() => void fetchReloadedOptions(), 100),
      setTimeout(() => void fetchReloadedOptions(), 500),
    ]

    const acceptLayer = () => {
      optionsRevision()
      return ghostBaseLayer(
        opts.acceptKeys.map((key) => acceptCommand(key, () => {
          const route = context.ui.router.current()
          return route.type === "session" ? route.sessionID : undefined
        }, () => suggestion()?.sessionID, (sessionID) => opts.acceptKeys.includes(key) && act(sessionID), (sessionID) => opts.acceptKeys.includes(key) && canAccept(sessionID))),
      )
    }
    const suggestLayer = () => ghostSuggestLayer(state.enabled, (input) => commands.run(input))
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
      for (const timer of optionsReloadTimers) clearTimeout(timer)
      optionsReloadTimers = []
      offConfig()
      abortDoctor()
      lifecycle.dispose()
      suggestions.clear()
      reverted.clear()
      setSuggestion(undefined)
      context.renderer.removeFrameCallback(beforeRender)
      disposeRouteWatcher()
      offEvents.forEach((off) => off())
      offInput()
      offComposer()
    }
  },
})

export default createGhostPlugin()
