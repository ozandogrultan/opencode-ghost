import { errorDetail, formatDiagnostics, modelLabel, type Diagnostics } from "./diagnostics"
import type { createFallbacks } from "./fallback"
import { parseSuggestCommand, type ResolvedOptions } from "./options"
import type { createMissingModels } from "./stateless"
import type { Catalog } from "./text"
import type { GhostStateStorage } from "./state"

const INVALID_COMMAND = "Use /suggest, /suggest model provider/model[@variant], /suggest model clear, /suggest debug [on|off], /suggest log, /suggest doctor, or /suggest reset"

function formatRemaining(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
}

export type SuggestCommandRuntime = {
  options: ResolvedOptions
  state: GhostStateStorage
  catalog: Pick<Catalog, "clear">
  missingModels: ReturnType<typeof createMissingModels>
  fallbacks: ReturnType<typeof createFallbacks>
  usage: ReturnType<typeof import("./diagnostics").createUsage>
  diagnostics: Diagnostics
  displayLog: Diagnostics
  location: () => unknown
  live: () => string
  toast: (message: string, variant?: "warning", title?: string) => void
  alert: (title: string, message: string) => Promise<void> | void
  clearSuggestion: () => void
  onEnabled: () => void
  resetWarning: () => void
  doctor: (signal: AbortSignal) => Promise<string[]>
}

/** Shared `/suggest` command dispatcher used by TUI keymap and Desktop slash command. */
export function createSuggestCommands(runtime: SuggestCommandRuntime) {
  let doctorController: AbortController | undefined
  const abortDoctor = () => {
    doctorController?.abort()
    doctorController = undefined
  }

  const run = async (input?: string): Promise<void> => {
    const command = parseSuggestCommand(input)
    if (command.type === "model") {
      abortDoctor()
      runtime.clearSuggestion()
      runtime.resetWarning()
      runtime.catalog.clear()
      runtime.missingModels.clear()
      runtime.fallbacks.clear()
      await runtime.state.update((draft) => { draft.model = command.model })
      runtime.clearSuggestion()
      const current = runtime.state.get()
      runtime.toast(`Suggestion model: ${current.model ?? runtime.options.model ?? "OpenCode small default"}`)
      return
    }
    if (command.type === "debug") {
      let next = false
      await runtime.state.update((draft) => {
        next = command.value ?? (draft.debug !== true)
        draft.debug = next
      })
      runtime.toast(`Ghost debug: ${next ? "on" : "off"}`)
      return
    }
    if (command.type === "doctor") {
      runtime.clearSuggestion()
      abortDoctor()
      const controller = new AbortController()
      doctorController = controller
      runtime.toast("Checking suggestion models...", undefined, "Ghost")
      let lines: string[]
      try {
        lines = await runtime.doctor(controller.signal)
      } catch (error) {
        lines = [`Model check failed: ${errorDetail(error)}`]
      }
      if (controller.signal.aborted) return
      if (doctorController === controller) doctorController = undefined
      await runtime.alert("Ghost — model check", lines.join("\n"))
      return
    }
    if (command.type === "reset") {
      abortDoctor()
      runtime.clearSuggestion()
      runtime.catalog.clear()
      runtime.missingModels.clear()
      runtime.fallbacks.clear()
      runtime.resetWarning()
      runtime.toast("Suggestion retry state reset")
      return
    }
    if (command.type === "log") {
      const state = runtime.state.get()
      const override = state.model ?? runtime.options.model
      const configured = runtime.options.fallbackModels.length
        ? runtime.options.fallbackModels.map(modelLabel).join(" -> ")
        : "none"
      const cooling = runtime.fallbacks.snapshot(runtime.location()).map(({ model, remainingMs }) => `${modelLabel(model)} ${formatRemaining(remainingMs)}`)
      const summary = `suggestions ${state.enabled ? "on" : "off"}, debug ${state.debug === true ? "on" : "off"}, model ${override ?? "OpenCode small default"}\nfallbacks ${configured}${cooling.length ? `; cooling ${cooling.join(", ")}` : ""}`
      const message = `${summary}\n\nNow\n${runtime.live()}\n\nAccepted since the plugin loaded\n${runtime.usage.format()}\n\nDisplay changes\n${runtime.displayLog.list().length ? formatDiagnostics(runtime.displayLog.list()) : "None recorded yet."}\n\nGenerations\n${formatDiagnostics(runtime.diagnostics.list())}`
      await runtime.alert("Ghost — diagnostics", message)
      return
    }
    if (command.type === "invalid") {
      runtime.toast(INVALID_COMMAND, "warning")
      return
    }
    abortDoctor()
    runtime.clearSuggestion()
    let next = false
    await runtime.state.update((draft) => {
      next = !draft.enabled
      draft.enabled = next
    })
    runtime.clearSuggestion()
    if (!next) {
      runtime.toast("Prompt suggestions: off")
      return
    }
    runtime.toast("Prompt suggestions: on")
    runtime.catalog.clear()
    runtime.missingModels.clear()
    runtime.fallbacks.clear()
    runtime.onEnabled()
  }

  return { run, abortDoctor }
}
