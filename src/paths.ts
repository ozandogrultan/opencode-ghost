import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, relative, resolve, sep } from "node:path"

const CASE_INSENSITIVE = process.platform === "darwin" || process.platform === "win32"
const CANONICAL_CACHE_LIMIT = 64
const MAX_DISABLED_PATHS = 256
const canonicalCache = new Map<string, string>()

export function canonicalPath(path: string): string {
  const resolved = resolve(path)
  const cached = canonicalCache.get(resolved)
  if (cached !== undefined) return cached
  let canonical = resolved
  try {
    canonical = realpathSync(resolved)
  } catch {
    // Nonexistent paths are still compared by their resolved path.
  }
  canonicalCache.set(resolved, canonical)
  if (canonicalCache.size > CANONICAL_CACHE_LIMIT) canonicalCache.delete(canonicalCache.keys().next().value!)
  return canonical
}

const comparable = (path: string) => CASE_INSENSITIVE ? path.toLowerCase() : path

export function parseDisabledPaths(value: unknown): { paths: string[]; invalid: string[] } {
  if (value === undefined) return { paths: [], invalid: [] }
  if (!Array.isArray(value)) return { paths: [], invalid: ["expected an array"] }
  const paths: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const [index, spec] of value.entries()) {
    if (typeof spec !== "string") {
      invalid.push(String(spec))
      continue
    }
    const trimmed = spec.trim()
    if (!trimmed) {
      invalid.push(`disabledPaths[${index}]`)
      continue
    }
    const expanded = trimmed === "~" ? homedir()
      : trimmed.startsWith("~/") ? resolve(homedir(), trimmed.slice(2))
        : resolve(trimmed)
    const canonical = canonicalPath(expanded)
    const key = comparable(canonical)
    if (seen.has(key)) continue
    seen.add(key)
    if (paths.length >= MAX_DISABLED_PATHS) {
      invalid.push(`disabledPaths[${index}] (limit ${MAX_DISABLED_PATHS})`)
      continue
    }
    paths.push(canonical)
  }
  return { paths, invalid }
}

export function normalizeDisabledPaths(value: unknown): string[] {
  return parseDisabledPaths(value).paths
}

export function isDisabledDirectory(directory: string | undefined, disabledPaths: readonly string[]): boolean {
  if (disabledPaths.length === 0) return false
  if (!directory) return true
  const target = comparable(canonicalPath(directory))
  return disabledPaths.some((disabled) => {
    const rel = relative(comparable(canonicalPath(disabled)), target)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  })
}
