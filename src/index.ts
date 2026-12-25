import { Plugin } from "@opencode/plugin"
import { snapshotModelFailure } from "./errors"
import { removedOptionKeys } from "./options"
import { canonicalPath, isDisabledDirectory, parseDisabledPaths } from "./paths"
import { GhostRpc, isGhostCancelInput, isGhostGenerateInput, isGhostResolvePathsInput } from "./rpc"

const MAX_DISABLED_PATHS = 256

export default Plugin.define({
  id: "ghost",
  async setup(ctx) {
    if (!ctx.rpc || typeof ctx.rpc.register !== "function") return
    const active = new Map<string, AbortController>()
    const activeKey = (directory: string, requestID: string) => `${directory}\n${requestID}`
    await ctx.rpc.register(GhostRpc, {
      generate: async (input, call) => {
        if (!isGhostGenerateInput(input)) throw new Error("Invalid Ghost generate input")
        const disabled = parseDisabledPaths(ctx.options?.disabledPaths).paths
        if (disabled.length > 0 && isDisabledDirectory(input.directory, disabled)) {
          throw new Error("Suggestions are disabled for this directory.")
        }
        const request = {
          prompt: input.prompt,
          model: {
            providerID: input.model.providerID,
            id: input.model.id,
            ...(input.model.variant ? { variant: input.model.variant } : {}),
          },
        }
        const local = input.requestID ? new AbortController() : undefined
        const key = input.requestID ? activeKey(input.directory, input.requestID) : undefined
        if (local && key) active.set(key, local)
        const options = { signal: local ? AbortSignal.any([call.signal, local.signal]) : call.signal }
        try {
          const result = ctx.experimental?.generate?.text
            ? await ctx.experimental.generate.text(request, options)
            : await ctx.generate.text(request, options)
          return { text: result.text ?? "" }
        } catch (error) {
          const failure = snapshotModelFailure(error)
          return call.error("generation_failed", failure.message, failure)
        } finally {
          if (key && active.get(key) === local) active.delete(key)
        }
      },
      cancel: async (input) => {
        if (!isGhostCancelInput(input)) throw new Error("Invalid Ghost cancel input")
        const controller = active.get(activeKey(input.directory, input.requestID))
        if (!controller) return { cancelled: false }
        controller.abort(new Error("Generation cancelled"))
        return { cancelled: true }
      },
      resolvePaths: async (input) => {
        if (!isGhostResolvePathsInput(input)) throw new Error("Invalid Ghost resolvePaths input")
        if (input.paths.length > MAX_DISABLED_PATHS) throw new Error("Too many Ghost disabledPaths")
        const parsed = parseDisabledPaths(input.paths)
        if (input.directory === undefined) return parsed
        const directory = input.directory.trim()
        if (!directory) return { ...parsed, disabled: parsed.paths.length > 0 }
        const canonical = canonicalPath(directory)
        return {
          ...parsed,
          directory: canonical,
          disabled: parsed.paths.length > 0 && isDisabledDirectory(canonical, parsed.paths),
        }
      },
      options: async () => {
        const removed = new Set(removedOptionKeys(ctx.options))
        return {
          options: Object.fromEntries(Object.entries(ctx.options ?? {}).filter(([key]) => !removed.has(key))),
        }
      },
    })
  },
})
