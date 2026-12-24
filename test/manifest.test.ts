import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")

function read(path: string) {
  return JSON.parse(readFileSync(resolve(root, path), "utf8"))
}

test("publishes one package with TUI, server RPC and Desktop GUI exports", () => {
  const pkg = read("package.json")
  expect(pkg.exports["."]).toBe("./src/index.ts")
  expect(pkg.exports["./tui"]).toBe("./src/tui.tsx")
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
  expect(pkg.files).toContain("src")
  expect(pkg.files).toContain("gui")
  expect(pkg.files).toContain("!gui/controller.test.ts")
  for (const path of Object.values(pkg.exports) as string[]) expect(existsSync(resolve(root, path))).toBe(true)
})

test("declares OpenTUI versions the bundled OpenCode plugin accepts", () => {
  const host = read("node_modules/@opencode/plugin/package.json")
  const peers = Object.entries(host.peerDependencies ?? {})
    .filter(([name]) => name.startsWith("@opentui/"))
    .map(([name, range]) => [name, String(range)] as [string, string])
  expect(peers.length).toBeGreaterThan(0)
  for (const [name, range] of peers) {
    expect(read("package.json").dependencies?.[name]).toBeString()
    const installed = read(`node_modules/${name}/package.json`).version
    expect(Bun.semver.satisfies(installed, range)).toBe(true)
  }
})

test("Desktop manifest version and contract match the package", () => {
  const pkg = read("package.json")
  const manifest = readFileSync(resolve(root, "gui/plugin.toml"), "utf8")
  const version = /^version = "(.*)"$/m.exec(manifest)?.[1]
  expect(version).toBe(pkg.version)
  expect(manifest).toContain('contract = "1.22"')
  expect(manifest).toContain('entry = "index.js"')
})
