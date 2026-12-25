export function keyName(event: { name: string; ctrl: boolean; meta: boolean; shift: boolean; option?: boolean; super?: boolean; hyper?: boolean }): string {
  return [event.ctrl && "ctrl", (event.meta || event.option) && "alt", event.shift && "shift", event.super && "super", event.hyper && "hyper", event.name].filter(Boolean).join("+")
}

const MODIFIERS = ["ctrl", "alt", "shift", "super", "hyper"]

const KEY_ALIASES: Record<string, string> = {
  control: "ctrl",
  meta: "alt",
  option: "alt",
  opt: "alt",
  cmd: "super",
  command: "super",
  win: "super",
  esc: "escape",
}

export function canonicalKey(key: string): string {
  const parts = key.trim().toLowerCase().split("+").map((part) => KEY_ALIASES[part] ?? part)
  const name = parts.pop() ?? ""
  return [...MODIFIERS.filter((modifier) => parts.includes(modifier)), name].join("+")
}

export function isValidKey(key: string): boolean {
  const parts = key.trim().toLowerCase().split("+").map((part) => part.trim())
  const name = parts.pop()
  return !!name && parts.every((part) => MODIFIERS.includes(KEY_ALIASES[part] ?? part))
}
