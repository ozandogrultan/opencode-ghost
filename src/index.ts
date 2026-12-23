import { Plugin } from "@opencode/plugin"
import { parseDisabledPaths } from "./paths"
import { GhostRpc, isGhostGenerateInput, isGhostResolvePathsInput } from "./rpc"

export default Plugin.define({
  id: "ghost",
  async setup(ctx) {
    if (!ctx.rpc || typeof ctx.rpc.register !== "function") return
    await ctx.rpc.register(GhostRpc, {
      generate: async (input, call) => {
        if (!isGhostGenerateInput(input)) throw new Error("Invalid Ghost generate input")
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
        return parseDisabledPaths(input.paths)
      },
      options: async () => ({ options: { ...ctx.options } }),
    })
  },
})
