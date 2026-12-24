import { Plugin } from "@opencode/plugin"
import { removedOptionKeys } from "./options"
import { canonicalPath, isDisabledDirectory, parseDisabledPaths } from "./paths"
import { GhostRpc, isGhostGenerateInput, isGhostResolvePathsInput } from "./rpc"

const MAX_DISABLED_PATHS = 256

export default Plugin.define({
  id: "ghost",
  async setup(ctx) {
    if (!ctx.rpc || typeof ctx.rpc.register !== "function") return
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
        const options = { signal: call.signal }
        const result = ctx.experimental?.generate?.text
          ? await ctx.experimental.generate.text(request, options)
          : await ctx.generate.text(request, options)
        return { text: result.text ?? "" }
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
