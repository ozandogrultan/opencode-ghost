import { clip, clipTail, collapse } from "./text"

const MAX_MESSAGE_CHARS = 800
const MAX_TRANSCRIPT_CHARS = 6000
const MIN_USER_MESSAGES = 3
const MAX_TOOLS = 8
const MAX_TOOL_NAME_CHARS = 40
// Only `execute` wraps nested Code Mode tool calls; other tools' metadata is not tool names.
const NESTED_TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:/-]{0,63}$/

type ToolState = { readonly status: string; readonly metadata?: Readonly<Record<string, unknown>>; readonly content?: unknown }
type Entry = { role: "User" | "Assistant"; text: string }

export type TranscriptMessage =
  | { readonly type: "user"; readonly text: string }
  | { readonly type: "assistant"; readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string; readonly name?: string; readonly state?: ToolState }> }
  | { readonly type: string }

function messageText(message: TranscriptMessage): Entry | undefined {
  if (message.type === "user" && "text" in message) return { role: "User", text: message.text }
  if (message.type === "assistant" && "content" in message) {
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join(" ")
    return { role: "Assistant", text }
  }
  return undefined
}

/** Keeps the newest message, then up to MIN_USER_MESSAGES of the user's, then the most recent others. */
function selectEntries(entries: readonly Entry[], limit: number): Entry[] {
  const newest = entries.at(-1)
  if (!newest) return []
  const users = entries.slice(0, -1).filter((entry) => entry.role === "User").slice(-MIN_USER_MESSAGES)
  const others = entries.slice(0, -1).filter((entry) => !users.includes(entry)).reverse()
  const kept = new Set([newest, ...users.reverse(), ...others].slice(0, limit))
  return entries.filter((entry) => kept.has(entry))
}

type ToolResult = "ok" | "failed" | "ran"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** `grep`, `diff -q` and `test` exit 1 silently to answer "no". */
function silentNo(exit: unknown, content: unknown): boolean {
  const first: unknown = Array.isArray(content) ? content[0] : undefined
  return exit === 1 && isRecord(first) && typeof first.text === "string" && first.text === "(no output)"
}

/** A finished call's result; "ran" means a shell command whose success is unknown. */
function toolResult(name: string, status: unknown, metadata: unknown, content?: unknown): ToolResult | undefined {
  if (status === "error") return "failed"
  if (status !== "completed") return undefined
  const data = isRecord(metadata) ? metadata : {}
  if (name === "execute") return data.error === true ? "failed" : "ok"
  if (name !== "shell") return "ok"
  if (typeof data.signal === "string" || data.timeout === true || data.killed === true) return "failed"
  if (typeof data.exit !== "number" || silentNo(data.exit, content)) return "ran"
  return data.exit === 0 ? "ok" : "failed"
}

/** Tools finished since the user's last message with the result of each one's latest call; never their input or output. */
function toolActivity(messages: readonly TranscriptMessage[]): string | undefined {
  const results = new Map<string, ToolResult>()
  const record = (name: unknown, status: unknown, metadata: unknown, content?: unknown) => {
    const label = typeof name === "string" ? collapse(name) : ""
    const result = label && toolResult(label, status, metadata, content)
    if (!result) return
    results.delete(label)
    results.set(label, result)
  }
  for (const message of messages.slice(messages.findLastIndex(({ type }) => type === "user") + 1)) {
    if (message.type !== "assistant" || !("content" in message)) continue
    for (const { type, name, state } of message.content) {
      if (type !== "tool" || !state) continue
      const nested = name === "execute" && Array.isArray(state.metadata?.toolCalls) ? state.metadata.toolCalls.filter(isRecord) : []
      for (const call of nested) {
        if (typeof call.tool === "string" && NESTED_TOOL_NAME.test(call.tool)) record(call.tool, call.status, call.metadata)
      }
      if (nested.length === 0) {
        record(name, state.status, state.metadata, state.content)
      } else if (toolResult(name ?? "", state.status, state.metadata, state.content) === "ok") {
        // A later successful script run supersedes an earlier script failure.
        results.delete("execute")
      } else {
        record(name, state.status, state.metadata, state.content)
      }
    }
  }
  if (results.size === 0) return undefined
  const recent = [...results].reverse()
  const kept = new Set([...recent.filter(([, result]) => result === "failed"), ...recent.filter(([, result]) => result !== "failed")]
    .slice(0, MAX_TOOLS).map(([name]) => name))
  return `Tool activity: ${[...results].filter(([name]) => kept.has(name)).map(([name, result]) => `${clip(name, MAX_TOOL_NAME_CHARS)} ${result}`).join(", ")}`
}

export function buildTranscript(messages: readonly TranscriptMessage[], recentMessages: number): string {
  const entries = selectEntries(messages.map(messageText).filter((entry) => entry !== undefined && entry.text.trim() !== "") as Entry[], recentMessages)
  if (entries.length === 0) return ""
  const lines = entries.map(({ role, text }) => ({
    role,
    text: `${role}: ${(role === "Assistant" ? clipTail : clip)(text, MAX_MESSAGE_CHARS)}`,
  }))
  const activity = lines.at(-1)?.role === "Assistant" ? toolActivity(messages) : undefined
  let size = lines.reduce((total, line) => total + line.text.length + 1, activity?.length ?? 0)
  // Drop older assistant messages first so the user's own words survive.
  while (size > MAX_TRANSCRIPT_CHARS && lines.length > 1) {
    const oldest = lines.slice(0, -1).findIndex(({ role }) => role === "Assistant")
    const [dropped] = lines.splice(Math.max(0, oldest), 1)
    size -= dropped!.text.length + 1
  }
  const text = lines.map((line) => line.text)
  if (activity) text.splice(-1, 0, activity)
  return `${text.join("\n")}\n\nTask: write the user's next message.`
}

type TurnMessage = { readonly type?: unknown; readonly id?: unknown }

export function lastTurnKey(messages: readonly TurnMessage[]): string | undefined {
  let lastAssistant: string | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message) continue
    const id = typeof message.id === "string" && message.id ? message.id : `${String(message.type)}:${index}`
    if (message.type === "assistant") {
      lastAssistant ??= id
      continue
    }
    if (message.type === "user") return `${id}:${lastAssistant ?? ""}`
  }
  return undefined
}

export function createTurnTracker(limit = 1024) {
  const turns = new Map<string, string>()
  return {
    claim(sessionID: string, messages: readonly TurnMessage[]): boolean {
      const key = lastTurnKey(messages)
      if (!key || turns.get(sessionID) === key) return false
      turns.set(sessionID, key)
      if (turns.size > limit) turns.delete(turns.keys().next().value!)
      return true
    },
    clear(sessionID?: string) {
      if (sessionID === undefined) turns.clear()
      else turns.delete(sessionID)
    },
  }
}

export function lastUserText(messages: readonly TranscriptMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user") return (message as { text: string }).text
  }
  return ""
}

export function suggestionPrompt(system: string, transcript: string, maxChars: number): string {
  return `${system}\n\n${transcript}\n\nReturn one line of at most ${maxChars} characters. If no suggestion is appropriate, return NONE. Do not include explanations.`
}
