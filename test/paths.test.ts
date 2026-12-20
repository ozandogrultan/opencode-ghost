import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { isDisabledDirectory, normalizeDisabledPaths } from "../src/paths"

test("normalizes disabled paths and expands the home shortcut", () => {
  expect(normalizeDisabledPaths(undefined)).toEqual([])
  expect(normalizeDisabledPaths([" /project ", "", 4, "/project"])).toEqual(["/project"])
  expect(normalizeDisabledPaths(["~"])).toEqual([homedir()])
  expect(normalizeDisabledPaths(["~/work"])).toEqual([`${homedir()}/work`])
})

test("matches the disabled directory and descendants without matching sibling prefixes", () => {
  const disabled = normalizeDisabledPaths(["/project/secret"])
  expect(isDisabledDirectory("/project/secret", disabled)).toBe(true)
  expect(isDisabledDirectory("/project/secret/subdir", disabled)).toBe(true)
  expect(isDisabledDirectory("/project/secret-copy", disabled)).toBe(false)
  expect(isDisabledDirectory("/project", disabled)).toBe(false)
  expect(isDisabledDirectory(undefined, disabled)).toBe(false)
  expect(isDisabledDirectory("/project/secret", [])).toBe(false)
})
