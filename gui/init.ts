import plugin = require("@opencode/plugin")
import { createGuiController } from "../src/gui/controller"
import type { GuiContext } from "../src/gui/types"

export = plugin.defineWindow((ctx) => {
  createGuiController(ctx as unknown as GuiContext)
})
