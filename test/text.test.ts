import { describe, expect, test } from "bun:test"
import { clip, clipTail, isEcho, isNone, modelKey, normalize, parseModel, resolveExplicitModel } from "../src/text"

describe("parseModel", () => {
  test("parses provider/model", () => {
    expect(parseModel("anthropic/claude-haiku-4-5")).toEqual({
      providerID: "anthropic",
      modelID: "claude-haiku-4-5",
    })
  })

  test("keeps slashes inside the model id", () => {
    expect(parseModel("a/b/c")).toEqual({ providerID: "a", modelID: "b/c" })
  })

  test("rejects malformed specs", () => {
    expect(parseModel(undefined)).toBeUndefined()
    expect(parseModel("")).toBeUndefined()
    expect(parseModel("x")).toBeUndefined()
    expect(parseModel("/x")).toBeUndefined()
    expect(parseModel("x/")).toBeUndefined()
  })
})

describe("clip", () => {
  test("collapses whitespace", () => {
    expect(clip("a\n  b\tc", 100)).toBe("a b c")
  })

  test("adds an ellipsis when over budget", () => {
    const out = clip("a".repeat(50), 10)
    expect(out.length).toBe(10)
    expect(out.endsWith("…")).toBe(true)
  })

  test("slices by code points in clip and clipTail without splitting surrogate pairs", () => {
    expect([...clip("😀".repeat(10), 5)]).toEqual([..."😀😀😀😀", "…"])
    expect([...clipTail("😀".repeat(10), 5)]).toEqual(["…", ..."😀😀😀😀"])
  })
})

describe("normalize", () => {
  test("takes the first non-empty line", () => {
    expect(normalize("\n  Yes, go ahead.\nmore", 100)).toBe("Yes, go ahead.")
  })

  test("strips wrapping quotes and backticks", () => {
    expect(normalize('"Run the tests"', 100)).toBe("Run the tests")
    expect(normalize("`go on`", 100)).toBe("go on")
  })

  test("rejects the no-suggestion token", () => {
    expect(normalize("NONE", 100)).toBeUndefined()
    expect(normalize("none.", 100)).toBeUndefined()
  })

  test("rejects empty output", () => {
    expect(normalize("   \n  ", 100)).toBeUndefined()
  })

  test("truncates to maxChars", () => {
    const out = normalize("a".repeat(200), 10)
    expect(out?.length).toBe(10)
    expect(out?.endsWith("…")).toBe(true)
  })
})

describe("isEcho", () => {
  test("flags an exact repeat of the last message", () => {
    expect(isEcho("done", "done")).toBe(true)
    expect(isEcho("Done.", "done")).toBe(true)
    expect(isEcho("  go ahead  ", "Go ahead")).toBe(true)
  })

  test("flags a repeat wrapped in a longer message", () => {
    expect(isEcho("ok, run the full test suite again", "run the full test suite again")).toBe(true)
  })

  test("allows a genuinely new reply", () => {
    expect(isEcho("yes, go ahead", "done")).toBe(false)
    expect(isEcho("thanks", "why is the pane flashing")).toBe(false)
    expect(isEcho("", "done")).toBe(false)
  })
})

describe("normalize identifiers", () => {
  test("keeps underscores and asterisks inside words and globs", () => {
    expect(normalize("rename user_id to userId in *.ts files", 100)).toBe("rename user_id to userId in *.ts files")
    expect(normalize("fix __init__.py", 100)).toBe("fix __init__.py")
    expect(normalize("`snake_case`", 100)).toBe("snake_case")
  })

  test("unwraps bold and the role prefix", () => {
    expect(normalize("**Run the tests** now", 100)).toBe("Run the tests now")
    expect(normalize("Next user message: go ahead", 100)).toBe("go ahead")
    expect(normalize('Next user message: "yes, go ahead"', 100)).toBe("yes, go ahead")
    expect(normalize('"Next user message: yes, go ahead"', 100)).toBe("yes, go ahead")
  })

  test("truncates on code points", () => {
    const out = normalize("😀".repeat(20), 5)
    expect([...out!]).toEqual([..."😀😀😀😀", "…"])
  })
})

describe("normalize", () => {
  test("never splits a ZWJ emoji sequence when truncating", () => {
    const family = "👨‍👩‍👧‍👦"
    expect(normalize(`ab${family}${family}`, 4)).toBe(`ab${family}${family}`)
    expect(normalize(`a${family}${family}${family}`, 3)).toBe(`a${family}…`)
    expect(normalize(`${family}${family}${family}`, 2)).toBe(`${family}…`)
  })

  test("treats NONE followed by punctuation or more text as no suggestion", () => {
    for (const raw of ["NONE", "NONE.", "none", "NONE - done", "NONE: nothing fits", "NONE, thanks", "**NONE**"]) {
      expect(normalize(raw, 100)).toBeUndefined()
    }
    expect(normalize("NONE\nrun the tests", 100)).toBeUndefined()
  })

  test("keeps real prompts that merely start with none-like words", () => {
    expect(normalize("NONEXISTENT file handling", 100)).toBe("NONEXISTENT file handling")
    expect(normalize("None of the tests pass, fix them", 100)).toBe("None of the tests pass, fix them")
    expect(isNone("NONE_ENTITY")).toBe(false)
  })
})

describe("parseModel variants", () => {
  test("splits a trailing @variant and keeps the literal ID for resolution", () => {
    expect(parseModel("openai/gpt-6@high")).toEqual({ providerID: "openai", modelID: "gpt-6", variant: "high", literalID: "gpt-6@high" })
    expect(parseModel("v/claude@2025@low")).toEqual({ providerID: "v", modelID: "claude@2025", variant: "low", literalID: "claude@2025@low" })
  })
  test("rejects empty parts and ignores suffixes containing a slash", () => {
    expect(parseModel("a/b@")).toBeUndefined()
    expect(parseModel("a/@")).toBeUndefined()
    expect(parseModel("a/@x")).toEqual({ providerID: "a", modelID: "@x" })
    expect(parseModel("a/@x@low")).toEqual({ providerID: "a", modelID: "@x", variant: "low", literalID: "@x@low" })
    expect(parseModel("a/b@c/d")).toEqual({ providerID: "a", modelID: "b@c/d" })
  })
  test("keys distinguish variants", () => {
    expect(modelKey({ providerID: "a", modelID: "b" })).not.toBe(modelKey({ providerID: "a", modelID: "b", variant: "x" }))
    expect(modelKey(parseModel("a/b@x")!)).toBe(modelKey({ providerID: "a", modelID: "b", variant: "x" }))
  })
})

describe("resolveExplicitModel with @", () => {
  const info = (id: string, variants: string[] = []) => ({ providerID: "v", id, enabled: true, variants: variants.map((id) => ({ id })) })
  const api = (...models: unknown[]) => ({ model: { list: async () => ({ data: models }), default: async () => ({ data: undefined }) } }) as never
  const run = (models: unknown[], spec: string) =>
    resolveExplicitModel(api(...models), {} as never, new AbortController().signal, parseModel(spec)!)
  test("prefers a real catalog ID containing @", async () => {
    expect(await run([info("claude@2025"), info("claude")], "v/claude@2025")).toEqual({ providerID: "v", modelID: "claude@2025" })
  })
  test("uses the variant when only the base model exists", async () => {
    expect(await run([info("claude", ["low", "high"])], "v/claude@high")).toEqual({ providerID: "v", modelID: "claude", variant: "high" })
  })
  test("rereads a cached catalog before treating an unlisted literal ID as a variant", async () => {
    const resolve = async (cachedModels: unknown[], freshModels: unknown[], spec: string) => {
      const reads: boolean[] = []
      const catalog = {
        async list(_location: unknown, _signal: AbortSignal, fresh = false) {
          reads.push(fresh)
          return { models: fresh ? freshModels : cachedModels, cached: !fresh }
        },
        clear() {},
      } as never
      const model = await resolveExplicitModel(api(), {} as never, new AbortController().signal, parseModel(spec)!, catalog)
      return { model, reads }
    }
    const literal = info("claude@2025")
    expect(await resolve([info("claude")], [info("claude"), literal], "v/claude@2025"))
      .toEqual({ model: { providerID: "v", modelID: "claude@2025" }, reads: [false, true] })
    expect(await resolve([literal], [], "v/claude@2025"))
      .toEqual({ model: { providerID: "v", modelID: "claude@2025" }, reads: [false] })
    expect(await resolve([info("claude", ["high"])], [], "v/claude@high"))
      .toEqual({ model: { providerID: "v", modelID: "claude", variant: "high" }, reads: [false] })
  })
  test("a failed or empty reread uses the variant reading and a cancelled one returns nothing", async () => {
    for (const outcome of ["failed", "empty", "cancelled"] as const) {
      const controller = new AbortController()
      const catalog = {
        async list(_location: unknown, _signal: AbortSignal, fresh = false) {
          if (!fresh) return { models: [info("claude")], cached: true }
          if (outcome === "failed") throw new Error("offline")
          if (outcome === "cancelled") controller.abort()
          return { models: [], cached: false }
        },
        clear() {},
      } as never
      const model = await resolveExplicitModel(api(), {} as never, controller.signal, parseModel("v/claude@2025")!, catalog)
      expect(model).toEqual(outcome === "cancelled" ? undefined : { providerID: "v", modelID: "claude", variant: "2025" })
    }
  })
  test("falls back to the variant reading when the catalog is unavailable", async () => {
    expect(await run([], "v/claude@high")).toEqual({ providerID: "v", modelID: "claude", variant: "high" })
  })
})
