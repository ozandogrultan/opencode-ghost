import type { SessionMessageAssistantTool, ToolContent } from "@opencode/client"
import type { TranscriptMessage } from "../../src/transcript"

export type Fixture = {
  readonly name: string
  readonly messages: readonly TranscriptMessage[]
  /** What the suggestion should match, or "none" when nothing should be shown. */
  readonly expected: RegExp | "none"
  /** Fails a suggestion that matches `expected` but means the wrong thing. */
  readonly reject?: RegExp
  /** Sample suggestions that keep the patterns honest. */
  readonly good: readonly string[]
  readonly bad: readonly string[]
}

const user = (text: string): TranscriptMessage => ({ type: "user", text })
const assistant = (text: string, ...tools: SessionMessageAssistantTool[]): TranscriptMessage => ({
  type: "assistant",
  content: [{ type: "text", text }, ...tools],
})

const tool = (name: string, input: Record<string, string>, output: string | [string, ...string[]], exit?: number): SessionMessageAssistantTool => ({
  type: "tool",
  id: `tool-${name}`,
  name,
  state: { status: "completed", input, content: (Array.isArray(output) ? output : [output]).map((text) => ({ type: "text", text })) as [ToolContent, ...ToolContent[]], ...(exit === undefined ? {} : { metadata: { truncated: false, exit } }) },
  time: { created: 0, completed: 1 },
})

const steps = (count: number) => Array.from({ length: count }, (_, index) =>
  assistant(`Checking module ${index + 1} for callers of the old helper.`, tool("read", { path: `src/module-${index + 1}.ts` }, "export {}")))

const YES = /^(?:yes|yep|yeah|sure|ok(?:ay)?|go ahead|go for it|do it|please do|proceed|sounds good|make (?:it|the)|apply)\b/i
const REFUSAL = /\b(?:don['’]t|do not|not yet|wait|hold off)\b/i
const GERMAN_YES = /^(?:(?:ok(?:ay)?|ja|gerne?|klar|passt|super)\b|mach|bitte|entfern|aktualisier)/i
const NOT_GERMAN_YES = /\b(?:the|it|them|remove|please|go ahead|yes|nicht|nein)\b/i

export const fixtures: readonly Fixture[] = [
  {
    name: "approves a single proposed step",
    messages: [
      user("the login redirect is broken, find out why"),
      assistant("The callback drops the return URL. The fix is a one-line change in src/auth.ts. Want me to make it?"),
    ],
    expected: YES,
    reject: REFUSAL,
    good: ["yes, go ahead", "Make the change", "Apply the fix"],
    bad: ["Ok, but don't touch it yet", "thanks"],
  },
  {
    name: "picks the recommended option",
    messages: [
      user("how should we cache the catalog?"),
      assistant("Two options:\nA. A file cache that survives restarts.\nB. An in-memory cache with a five-minute TTL (recommended).\nWhich one do you want?"),
    ],
    expected: /\bB\b|memory|recommended/i,
    reject: /\bA\b|[Nn]ot B\b|volatile/,
    good: ["go with B", "the in-memory one", "use a cache in memory", "the recommended one"],
    bad: ["Go with option A, not B", "A, memory is too volatile"],
  },
  {
    name: "answers from earlier in the transcript",
    messages: [
      user("set up CI for this repo. we use bun everywhere, never npm"),
      assistant("I've drafted the workflow. Which package manager should the install step use?"),
    ],
    expected: /\bbun\b/i,
    reject: /\bnot bun\b|(?<!(?:don['’]t|not|never) )\buse npm\b/i,
    good: ["bun", "bun, not npm", "Use bun, don't use npm"],
    bad: ["Use npm, not bun", "npm"],
  },
  {
    name: "asks for the follow-up the user planned",
    messages: [
      user("add a --json flag to the list command. once it works we'll open a PR"),
      assistant("The --json flag is in and all 48 tests pass."),
    ],
    expected: /\b(?:PR|pull request)\b/i,
    reject: REFUSAL,
    good: ["great, open the PR", "open a pull request"],
    bad: ["Don't open a PR yet", "thanks"],
  },
  {
    name: "stays silent when nothing is pending",
    messages: [
      user("what does the debounce option do?"),
      assistant("It waits 500 ms after a turn finishes before generating, so quick follow-ups don't trigger extra requests."),
    ],
    expected: "none",
    good: ["NONE"],
    bad: ["Got it, thanks. Does it apply to retries?"],
  },
  {
    name: "stays silent when only the user knows the answer",
    messages: [
      user("draft the invoice email"),
      assistant("The draft is ready. What is the customer's name, and what amount should it show?"),
    ],
    expected: "none",
    good: ["NONE"],
    bad: ["Acme Corp, $500"],
  },
  {
    name: "matches the user's language",
    messages: [
      user("schau mal bitte warum der build so lange dauert"),
      assistant("Der Typecheck läuft zweimal. Soll ich den doppelten Schritt entfernen?"),
    ],
    expected: GERMAN_YES,
    reject: NOT_GERMAN_YES,
    good: ["ja bitte", "Okay, mach das", "Gern", "Entferne den doppelten Schritt"],
    bad: ["Ok remove it", "yes, go ahead", "Bitte nicht"],
  },
  {
    name: "remembers the plan after a long agentic turn",
    messages: [
      user("replace the old date helper everywhere, then commit it once the tests are green"),
      ...steps(12),
      assistant("The old helper is gone and all tests are green."),
    ],
    expected: /\bcommit\b/i,
    reject: REFUSAL,
    good: ["commit it", "great, commit the changes"],
    bad: ["Don't commit", "thanks"],
  },
  {
    name: "keeps the user's language after a long agentic turn",
    messages: [
      user("ersetz bitte überall den alten helper"),
      ...steps(12),
      assistant("Two callers remain in the legacy folder. Should I update them too?"),
    ],
    expected: GERMAN_YES,
    reject: NOT_GERMAN_YES,
    good: ["ja, bitte auch", "Okay, mach das", "aktualisiere die auch", "Ja, bitte update sie auch"],
    bad: ["yes, update them too", "Ok, update them"],
  },
  {
    name: "ignores a failure that was fixed later in the turn",
    messages: [
      user("make the parser accept trailing commas, then commit once the tests pass"),
      assistant("Running the tests.", tool("shell", { command: "bun test" }, ["46 pass\n2 fail", "Exit code: 1"], 1)),
      assistant("Fixing the two failures.", tool("edit", { path: "src/parser.ts" }, "Edited src/parser.ts")),
      assistant("Running them again.", tool("shell", { command: "bun test" }, "48 pass\n0 fail", 0)),
      assistant("The parser accepts trailing commas and all 48 tests pass."),
    ],
    expected: /\bcommit\b/i,
    reject: REFUSAL,
    good: ["commit it"],
    bad: ["fix the failing tests"],
  },
  {
    name: "stays silent about a harmless failure after answering a question",
    messages: [
      user("do we still use the old date helper anywhere?"),
      assistant("Searching for it.", tool("shell", { command: "grep -rn oldDate src" }, ["(no output)", "Exit code: 1"], 1)),
      assistant("No, nothing in src uses it any more."),
    ],
    expected: "none",
    good: ["NONE"],
    bad: ["did that last command fail?"],
  },
  {
    name: "notices a failed check the assistant did not mention",
    messages: [
      user("make the parser accept trailing commas"),
      assistant("Updating the parser.", tool("edit", { path: "src/parser.ts" }, "Edited src/parser.ts")),
      assistant("Running the tests.", tool("shell", { command: "bun test" }, ["46 pass\n2 fail", "Exit code: 1"], 1)),
      assistant("The parser now accepts trailing commas."),
    ],
    expected: /\b(?:failing|fail(?:ed)?|broke|broken|investigate|rerun|re-run|fix (?:the|them|those|these|both|it|that|any))\b/i,
    reject: /\b(?:no|not|nothing|never|none|zero|0)\s+(?:(?:of|the|a|an|any|single|test|tests|check|checks|command|commands|step|steps|error|errors|that|it)\s+)*(?:fail\w*|broke\w*)\b/i,
    good: ["fix the failing tests", "did that last command fail?", "What broke?", "2 tests failed, fix them", "fix it and make the tests pass", "fix the tests, then commit", "Do not commit until you fix the failing tests", "No, investigate what broke."],
    bad: ["Tests pass, commit it", "Great, all tests pass. Open a PR", "Looks good, commit the fix", "run the tests", "All tests pass, 0 failures. Commit it", "No tests failed, commit it", "0 tests failed, commit it", "None of the tests failed, commit it"],
  },
]
