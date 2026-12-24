// Browser-safe path syntax validation for Desktop option warnings. Actual
// disabled-path matching is canonicalized and enforced by the server.

const MAX_DISABLED_PATHS = 256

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
    if (seen.has(normalized)) continue
    seen.add(normalized)
    if (paths.length >= MAX_DISABLED_PATHS) {
      invalid.push(`disabledPaths[${index}] (limit ${MAX_DISABLED_PATHS})`)
      continue
    }
    paths.push(normalized)
  }
  return { paths, invalid }
}
