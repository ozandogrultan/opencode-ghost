import { modelKey, parseModel, type SuggestionModel } from "./text"
import { canonicalKey, isValidKey } from "./keys"
import { parseDisabledPaths as parseBrowserDisabledPaths } from "./paths-browser"

export type DisabledPathParser = (value: unknown) => { paths: string[]; invalid: string[] }

export type GhostOptions = {
  enabled?: boolean
  model?: string
  fallbackModels?: string[]
  disabledPaths?: string[]
  acceptKeys?: string[]
  maxChars?: number
  idleDelayMs?: number
  recentMessages?: number
  system?: string
}

export type ResolvedOptions = {
  enabled: boolean
  model: string | undefined
  fallbackModels: SuggestionModel[]
  disabledPaths: string[]
  acceptKeys: string[]
  maxChars: number
  idleDelayMs: number
  recentMessages: number
  system: string
}

export const DEFAULT_SYSTEM = [
  "You write the next message that the USER of a coding agent would send.",
  "Write what the user says AFTER the assistant's latest reply.",
  "",
  "Rules:",
  "- Move the conversation forward. Never repeat, quote, or paraphrase the user's own previous message.",
  "- Copy the tone, language and length of the user's earlier messages in the transcript, even when the assistant uses another language: short, direct, one line, plain text only.",
  '- If the assistant proposed a single next step or asked for approval, a brief affirmation such as "Yes." or "Go ahead." is best.',
  "- If the assistant offered options or recommended one, pick the recommended option, or the first one if none is recommended.",
  "- If the assistant asked a question the transcript answers, answer it briefly.",
  '- If the tool activity shows a failure that the assistant did not mention, the user asks about it, for example "did that last command fail?".',
  "- Never invent a question or a new task. An answered question with nothing left to do gets NONE.",
  "- If the work is finished and verified and the user mentioned a next step earlier in the transcript (commit, open the PR, or run the remaining checks), ask for that step now. Never add one they did not mention.",
  "- No markdown, no quotes, no backticks, no preamble.",
  "",
  "Examples:",
  "Assistant: I ran the tests - 13 passed, 0 failed.",
  "Next user message: great, thanks",
  "Assistant: That changes the hook contract. Want me to proceed?",
  "Next user message: yes, go ahead",
  "Assistant: Which model should the small tasks use?",
  "Next user message: the fast free one",
  "Assistant: I see two approaches. A (recommended) patches the parser; B rewrites the loader.",
  "Next user message: go with A",
  "Tool activity: edit ok, shell failed",
  "Assistant: The change is in.",
  "Next user message: did that last command fail?",
  "Assistant: The fix is in and verified. Anything else?",
  "Next user message: NONE",
  "",
  "Output exactly NONE when no reply is clearly right: the assistant only reported status with nothing pending, or the answer needs information only the user has.",
].join("\n")

const DEFAULTS = {
  enabled: true,
  acceptKeys: ["tab", "right"],
  maxChars: 120,
  idleDelayMs: 500,
  recentMessages: 10,
}

const MAX_CHARS = 10_000
const MAX_IDLE_DELAY_MS = 2_147_483_647
const MAX_RECENT_MESSAGES = 1_000

const REMOVED_OPTION_KEYS = ["endpoint", "apiKey", "internalSessionMarkerDir", "argHints"] as const

export function removedOptionKeys(raw: Readonly<Record<string, unknown>> | undefined): string[] {
  if (!raw) return []
  return REMOVED_OPTION_KEYS.filter((key) => key in raw)
}

function parseFallbackModels(value: unknown): { models: SuggestionModel[]; invalid: string[] } {
  if (value === undefined) return { models: [], invalid: [] }
  if (!Array.isArray(value)) return { models: [], invalid: ["expected an array"] }
  const models: SuggestionModel[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const [index, spec] of value.entries()) {
    const label = typeof spec === "string" ? spec.trim() : String(spec)
    const model = typeof spec === "string" ? parseModel(label) : undefined
    if (!model) {
      invalid.push(label || `fallbackModels[${index}]`)
      continue
    }
    const key = modelKey(model)
    if (!seen.has(key)) {
      seen.add(key)
      models.push(model)
    }
  }
  return { models, invalid }
}

export function invalidFallbackModels(options: Readonly<Record<string, unknown>> | undefined): string[] {
  return parseFallbackModels((options as GhostOptions | undefined)?.fallbackModels).invalid
}

export function invalidDisabledPaths(
  options: Readonly<Record<string, unknown>> | undefined,
  parseDisabledPaths: DisabledPathParser = parseBrowserDisabledPaths,
): string[] {
  return parseDisabledPaths((options as GhostOptions | undefined)?.disabledPaths).invalid
}

export function resolveOptions(
  options: Readonly<Record<string, unknown>> | undefined,
  parseDisabledPaths: DisabledPathParser = parseBrowserDisabledPaths,
): ResolvedOptions {
  const input = (options ?? {}) as GhostOptions
  const maxChars = input.maxChars
  const idleDelayMs = input.idleDelayMs
  const recentMessages = input.recentMessages
  const acceptKeys = Array.isArray(input.acceptKeys)
    ? [...new Set(input.acceptKeys.filter((key) => typeof key === "string" && key.trim() && isValidKey(key)).map(canonicalKey))]
    : []
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : DEFAULTS.enabled,
    model: typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined,
    fallbackModels: parseFallbackModels(input.fallbackModels).models,
    disabledPaths: parseDisabledPaths(input.disabledPaths).paths,
    acceptKeys: acceptKeys.length > 0 ? acceptKeys : [...DEFAULTS.acceptKeys],
    maxChars:
      typeof maxChars === "number" && Number.isInteger(maxChars) && maxChars > 0 && maxChars <= MAX_CHARS ? maxChars : DEFAULTS.maxChars,
    idleDelayMs:
      typeof idleDelayMs === "number" && Number.isFinite(idleDelayMs) && idleDelayMs >= 0 && idleDelayMs <= MAX_IDLE_DELAY_MS
        ? idleDelayMs
        : DEFAULTS.idleDelayMs,
    recentMessages:
      typeof recentMessages === "number" && Number.isInteger(recentMessages) && recentMessages > 0 && recentMessages <= MAX_RECENT_MESSAGES
        ? recentMessages
        : DEFAULTS.recentMessages,
    system: typeof input.system === "string" && input.system.trim() ? input.system : DEFAULT_SYSTEM,
  }
}

export type SuggestCommand =
  | { type: "toggle" }
  | { type: "model"; model: string | undefined }
  | { type: "debug"; value: boolean | undefined }
  | { type: "doctor" }
  | { type: "reset" }
  | { type: "log" }
  | { type: "invalid" }

export function parseSuggestCommand(input: string | undefined): SuggestCommand {
  const raw = input?.trim() ?? ""
  if (!raw) return { type: "toggle" }
  if (raw === "log") return { type: "log" }
  if (raw === "doctor") return { type: "doctor" }
  if (raw === "reset") return { type: "reset" }
  if (raw === "debug") return { type: "debug", value: undefined }
  const debug = /^debug\s+(on|off)$/.exec(raw)
  if (debug) return { type: "debug", value: debug[1] === "on" }
  const match = /^model\s+(\S+)$/.exec(raw)
  if (!match || (match[1] !== "clear" && !parseModel(match[1]))) return { type: "invalid" }
  return { type: "model", model: match[1] === "clear" ? undefined : match[1] }
}

export function suggestionModel(runtime: string | undefined, configured: string | undefined) {
  const spec = runtime ?? configured
  if (spec === undefined) return undefined
  const model = parseModel(spec)
  if (!model) throw new Error("Invalid suggestion model; set /suggest model provider/model")
  return model
}


export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}
