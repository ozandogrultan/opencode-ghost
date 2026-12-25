import plugin = require("@opencode/plugin")
import { createGuiController } from "./controller"

export = plugin.defineWindow((ctx) => {
  createGuiController(ctx)
})
