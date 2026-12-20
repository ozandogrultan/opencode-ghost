import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { isDisabledDirectory, normalizeDisabledPaths, parseDisabledPaths } from "../src/paths"

test("normalizes disabled paths and expands the home shortcut", () => {
  expect(normalizeDisabledPaths(undefined)).toEqual([])
  expect(normalizeDisabledPaths([" /project ", "", 4, "/project"])).toEqual(["/project"])
  expect(normalizeDisabledPaths(["~"])).toEqual([homedir()])
  expect(normalizeDisabledPaths(["~/work"])).toEqual([`${homedir()}/work`])
  expect(parseDisabledPaths(" /project ")).toEqual({ paths: [], invalid: ["expected an array"] })
  expect(parseDisabledPaths([" ", 4, null]).invalid).toEqual(["disabledPaths[0]", "4", "null"])
})

test("matches the disabled directory and descendants without matching sibling prefixes", () => {
  const disabled = normalizeDisabledPaths(["/project/secret"])
  expect(isDisabledDirectory("/project/secret", disabled)).toBe(true)
  expect(isDisabledDirectory("/project/secret/subdir", disabled)).toBe(true)
  expect(isDisabledDirectory("/project/secret-copy", disabled)).toBe(false)
  expect(isDisabledDirectory("/project", disabled)).toBe(false)
  expect(isDisabledDirectory("/project/secret", [])).toBe(false)
})

test("fails closed when the session directory is unknown", () => {
  expect(isDisabledDirectory(undefined, normalizeDisabledPaths(["/project/secret"]))).toBe(true)
  expect(isDisabledDirectory(undefined, [])).toBe(false)
})

test("resolves symlinked directories and ignores ASCII case on case-insensitive platforms", () => {
  const root = mkdtempSync(join(tmpdir(), "ghost-paths-"))
  try {
    const target = join(root, "real")
    const link = join(root, "link")
    mkdirSync(join(target, "sub"), { recursive: true })
    symlinkSync(target, link, "dir")
    const disabled = normalizeDisabledPaths([link])
    expect(isDisabledDirectory(target, disabled)).toBe(true)
    expect(isDisabledDirectory(join(target, "sub"), disabled)).toBe(true)
    if (process.platform === "darwin" || process.platform === "win32") {
      expect(isDisabledDirectory(join(root, "REAL"), normalizeDisabledPaths([target]))).toBe(true)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
