// Browser-safe path matching for the Desktop GUI bundle. TUI keeps Node's
// realpath-based canonicalization in paths.ts.

function normalizePath(path: string): string {
  const withSlashes = path.trim().replaceAll("\\", "/")
  const drive = /^[a-zA-Z]:\//.exec(withSlashes)?.[0] ?? ""
  const absolute = drive !== "" || withSlashes.startsWith("/")
  const rest = drive ? withSlashes.slice(drive.length) : withSlashes
  const segments: string[] = []
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") segments.pop()
      else if (!absolute) segments.push(segment)
      continue
    }
    segments.push(segment)
  }
  const body = segments.join("/")
  if (drive) return `${drive}${body}`
  if (absolute) return `/${body}`
  return body || "."
}

const comparable = (path: string) => normalizePath(path).toLowerCase()

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path)
}

function relativePath(from: string, to: string): string | undefined {
  const a = comparable(from)
  const b = comparable(to)
  if (a === b) return ""
  const prefix = a.endsWith("/") ? a : `${a}/`
  return b.startsWith(prefix) ? b.slice(prefix.length) : undefined
}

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
    const normalized = normalizePath(trimmed)
    const key = comparable(normalized)
    if (seen.has(key)) continue
    seen.add(key)
    paths.push(normalized)
  }
  return { paths, invalid }
}

export function normalizeDisabledPaths(value: unknown): string[] {
  return parseDisabledPaths(value).paths
}

export function isDisabledDirectory(directory: string | undefined, disabledPaths: readonly string[]): boolean {
  if (disabledPaths.length === 0) return false
  if (!directory) return true
  return disabledPaths.some((disabled) => {
    if (!isAbsolutePath(disabled)) return relativePath(disabled, directory) !== undefined
    return relativePath(disabled, directory) !== undefined
  })
}
