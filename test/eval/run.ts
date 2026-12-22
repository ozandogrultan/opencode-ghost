import { parseArgs } from "node:util"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { errorDetail, modelLabel } from "../../src/diagnostics"
import { resolveOptions } from "../../src/options"
import { generateOnce, withTimeout } from "../../src/stateless"
import { interpretReply, parseModel, resolveExplicitModel, resolveSmallModel } from "../../src/text"
import { buildTranscript, lastUserText, suggestionPrompt } from "../../src/transcript"
import { fixtures } from "./fixtures"
import { median, passes } from "./score"

const TIMEOUT_MS = 15_000

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: "string", default: "3" }, system: { type: "string" } },
})
const runs = Number(values.runs)
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer")
const specs = positionals.map((spec) => {
  const model = parseModel(spec)
  if (!model) throw new Error(`Invalid model: ${spec}; use provider/model[@variant]`)
  return model
})
const system = values.system === undefined ? undefined : await Bun.file(values.system).text()
if (system !== undefined && !system.trim()) throw new Error("The --system file is empty")
const opts = resolveOptions({ system })

const endpoint = await Service.discover()
if (!endpoint) throw new Error("No running OpenCode server found; start opencode first")
const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
const location = { directory: process.cwd() }
const { signal } = new AbortController()

let errors = 0
for (const spec of specs.length ? specs : [undefined]) {
  const model = await withTimeout((current) => spec
    ? resolveExplicitModel(client, location, current, spec)
    : resolveSmallModel(client, location, current), signal, TIMEOUT_MS).catch((error) => {
    console.error(`\n${spec ? modelLabel(spec) : "default model"}: ${errorDetail(error)}`)
    return null
  })
  if (!model) {
    if (model === undefined) console.error("\nThe model catalog is empty; try again once OpenCode has loaded")
    errors++
    continue
  }
  console.log(`\n${modelLabel(model)}`)
  const latencies: number[] = []
  const outcomes: Record<string, number> = {}
  let passed = 0
  for (const fixture of fixtures) {
    const prompt = suggestionPrompt(opts.system, buildTranscript(fixture.messages, opts.recentMessages), opts.maxChars)
    const misses: string[] = []
    let hits = 0
    for (let run = 0; run < runs; run++) {
      const started = performance.now()
      try {
        const { text } = await withTimeout((current) => generateOnce(client, prompt, model, current), signal, TIMEOUT_MS)
        latencies.push(Math.round(performance.now() - started))
        const reply = interpretReply(text, lastUserText(fixture.messages), opts.maxChars)
        outcomes[reply.outcome] = (outcomes[reply.outcome] ?? 0) + 1
        if (passes(fixture, reply)) hits++
        else misses.push(reply.text ?? `(${reply.outcome})`)
      } catch (error) {
        errors++
        outcomes.error = (outcomes.error ?? 0) + 1
        misses.push(`error: ${errorDetail(error)}`)
      }
    }
    passed += hits
    console.log(`  ${hits}/${runs}  ${fixture.name}`)
    for (const miss of new Set(misses)) console.log(`         ${miss}`)
  }
  console.log(`  ${passed}/${fixtures.length * runs} passed, median ${median(latencies) ?? "—"} ms; ${Object.entries(outcomes).map(([name, count]) => `${name} ${count}`).join(", ")}`)
}
if (errors) process.exitCode = 1
