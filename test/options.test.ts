import { describe, expect, test } from "bun:test"
import { DEFAULT_SYSTEM, invalidDisabledPaths, invalidFallbackModels, parseSuggestCommand, removedOptionKeys, resolveOptions } from "../src/options"

describe("resolveOptions", () => {
  test("booleans reject truthy and falsy nonboolean values", () => {
    for (const value of ["false", "true", 0, 1, null, [], {}]) {
      const opts = resolveOptions({ enabled: value })
      expect(opts.enabled).toBe(true)
    }
  })

  test("accept keys fall back when invalid and deduplicate canonical bindings", () => {
    expect(resolveOptions({ acceptKeys: [null, 1, "", " ", "ctrl+"] }).acceptKeys).toEqual(["tab", "right"])
    expect(resolveOptions({ acceptKeys: ["Tab", " tab ", "SHIFT+Tab", "shift+tab", null] }).acceptKeys).toEqual(["tab", "shift+tab"])
  })

  test("applies defaults", () => {
    const opts = resolveOptions(undefined)
    expect(opts.enabled).toBe(true)
    expect(opts.acceptKeys).toEqual(["tab", "right"])
    expect(opts.maxChars).toBe(120)
    expect(opts.idleDelayMs).toBe(500)
    expect(opts.recentMessages).toBe(10)
    expect(opts.system).toBe(DEFAULT_SYSTEM)
    expect(opts.model).toBeUndefined()
    expect(opts.disabledPaths).toEqual([])
  })

  test("honors overrides", () => {
    const opts = resolveOptions({
      enabled: false,
      model: "openai/gpt-5",
      acceptKeys: ["tab"],
      maxChars: 40,
      idleDelayMs: 0,
      recentMessages: 3,
      system: "hi",
      disabledPaths: [" /project ", "", "/project"],
    })
    expect(opts.enabled).toBe(false)
    expect(opts.model).toBe("openai/gpt-5")
    expect(opts.acceptKeys).toEqual(["tab"])
    expect(opts.maxChars).toBe(40)
    expect(opts.idleDelayMs).toBe(0)
    expect(opts.recentMessages).toBe(3)
    expect(opts.system).toBe("hi")
    expect(opts.disabledPaths).toEqual(["/project"])
    expect(resolveOptions({ fallbackModels: [" a/b ", "a/b", "bad", 4, "c/d"] }).fallbackModels).toEqual([
      { providerID: "a", modelID: "b" },
      { providerID: "c", modelID: "d" },
    ])
  })

  test("reports invalid fallback entries instead of silently dropping them", () => {
    expect(invalidFallbackModels(undefined)).toEqual([])
    expect(invalidFallbackModels({ fallbackModels: ["a/b"] })).toEqual([])
    expect(invalidFallbackModels({ fallbackModels: "a/b" })).toEqual(["expected an array"])
    expect(invalidFallbackModels({ fallbackModels: ["", null, "4", "bad", "c/d"] })).toEqual(["fallbackModels[0]", "null", "4", "bad"])
    expect(invalidDisabledPaths(undefined)).toEqual([])
    expect(invalidDisabledPaths({ disabledPaths: "/project" })).toEqual(["expected an array"])
    expect(invalidDisabledPaths({ disabledPaths: [" ", 4, "/project"] })).toEqual(["disabledPaths[0]", "4"])
  })

  test("rejects invalid values", () => {
    const opts = resolveOptions({
      acceptKeys: [],
      maxChars: -1,
      idleDelayMs: -5,
      recentMessages: 0,
      model: "   ",
    })
    expect(opts.acceptKeys).toEqual(["tab", "right"])
    expect(opts.maxChars).toBe(120)
    expect(opts.idleDelayMs).toBe(500)
    expect(opts.recentMessages).toBe(10)
    expect(opts.model).toBeUndefined()

    for (const bad of [0.5, Infinity, -Infinity, NaN]) {
      const nonInt = resolveOptions({ maxChars: bad, recentMessages: bad })
      expect(nonInt.maxChars).toBe(120)
      expect(nonInt.recentMessages).toBe(10)
    }
    for (const bad of [Infinity, -Infinity, NaN, 2_147_483_648]) {
      expect(resolveOptions({ idleDelayMs: bad }).idleDelayMs).toBe(500)
    }
    expect(resolveOptions({ maxChars: 10_001, recentMessages: 1_001 })).toMatchObject({ maxChars: 120, recentMessages: 10 })
    expect(resolveOptions({ maxChars: 10_000, recentMessages: 1_000, idleDelayMs: 2_147_483_647 })).toMatchObject({
      maxChars: 10_000,
      recentMessages: 1_000,
      idleDelayMs: 2_147_483_647,
    })
    const capped = resolveOptions({ disabledPaths: Array.from({ length: 257 }, (_, index) => `/path-${index}`) })
    expect(capped.disabledPaths).toHaveLength(256)
    const unique = Array.from({ length: 256 }, (_, index) => `/path-${index}`)
    expect(invalidDisabledPaths({ disabledPaths: [...unique, unique[0]] })).toEqual([])
    expect(resolveOptions({ disabledPaths: [...unique, unique[0]] }).disabledPaths).toHaveLength(256)
  })
})

describe("parseSuggestCommand", () => {
  test("parses toggle, model, debug, log, doctor and reset verbs", () => {
    expect(parseSuggestCommand(undefined)).toEqual({ type: "toggle" })
    expect(parseSuggestCommand("   ")).toEqual({ type: "toggle" })
    expect(parseSuggestCommand("debug")).toEqual({ type: "debug", value: undefined })
    expect(parseSuggestCommand("debug on")).toEqual({ type: "debug", value: true })
    expect(parseSuggestCommand("debug off")).toEqual({ type: "debug", value: false })
    expect(parseSuggestCommand("log")).toEqual({ type: "log" })
    expect(parseSuggestCommand("doctor")).toEqual({ type: "doctor" })
    expect(parseSuggestCommand("reset")).toEqual({ type: "reset" })
    expect(parseSuggestCommand("model openai/gpt-5")).toEqual({ type: "model", model: "openai/gpt-5" })
    expect(parseSuggestCommand("model clear")).toEqual({ type: "model", model: undefined })
  })

  test("rejects unknown or malformed input", () => {
    for (const input of ["nope", "debug maybe", "debug on extra", "log now", "model", "model a"]) {
      expect(parseSuggestCommand(input)).toEqual({ type: "invalid" })
    }
  })
})

describe("removedOptionKeys", () => {
  test("returns nothing for current options", () => {
    expect(removedOptionKeys(undefined)).toEqual([])
    expect(removedOptionKeys({ model: "x/y", acceptKeys: ["tab"] })).toEqual([])
  })

  test("flags dropped transport and marker options", () => {
    expect(
      removedOptionKeys({
        endpoint: "https://example.com",
        apiKey: "sk-x",
        internalSessionMarkerDir: "/tmp/x",
        argHints: { foo: ["a"] },
      }),
    ).toEqual(["endpoint", "apiKey", "internalSessionMarkerDir", "argHints"])
  })

  test("normalises accept key aliases and drops unknown modifiers", () => {
    expect(resolveOptions({ acceptKeys: ["meta+y", "Cmd+Y", "bogus+z", "esc"] }).acceptKeys).toEqual(["alt+y", "super+y", "escape"])
    expect(resolveOptions({ acceptKeys: ["bogus+z"] }).acceptKeys).toEqual(["tab", "right"])
  })
})

test("fallback models keep distinct variants and dedupe identical specs", () => {
  const { fallbackModels } = resolveOptions({ fallbackModels: ["a/b@low", "a/b@high", "a/b@low", "a/b"] })
  expect(fallbackModels.map((m) => m.variant)).toEqual(["low", "high", undefined])
  expect(invalidFallbackModels({ fallbackModels: ["a/b@", "a/@", "a/@x"] })).toEqual(["a/b@", "a/@"])
})

test("/suggest model accepts a variant", () => {
  expect(parseSuggestCommand("model openai/gpt-6@high")).toEqual({ type: "model", model: "openai/gpt-6@high" })
  expect(parseSuggestCommand("model openai/gpt-6@")).toEqual({ type: "invalid" })
})
