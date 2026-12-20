import { homedir } from "node:os"
import { isAbsolute, relative, resolve, sep } from "node:path"

export function normalizeDisabledPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const paths: string[] = []
  for (const spec of value) {
    if (typeof spec !== "string" || !spec.trim()) continue
    const trimmed = spec.trim()
    const expanded = trimmed === "~" ? homedir()
      : trimmed.startsWith("~/") ? resolve(homedir(), trimmed.slice(2))
        : resolve(trimmed)
    if (!paths.includes(expanded)) paths.push(expanded)
  }
  return paths
}

export function isDisabledDirectory(directory: string | undefined, disabledPaths: readonly string[]): boolean {
  if (!directory || disabledPaths.length === 0) return false
  const target = resolve(directory)
  return disabledPaths.some((disabled) => {
    const rel = relative(disabled, target)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  })
}
