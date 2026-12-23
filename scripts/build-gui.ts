import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = process.cwd()
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
const manifestPath = join(root, "gui", "plugin.toml")
const manifest = readFileSync(manifestPath, "utf8").replace(/^version = ".*"$/m, `version = "${pkg.version}"`)
writeFileSync(manifestPath, manifest)

const result = await Bun.build({
  entrypoints: [join(root, "gui", "init.ts")],
  outdir: join(root, "gui"),
  naming: "index.js",
  target: "node",
  format: "cjs",
  external: ["@opencode/plugin", "@opencode/client"],
  sourcemap: "none",
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

console.log("built gui/plugin.toml and gui/index.js")
