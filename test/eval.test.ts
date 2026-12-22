import { describe, expect, test } from "bun:test"
import { resolveOptions } from "../src/options"
import { interpretReply } from "../src/text"
import { buildTranscript, lastUserText } from "../src/transcript"
import { fixtures } from "./eval/fixtures"
import { median, passes } from "./eval/score"

describe("suggestion fixtures", () => {
  test("have unique names and a transcript", () => {
    expect(new Set(fixtures.map(({ name }) => name)).size).toBe(fixtures.length)
    for (const { messages } of fixtures) expect(buildTranscript(messages, resolveOptions(undefined).recentMessages)).not.toBe("")
  })

  test("score what would be displayed", () => {
    const reply = (raw: string) => interpretReply(raw, "run the tests", 40)
    expect(passes({ expected: /commit/ }, reply("commit it"))).toBe(true)
    expect(passes({ expected: /commit/, reject: /don't/ }, reply("don't commit it"))).toBe(false)
    expect(passes({ expected: /tests/ }, reply("run the tests"))).toBe(false)
    expect(passes({ expected: "none" }, reply("NONE"))).toBe(true)
    expect(passes({ expected: "none" }, reply("thanks"))).toBe(false)
  })

  for (const fixture of fixtures) {
    test(`${fixture.name}: accepts good samples and rejects bad ones`, () => {
      const previous = lastUserText(fixture.messages)
      for (const sample of fixture.good) expect([sample, passes(fixture, interpretReply(sample, previous, 120))]).toEqual([sample, true])
      for (const sample of fixture.bad) expect([sample, passes(fixture, interpretReply(sample, previous, 120))]).toEqual([sample, false])
    })
  }

  test("median handles odd, even and empty samples", () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 4])).toBe(3)
    expect(median([])).toBeUndefined()
  })
})

describe("interpretReply", () => {
  test("reports the outcome and length of each kind of reply", () => {
    const reply = (raw: string | undefined) => interpretReply(raw, "run the tests", 20)
    expect(reply("open the PR")).toEqual({ outcome: "ok", chars: 11, text: "open the PR" })
    expect(reply("Run the tests.")).toEqual({ outcome: "echo", chars: 14 })
    expect(reply("commit everything and open the PR")).toEqual({ outcome: "too-long", chars: 33 })
    expect(reply("NONE")).toEqual({ outcome: "empty" })
    expect(reply("  ")).toEqual({ outcome: "empty", chars: 2 })
    expect(reply(undefined)).toEqual({ outcome: "empty" })
  })
})
