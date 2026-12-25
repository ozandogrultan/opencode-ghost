// Installs the ghost plugin: node scripts/install.mjs <repo-dir> <config-dir>...
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
const [source, ...targetDirs] = process.argv.slice(2)
const repoRoot = path.resolve(source)
const repoSrc = path.join(repoRoot, "src")
const sourceFiles = fs.readdirSync(repoSrc).filter((name) => /\.tsx?$/.test(name))
const guiFiles = ["plugin.toml", "index.js"]
for (const file of ["package.json", ...guiFiles.map((name) => `gui/${name}`)]) {
  if (!fs.existsSync(path.join(repoRoot, file))) {
    console.error(`error: missing ${file} in ${repoRoot}`)
    process.exit(1)
  }
}
const packageJson = fs.readFileSync(path.join(repoRoot, "package.json"))

const parseConfig = (file, key) => {
  if (!fs.existsSync(file)) return { config: {} }
  let raw
  try {
    raw = fs.readFileSync(file, "utf8")
    const config = JSON.parse(raw)
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error()
    if (key in config && !Array.isArray(config[key])) throw new Error()
    return { config }
  } catch {
    return { error: `Cannot safely parse ${file} as a JSON object`, raw }
  }
}

const readConfig = (file, key, entry, legacy = false) => {
  const parsed = parseConfig(file, key)
  if (!parsed.error) return parsed.config
  if (legacy && parsed.raw !== undefined && !parsed.raw.includes("opencode-ghost")) {
    console.error(`Warning: skipping unrelated legacy config ${file}; cannot parse it as JSON`)
    return {}
  }
  console.error(`${parsed.error}; no files were changed. For JSONC, register manually: "plugins": ["${entry}"]`)
  process.exit(1)
}

const cleanOptions = (options) => {
  if (!options || typeof options !== "object" || Array.isArray(options)) return undefined
  const { apiKey, endpoint, internalSessionMarkerDir, argHints, ...kept } = options
  return Object.keys(kept).length ? kept : undefined
}

const specifier = (item) => (Array.isArray(item) ? item[0] : item && typeof item === "object" ? item.package : item)

const plans = targetDirs.map((configDir) => {
  const destination = path.join(configDir, "plugins", "opencode-ghost")
  const entry = path.resolve(destination)
  const cliFile = path.join(configDir, "cli.json")
  const opencodeFile = path.join(configDir, "opencode.json")
  const opencodeJsoncFile = path.join(configDir, "opencode.jsonc")
  const tuiFile = path.join(configDir, "tui.json")
  const resolvesTo = (spec) => {
    if (typeof spec !== "string") return false
    if (/^opencode-ghost(?:@[^/]+)?$/.test(spec)) return true
    const expanded = spec.startsWith("~/") ? path.join(process.env.HOME, spec.slice(2)) : spec
    let resolved
    try {
      resolved = expanded.startsWith("file://") ? fileURLToPath(expanded) : path.resolve(configDir, expanded)
    } catch {
      return false
    }
    return [
      entry,
      path.join(entry, "src"),
      path.join(entry, "src", "tui.tsx"),
      path.join(entry, "tui.tsx"),
      repoSrc,
      path.join(repoSrc, "tui.tsx"),
      repoRoot,
      path.join(repoRoot, "src"),
    ].includes(resolved)
  }

  const cli = readConfig(cliFile, "plugins", entry)
  let opencode = {}
  let desktopSkip
  if (!fs.existsSync(opencodeFile) && fs.existsSync(opencodeJsoncFile)) {
    desktopSkip = `found ${opencodeJsoncFile} without opencode.json; register manually in opencode.jsonc`
  } else {
    const parsedOpencode = parseConfig(opencodeFile, "plugins")
    if (parsedOpencode.error) desktopSkip = `${parsedOpencode.error}; Desktop registration skipped`
    else opencode = parsedOpencode.config
  }
  const legacyConfigs = [tuiFile, `${tuiFile}c`].map((file) => ({ file, config: readConfig(file, "plugin", entry, true) }))

  let carriedOptions
  const migrated = []
  for (const { file, config: tui } of legacyConfigs) {
    const list = Array.isArray(tui.plugin) ? tui.plugin : []
    const remaining = list.filter((item) => {
      if (!resolvesTo(specifier(item))) return true
      const options = cleanOptions(Array.isArray(item) ? item[1] : item.options)
      if (options) carriedOptions = { ...carriedOptions, ...options }
      return false
    })
    if (remaining.length !== list.length) {
      tui.plugin = remaining
      migrated.push({ file, config: tui })
    }
  }

  const existingOptions = { ...carriedOptions }
  for (const item of [...(cli.plugins ?? []), ...(opencode.plugins ?? [])]) {
    if (!resolvesTo(specifier(item))) continue
    const options = cleanOptions(Array.isArray(item) ? item[1] : item.options)
    if (options) Object.assign(existingOptions, options)
  }

  const normalize = (config) => {
    const plugins = []
    let position
    let registration = {}
    let options = Object.keys(existingOptions).length ? { ...existingOptions } : undefined
    for (const item of config.plugins ?? []) {
      if (!resolvesTo(specifier(item))) {
        plugins.push(item)
        continue
      }
      if (position === undefined) {
        position = plugins.length
        plugins.push(entry)
      }
      if (item && typeof item === "object") {
        if (!Array.isArray(item)) {
          const { package: ignoredPackage, options: ignoredOptions, ...fields } = item
          registration = { ...registration, ...fields }
        }
        const cleaned = cleanOptions(Array.isArray(item) ? item[1] : item.options)
        if (cleaned) options = { ...options, ...cleaned }
      }
    }
    const normalized = (options && Object.keys(options).length) || Object.keys(registration).length ? { ...registration, package: entry, ...(options ? { options } : {}) } : entry
    if (position === undefined) plugins.push(normalized)
    else plugins[position] = normalized
    return { ...config, plugins }
  }

  return {
    destination,
    entry,
    cliFile,
    cli: normalize(cli),
    desktop: desktopSkip ? undefined : { file: opencodeFile, config: normalize(opencode) },
    desktopSkip,
    migrated,
  }
})

// Writes through symlinks (including dangling chains) so a linked config keeps its link.
const resolveLink = (file) => {
  let current = file
  for (let hops = 0; hops < 40; hops++) {
    let target
    try {
      target = fs.readlinkSync(current)
    } catch {
      return current
    }
    current = path.resolve(path.dirname(current), target)
  }
  return current
}

let tempCounter = 0
const prepareWrite = (requested, data) => {
  const file = resolveLink(requested)
  const temp = `${file}.${process.pid}.${tempCounter++}.tmp`
  let mode
  try {
    const stat = fs.statSync(file)
    if (stat.isDirectory()) throw new Error(`${requested} is a directory`)
    mode = stat.mode & 0o7777
  } catch (error) {
    if (error instanceof Error && error.message.endsWith(" is a directory")) throw error
  }
  try {
    fs.writeFileSync(temp, data, { flag: "wx", ...(mode === undefined ? {} : { mode }) })
    if (mode !== undefined) fs.chmodSync(temp, mode)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
  return { temp, file }
}

const json = (config) => JSON.stringify(config, null, 2) + "\n"
const preparedWrites = []
const preparedDesktopWrites = []
const createdDirs = []
const ensureDir = (dir) => {
  const missing = []
  let current = dir
  while (!fs.existsSync(current)) {
    missing.push(current)
    current = path.dirname(current)
  }
  for (const item of missing.reverse()) {
    fs.mkdirSync(item)
    createdDirs.push(item)
  }
}
const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

try {
  for (const { entry } of plans) {
    ensureDir(path.join(entry, "src"))
    ensureDir(path.join(entry, "gui"))
  }
  for (const plan of plans) {
    for (const name of sourceFiles) preparedWrites.push(prepareWrite(path.join(plan.entry, "src", name), fs.readFileSync(path.join(repoSrc, name))))
    for (const name of guiFiles) preparedWrites.push(prepareWrite(path.join(plan.entry, "gui", name), fs.readFileSync(path.join(repoRoot, "gui", name))))
    preparedWrites.push(prepareWrite(path.join(plan.entry, "package.json"), packageJson))
    preparedWrites.push(prepareWrite(plan.cliFile, json(plan.cli)))
    for (const { file, config } of plan.migrated) preparedWrites.push(prepareWrite(file, json(config)))
    if (!plan.desktop) continue
    try {
      const write = prepareWrite(plan.desktop.file, json(plan.desktop.config))
      preparedDesktopWrites.push({ plan, ...write })
    } catch (error) {
      plan.desktopSkip = `could not prepare ${plan.desktop.file} (${errorMessage(error)}); Desktop registration skipped`
      plan.desktop = undefined
    }
  }
} catch (error) {
  for (const { temp } of [...preparedWrites, ...preparedDesktopWrites]) fs.rmSync(temp, { force: true })
  for (const dir of createdDirs.reverse()) {
    try {
      fs.rmdirSync(dir)
    } catch {}
  }
  console.error(`error: ${errorMessage(error)}; no files were changed`)
  process.exit(1)
}

try {
  for (const { temp, file } of preparedWrites) fs.renameSync(temp, file)
} catch (error) {
  for (const { temp } of [...preparedWrites, ...preparedDesktopWrites]) fs.rmSync(temp, { force: true })
  console.error(`error: ${errorMessage(error)}`)
  process.exit(1)
}

for (const prepared of preparedDesktopWrites) {
  try {
    fs.renameSync(prepared.temp, prepared.file)
    prepared.plan.desktopWritten = true
  } catch (error) {
    fs.rmSync(prepared.temp, { force: true })
    prepared.plan.desktopSkip = `could not write ${prepared.file} (${errorMessage(error)}); Desktop registration skipped`
  }
}

for (const { destination, entry, cliFile, desktop, desktopSkip, desktopWritten } of plans) {
  for (const name of fs.readdirSync(entry)) {
    const full = path.join(entry, name)
    if (/\.tsx?$/.test(name) && fs.lstatSync(full).isFile()) fs.rmSync(full, { force: true })
  }
  for (const dir of ["src", "gui"]) {
    const allowed = new Set(dir === "src" ? sourceFiles : guiFiles)
    for (const name of fs.readdirSync(path.join(entry, dir))) {
      if (!allowed.has(name) && /\.(tsx?|js|toml)$/.test(name)) fs.rmSync(path.join(entry, dir, name), { force: true })
    }
  }
  console.log(`installed -> ${destination}`)
  console.log(`registered in ${cliFile}${desktopWritten ? ` and ${desktop.file}` : ""}`)
  if (desktopSkip) console.error(`Warning: ${desktopSkip}`)
}
