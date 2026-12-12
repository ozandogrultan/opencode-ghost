import { describe, expect, test } from "bun:test"
import { modelErrorKind, SuggestionModelError } from "../src/errors"

// Shape returned by OpenCode 2.4+ for POST /api/experimental/generate/text with an unknown model.
const notFound = () => Object.assign(new Error("Model not found: openai/nope"), { _tag: "ModelNotFoundError", name: "ModelNotFoundError", providerID: "openai", modelID: "nope" })

describe("modelErrorKind", () => {
  test("recognises current, namespaced and legacy model errors", () => {
    expect(modelErrorKind(notFound())).toBe("not-found")
    expect(modelErrorKind({ _tag: "Generate.ModelNotFoundError", message: "x" })).toBe("not-found")
    expect(modelErrorKind({ _tag: "ProviderModelNotFoundError" })).toBe("not-found")
    expect(modelErrorKind({ _tag: "ProviderNotFoundError", providerID: "opnai", message: "x" })).toBe("not-found")
    expect(modelErrorKind(new Error("Model unavailable: a/b"))).toBe("unavailable")
    expect(modelErrorKind({ _tag: "SessionRunnerModel.ModelUnavailableError" })).toBe("unavailable")
    expect(modelErrorKind({ _tag: "UnsupportedModelError", message: "a/b is a image model, not a text model" })).toBe("unsupported")
    expect(modelErrorKind(new Error("a/b is an embedding model, not a text model"))).toBe("unsupported")
  })

  test("falls back to the message when the tag changes", () => {
    expect(modelErrorKind(Object.assign(new Error("Model not found: a/b"), { _tag: "SomethingNew" }))).toBe("not-found")
    expect(modelErrorKind(new Error("model unavailable"))).toBeUndefined()
  })

  test("finds the model error inside wrappers", () => {
    expect(modelErrorKind(new Error("request failed", { cause: notFound() }))).toBe("not-found")
    expect(modelErrorKind({ message: "HTTP 404", data: { error: { _tag: "ModelNotFoundError" } } })).toBe("not-found")
    expect(modelErrorKind({ body: { message: "Model unavailable: a/b" } })).toBe("unavailable")
  })

  test("ignores unrelated failures, bare 404s and cyclic or deep chains", () => {
    expect(modelErrorKind(new Error("OAuth unsupported"))).toBeUndefined()
    expect(modelErrorKind({ status: 404, message: "Not Found" })).toBeUndefined()
    expect(modelErrorKind({ status: 404, providerID: "a", modelID: "b", message: "Variant not found" })).toBeUndefined()
    expect(modelErrorKind(undefined)).toBeUndefined()
    expect(modelErrorKind("Model not found: a/b")).toBeUndefined()
    const cyclic: Record<string, unknown> = { message: "loop" }
    cyclic.cause = cyclic
    expect(modelErrorKind(cyclic)).toBeUndefined()
    let deep: Record<string, unknown> = { _tag: "ModelNotFoundError" }
    for (let i = 0; i < 20; i++) deep = { cause: deep }
    expect(modelErrorKind(deep)).toBeUndefined()
  })
})

describe("SuggestionModelError", () => {
  test("names the requested model and keeps the server error as the cause", () => {
    const cause = notFound()
    const error = new SuggestionModelError("not-found", { providerID: "openai", modelID: "nope", variant: "low" }, cause)
    expect(error.message).toBe("Suggestion model openai/nope was not found. Use /suggest model provider/model to select an available model.")
    expect(error.cause).toBe(cause)
    expect(new SuggestionModelError("unavailable", { providerID: "a", modelID: "b" }, cause).message).toBe("Suggestions unavailable for a/b: Model not found: openai/nope")
    expect(new SuggestionModelError("unsupported", { providerID: "a", modelID: "b" }, cause).message).toContain("does not support text generation")
  })
})