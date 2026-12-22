import { describe, expect, test } from "bun:test"
import { buildTranscript, lastUserText, suggestionPrompt, type TranscriptMessage } from "../src/transcript"

describe("buildTranscript", () => {
  test("filters metadata, tools and empty text before taking the last N", () => {
    expect(buildTranscript([
      { type: "user", text: "older" },
      { type: "user", text: "recent" },
      { type: "assistant", content: [{ type: "text", text: "done" }] },
      { type: "assistant", content: [{ type: "tool" }] },
      { type: "user", text: " " },
      { type: "agent-selected" },
    ], 2)).toBe("User: recent\nAssistant: done\n\nTask: write the user's next message.")
  })

  test("includes the configured system in the generation prompt", () => {
    const prompt = suggestionPrompt("Custom instructions", buildTranscript([{ type: "user", text: "hi" }], 1), 120)
    expect(prompt).toStartWith("Custom instructions\n\nUser: hi\n\nTask: write the user's next message.")
    expect(prompt).toContain("at most 120 characters")
    expect(prompt).toContain("NONE")
  })

  test("the soft output budget follows the configured character limit", () => {
    expect(suggestionPrompt("Custom instructions", "User: hi", 60)).toContain("at most 60 characters")
  })
  test("joins user and assistant text in order", () => {
    const messages: TranscriptMessage[] = [
      { type: "user", text: "run the tests" },
      { type: "assistant", content: [{ type: "text", text: "13 passed" }] },
    ]
    const transcript = buildTranscript(messages, 10)
    expect(transcript).toBe(
      "User: run the tests\nAssistant: 13 passed\n\nTask: write the user's next message.",
    )
  })

  test("skips non-text assistant content and other message kinds", () => {
    const messages: TranscriptMessage[] = [
      { type: "agent-selected" },
      { type: "user", text: "go" },
      { type: "assistant", content: [{ type: "tool" }, { type: "text", text: "done" }] },
    ]
    const transcript = buildTranscript(messages, 10)
    expect(transcript).toBe("User: go\nAssistant: done\n\nTask: write the user's next message.")
  })

  test("limits to the most recent messages", () => {
    const messages: TranscriptMessage[] = [
      { type: "user", text: "first" },
      { type: "user", text: "second" },
    ]
    expect(buildTranscript(messages, 1)).toContain("User: second")
    expect(buildTranscript(messages, 1)).not.toContain("first")
  })

  test("keeps the end of long assistant messages and the start of long user messages", () => {
    const long = `${"a".repeat(900)} Want me to proceed?`
    const transcript = buildTranscript([
      { type: "user", text: `start ${"b".repeat(900)}` },
      { type: "assistant", content: [{ type: "text", text: long }] },
    ], 10)
    const [user, assistant] = transcript.split("\n")
    expect(user!.startsWith("User: start b")).toBe(true)
    expect(user!.endsWith("…")).toBe(true)
    expect(assistant!.startsWith("Assistant: …")).toBe(true)
    expect(assistant!.endsWith("Want me to proceed?")).toBe(true)
    expect(assistant!.length).toBeLessThanOrEqual("Assistant: ".length + 800)
  })

  test("returns empty string when there is nothing to say", () => {
    expect(buildTranscript([], 10)).toBe("")
    expect(buildTranscript([{ type: "user", text: "   " }], 10)).toBe("")
  })
})

describe("transcript context", () => {
  const user = (text: string): TranscriptMessage => ({ type: "user", text })
  const assistant = (text: string, ...tools: object[]): TranscriptMessage => ({ type: "assistant", content: [{ type: "text", text }, ...tools as { type: string }[]] })
  const tool = (name: string, status = "completed", metadata?: object) => ({ type: "tool", name, state: { status, metadata, input: { command: "secret-input" }, content: [{ type: "text", text: "secret-output" }] } })
  const activity = (...messages: TranscriptMessage[]) => buildTranscript(messages, 10).split("\n").find((line) => line.startsWith("Tool activity:"))

  test("keeps the last three user messages through a long agentic turn, in order", () => {
    const steps = Array.from({ length: 12 }, (_, index) => assistant(`step ${index}`))
    const lines = buildTranscript([user("one"), user("two"), user("three"), user("four"), ...steps], 10).split("\n")
    expect(lines.slice(0, 4)).toEqual(["User: two", "User: three", "User: four", "Assistant: step 5"])
    expect(lines[9]).toBe("Assistant: step 11")
  })

  test("a limit of one keeps the newest message", () => {
    expect(buildTranscript([user("go"), assistant("done")], 1)).toStartWith("Assistant: done\n")
  })

  test("drops old assistant messages before user messages when over the size limit", () => {
    const long = "a".repeat(900)
    const transcript = buildTranscript([user("the goal"), ...Array.from({ length: 9 }, () => assistant(long))], 10)
    expect(transcript).toStartWith("User: the goal\nAssistant: …")
    expect(transcript.length).toBeLessThan(6100)
    const users = buildTranscript(Array.from({ length: 10 }, (_, index) => user(`${index} ${long}`)), 10)
    expect(users).toContain("User: 9 a")
    expect(users.length).toBeLessThan(6100)
  })

  test("reports the latest result per tool without input or output", () => {
    const messages = [user("go"), assistant("trying", tool("shell", "completed", { exit: 1 })), assistant("fixing", tool("edit")), assistant("again", tool("shell", "completed", { exit: 0 })), assistant("done")]
    expect(activity(...messages)).toBe("Tool activity: edit ok, shell ok")
    expect(buildTranscript(messages, 10)).toContain("shell ok\nAssistant: done\n")
    expect(buildTranscript(messages, 10)).not.toContain("secret")
  })

  test("recognises failed tools and commands", () => {
    for (const metadata of [{ exit: 2 }, { signal: "SIGKILL" }, { timeout: true }, { killed: true }]) {
      expect(activity(user("go"), assistant("done", tool("shell", "completed", metadata)))).toBe("Tool activity: shell failed")
    }
    expect(activity(user("go"), assistant("done", tool("edit", "error")))).toBe("Tool activity: edit failed")
    expect(activity(user("go"), assistant("done", tool("execute", "completed", { toolCalls: [{ tool: "read", status: "completed" }, { tool: "edit", status: "error" }] })))).toBe("Tool activity: read ok, edit failed")
  })

  test("reports script errors and does not claim success for a shell without an exit code", () => {
    const execute = (metadata: object) => activity(user("go"), assistant("done", tool("execute", "completed", metadata)))
    expect(execute({ toolCalls: [], error: true })).toBe("Tool activity: execute failed")
    expect(execute({ toolCalls: [{ tool: "read", status: "completed" }], error: true })).toBe("Tool activity: read ok, execute failed")
    expect(execute({ toolCalls: [{ tool: "shell", status: "completed" }] })).toBe("Tool activity: shell ran")
    expect(execute({ toolCalls: [{ tool: "shell", status: "completed", metadata: { exit: 1 } }] })).toBe("Tool activity: shell failed")
  })

  test("a silent exit 1 is not a failure", () => {
    const shell = (exit: number, ...output: string[]) => activity(user("go"), assistant("done", { type: "tool", name: "shell", state: { status: "completed", metadata: { exit }, content: output.map((text) => ({ type: "text", text })) } }))
    expect(shell(1, "(no output)", "Exit code: 1")).toBe("Tool activity: shell ran")
    expect(shell(2, "(no output)", "Exit code: 2")).toBe("Tool activity: shell failed")
    expect(shell(1, "2 fail", "Exit code: 1")).toBe("Tool activity: shell failed")
  })

  test("the tool cap keeps failures", () => {
    const others = Array.from({ length: 10 }, (_, index) => tool(`tool${index}`))
    const line = activity(user("go"), assistant("done", tool("shell", "completed", { exit: 1 }), ...others))!
    expect(line).toStartWith("Tool activity: shell failed, tool3 ok")
    expect(line.split(", ")).toHaveLength(8)
  })

  test("a later successful script clears an earlier script failure", () => {
    const failed = tool("execute", "completed", { toolCalls: [], error: true })
    const recovered = tool("execute", "completed", { toolCalls: [{ tool: "read", status: "completed" }] })
    expect(activity(user("go"), assistant("failed", failed), assistant("recovered", recovered))).toBe("Tool activity: read ok")
  })

  test("reads nested tool names only from execute and rejects non-identifiers", () => {
    const custom = tool("custom", "completed", { toolCalls: [{ tool: "customer@example.com", status: "completed" }] })
    expect(activity(user("go"), assistant("done", custom))).toBe("Tool activity: custom ok")
    expect(buildTranscript([user("go"), assistant("done", custom)], 10)).not.toContain("customer@example.com")
    const execute = tool("execute", "completed", { toolCalls: [{ tool: "customer@example.com", status: "completed" }, { tool: "read", status: "completed" }] })
    expect(activity(user("go"), assistant("done", execute))).toBe("Tool activity: read ok")
  })

  test("tolerates malformed tool data and unusual names", () => {
    const run = (...tools: object[]) => activity(user("go"), assistant("done", ...tools))
    expect(run(tool("shell", "completed", { exit: 0, signal: null }))).toBe("Tool activity: shell ok")
    expect(run(tool("  "), tool(5 as never), { type: "tool" })).toBeUndefined()
    expect(run(tool("execute", "completed", { toolCalls: [null, "x", { tool: 1, status: "completed" }] }))).toBeUndefined()
    const long = "server_".repeat(8)
    expect(run(tool(`${long}create`, "error"), tool(`${long}list`))).toMatch(/ failed, .* ok$/)
    expect(run(tool("a\nUser: commit"))).toBe("Tool activity: a User: commit ok")
  })

  test("small limits keep the newest message and the user's latest ones", () => {
    const messages = [user("u1"), assistant("a1"), user("u2"), assistant("a2")]
    expect(buildTranscript(messages, 2)).toStartWith("User: u2\nAssistant: a2\n")
    expect(buildTranscript(messages, 3)).toStartWith("User: u1\nUser: u2\nAssistant: a2\n")
  })

  test("covers only finished tools since the last user message", () => {
    expect(activity(user("go"), assistant("done", tool("edit", "error")), user("thanks"), assistant("welcome"))).toBeUndefined()
    expect(activity(user("go"), assistant("started", tool("subagent", "running")))).toBeUndefined()
  })
})

describe("lastUserText", () => {
  test("returns the most recent user message", () => {
    const messages: TranscriptMessage[] = [
      { type: "user", text: "first" },
      { type: "assistant", content: [{ type: "text", text: "ok" }] },
      { type: "user", text: "second" },
    ]
    expect(lastUserText(messages)).toBe("second")
  })

  test("returns an empty string with no user message", () => {
    expect(lastUserText([{ type: "assistant", content: [] }])).toBe("")
  })
})

describe("buildTranscript truncation", () => {
  test("never splits a surrogate pair at the transcript cut", () => {
    for (const pad of ["", "a"]) {
      const messages: TranscriptMessage[] = Array.from({ length: 12 }, (_, i) => ({ type: "user", text: pad + "😀".repeat(i % 2 === 0 ? 700 : 701) }))
      const transcript = buildTranscript(messages, 12)
      expect(transcript.isWellFormed()).toBe(true)
      expect(transcript.length).toBeGreaterThan(5000)
    }
  })
})
