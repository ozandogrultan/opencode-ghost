import { expect, test } from "bun:test"
import { InternalKeyHandler, KeyEvent, type KeyHandler } from "@opentui/core"
import { BoxRenderable, InputRenderable, TextareaRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { canonicalKey, isValidKey, removesOnly, composerAction, composerBlocker, editsComposer, keyName, locateComposerEditor, observeComposerInput, isComposerTextarea, type Editor, type EditorNode } from "../src/composer"
import { createSessionLifecycle } from "../src/lifecycle"

test("input cancellation runs before consuming keymap listeners, aborts active generation and cleans up", async () => {
  for (const name of ["backspace", "return", "x", "v"]) {
    const input = new InternalKeyHandler()
    const order: string[] = []
    let visible = true
    let signal: AbortSignal | undefined
    let finish!: () => void
    const lifecycle = createSessionLifecycle(0, () => true, async (_id, current) => {
      signal = current
      await new Promise<void>((resolve) => { finish = resolve })
      if (!current.aborted) visible = true
    }, () => { visible = false })
    const active = lifecycle.run("session")
    visible = true
    input.prependListener("keypress", (event) => { order.push("keymap"); event.preventDefault(); event.stopPropagation() })
    const off = observeComposerInput(input as unknown as KeyHandler, () => false, () => { order.push("cancel"); lifecycle.cancel() })
    input.emit("keypress", new KeyEvent({ name, ctrl: name === "v", meta: false, shift: false, option: false, sequence: name, raw: name, number: false, eventType: "press", source: "raw" }))
    expect(order).toEqual(["cancel", "keymap"])
    expect(signal?.aborted).toBe(true)
    expect(visible).toBe(false)
    finish()
    await active
    expect(visible).toBe(false)
    off()
    expect(input.listenerCount("keypress")).toBe(1)
    expect(input.listenerCount("paste")).toBe(0)
    lifecycle.dispose()
  }
})

test("eligible configured accept keys survive pre-dispatch observation; editing keys and paste cancel", () => {
  const input = new InternalKeyHandler()
  const order: string[] = []
  let eligible = true
  input.prependListener("keypress", (event) => { order.push(keyName(event)); event.stopPropagation() })
  input.prependListener("paste", (event) => { order.push("paste"); event.stopPropagation() })
  const off = observeComposerInput(input as unknown as KeyHandler, (event) => eligible && ["tab", "shift+tab", "right", "y"].includes(keyName(event)), () => { order.push("cancel") })
  const press = (name: string, shift = false, sequence = name) => input.emit("keypress", new KeyEvent({ name, shift, ctrl: false, meta: false, option: false, sequence, raw: sequence, number: false, eventType: "press", source: "raw" }))
  press("tab")
  press("tab", true)
  press("right")
  press("y")
  expect(order).toEqual(["tab", "shift+tab", "right", "y"])
  eligible = false
  press("y")
  press("a")
  input.processPaste(new TextEncoder().encode("draft"))
  expect(order.slice(4)).toEqual(["cancel", "y", "cancel", "a", "cancel", "paste"])
  off()
})

test("undo and redo cancel pending generation before the host handles them", () => {
  const input = new InternalKeyHandler()
  let cancelled = 0
  const off = observeComposerInput(input as unknown as KeyHandler, () => false, () => { cancelled++ })
  for (const [name, ctrl, superKey, shift] of [["-", true, false, false], [".", true, false, false], ["z", false, true, false], ["z", false, true, true]] as const) {
    input.emit("keypress", new KeyEvent({ name, ctrl, super: superKey, shift, meta: false, option: false, sequence: name, raw: name, number: false, eventType: "press", source: "raw" }))
    expect(removesOnly({ name, ctrl, super: superKey, meta: false })).toBe(false)
  }
  expect(cancelled).toBe(4)
  off()
})

test("navigation and non-text keys leave the suggestion and generation untouched", () => {
  const input = new InternalKeyHandler()
  let cancelled = 0
  const off = observeComposerInput(input as unknown as KeyHandler, () => false, () => { cancelled++ })
  const press = (name: string, sequence: string, mods: { ctrl?: boolean; meta?: boolean } = {}) =>
    input.emit("keypress", new KeyEvent({ name, ctrl: !!mods.ctrl, meta: !!mods.meta, shift: false, option: false, sequence, raw: sequence, number: false, eventType: "press", source: "raw" }))
  for (const [name, sequence] of [["pageup", "\u001b[5~"], ["pagedown", "\u001b[6~"], ["left", "\u001b[D"], ["up", "\u001b[A"], ["home", "\u001b[H"], ["escape", "\u001b"], ["tab", "\t"], ["f1", "\u001bOP"], ["pageup", ""]] as const) press(name, sequence)
  press("c", "\u0003", { ctrl: true })
  press("p", "p", { ctrl: true })
  press("x", "x", { meta: true })
  expect(cancelled).toBe(0)
  for (const [name, sequence, mods] of [["a", "a", {}], ["A", "A", {}], ["é", "é", {}], ["space", " ", {}], ["return", "\r", {}], ["backspace", "\u007f", {}], ["delete", "\u001b[3~", {}], ["v", "\u0016", { ctrl: true }]] as const) press(name, sequence, mods)
  expect(cancelled).toBe(8)
  off()
})

function editor(): Editor {
  return { plainText: "", focused: true, isDestroyed: false, insertText(text) { this.plainText += text } }
}

test("accept inserts directly only into the focused empty composer", () => {
  const target = editor()
  expect(composerAction(target, () => target, "base", true, true, "next")).toBe(true)
  expect(target.plainText).toBe("next")
  expect(composerAction(target, () => target, "base", true, true, "next")).toBe(false)
  expect(target.plainText).toBe("next")
})

test("accept falls through for wrong focus, modes, session, missing suggestion and destroyed editors", () => {
  const target = editor()
  for (const [focus, mode, normal, allowed, text] of [
    [editor(), "base", true, true, "next"],
    [target, "dialog", true, true, "next"],
    [target, "base", false, true, "next"],
    [target, "base", true, false, "next"],
    [target, "base", true, true, undefined],
  ] as const) expect(composerAction(target, () => focus, mode, normal, allowed, text)).toBe(false)
  target.isDestroyed = true
  expect(composerAction(target, () => target, "base", true, true, "next")).toBe(false)
  expect(target.plainText).toBe("")
})

test("accept refuses drafts before mutating and returns false when insertText throws", () => {
  const target = editor()
  target.plainText = "user draft"
  expect(composerAction(target, () => target, "base", true, true, "next")).toBe(false)
  expect(target.plainText).toBe("user draft")
  target.plainText = ""
  target.insertText = () => {}
  expect(composerAction(target, () => target, "base", true, true, "next")).toBe(true)
  target.plainText = ""
  target.insertText = () => { throw new Error() }
  expect(composerAction(target, () => target, "base", true, true, "next")).toBe(false)
})

test("modifier matching does not confuse Shift+Tab, Alt or Super with plain acceptance", () => {
  const key = { name: "tab", ctrl: false, meta: false, shift: false }
  expect(keyName(key)).toBe("tab")
  expect(keyName({ ...key, shift: true })).toBe("shift+tab")
  expect(keyName({ ...key, option: true })).toBe("alt+tab")
  expect(keyName({ ...key, super: true })).toBe("super+tab")
  expect(canonicalKey(" Shift+CTRL+Right ")).toBe("ctrl+shift+right")
})

test("footer ancestry identifies only its own composer and refuses missing or ambiguous identity", () => {
  type Node = EditorNode & { editor?: boolean; composer?: boolean; children: Node[] }
  const node = (editor = false, composer = false): Node => ({ parent: null, isDestroyed: false, editor, composer, children: [], getChildren() { return this.children } })
  const attach = (parent: Node, ...children: Node[]) => { parent.children.push(...children); children.forEach((child) => { child.parent = parent }) }
  const root = node()
  const prompt = node()
  const footer = node()
  const marker = node()
  const target = node(true, true)
  const modal = node(true)
  attach(root, prompt, modal)
  attach(prompt, footer, target)
  attach(footer, marker)
  const find = () => locateComposerEditor(marker, (item): item is Node => (item as Node).editor === true, (item) => item.composer === true).editor
  expect(find()).toBe(target)
  target.composer = false
  expect(find()).toBeUndefined()
  target.composer = true
  attach(prompt, node(true, true))
  expect(find()).toBeUndefined()
  marker.isDestroyed = true
  expect(find()).toBeUndefined()
  expect(locateComposerEditor(undefined, (item): item is Node => false, () => true).editor).toBeUndefined()
})

test("locateComposerEditor and composerBlocker name the reason a composer is refused", () => {
  type Node = EditorNode & { editor?: boolean; composer?: boolean; children: Node[] }
  const node = (editor = false, composer = false): Node => ({ parent: null, isDestroyed: false, editor, composer, children: [], getChildren() { return this.children } })
  const attach = (parent: Node, ...children: Node[]) => { parent.children.push(...children); children.forEach((child) => { child.parent = parent }) }
  const root = node()
  const prompt = node()
  const marker = node()
  const target = node(true, true)
  attach(root, prompt)
  attach(prompt, marker, target)
  const locate = (...args: [] | [Node | undefined]) => locateComposerEditor(args.length ? args[0] : marker, (item): item is Node => (item as Node).editor === true, (item) => item.composer === true)
  expect(locate().editor).toBe(target)
  expect(locate(undefined).reason).toContain("no prompt.footer marker")
  target.composer = false
  expect(locate().reason).toContain("getClipboardText")
  target.composer = true
  attach(prompt, node(true, true))
  expect(locate().reason).toContain("2 editors")
  marker.isDestroyed = true
  expect(locate().reason).toContain("destroyed")

  const parent = { id: "prompt", isDestroyed: false, children: [] as unknown[], getChildren() { return this.children } }
  const editor = (over: Record<string, unknown> = {}) => {
    const value = { id: "editor", parent, isDestroyed: false, plainText: "", hasSelection: () => false, traits: {}, extmarks: { getAll: () => [] as unknown[] }, ...over }
    parent.children = [value]
    return value as never
  }
  expect(composerBlocker(undefined, "base", true, false)).toBe("no composer editor")
  expect(composerBlocker(editor(), "base", true, false)).toBeUndefined()
  expect(composerBlocker(editor(), "base", false, false)).toBe("prompt not in normal mode")
  expect(composerBlocker(editor(), "shell", true, false)).toBe("keymap mode is shell")
  expect(composerBlocker(editor({ plainText: "x" }), "base", true, false)).toBe("composer not empty")
  expect(composerBlocker(editor({ extmarks: { getAll: () => [1] } }), "base", true, false)).toBe("editor has 1 extmark(s)")
})

test("key aliases map to canonical modifiers and unknown modifiers are invalid", () => {
  expect(canonicalKey("meta+y")).toBe("alt+y")
  expect(canonicalKey("Option+Y")).toBe("alt+y")
  expect(canonicalKey("cmd+y")).toBe("super+y")
  expect(canonicalKey("control+esc")).toBe("ctrl+escape")
  expect(isValidKey("meta+y")).toBe(true)
  expect(isValidKey("hyperdrive+y")).toBe(false)
  expect(isValidKey("ctrl+")).toBe(false)
})

test("removal keys include plain, ctrl, alt/option word and super line deletion chords", () => {
  const key = { name: "backspace", ctrl: false, meta: false }
  expect(removesOnly(key)).toBe(true)
  expect(removesOnly({ ...key, name: "delete" })).toBe(true)
  expect(removesOnly({ ...key, name: "u", ctrl: true })).toBe(true)
  expect(removesOnly({ ...key, meta: true })).toBe(true)
  expect(removesOnly({ ...key, name: "delete", option: true })).toBe(true)
  expect(removesOnly({ ...key, name: "d", meta: true })).toBe(true)
  expect(removesOnly({ ...key, super: true })).toBe(true)
  expect(removesOnly({ ...key, name: "delete", super: true })).toBe(false)
  expect(removesOnly({ ...key, name: "j", ctrl: true })).toBe(false)
  expect(removesOnly({ ...key, name: "a" })).toBe(false)
  expect(removesOnly({ ...key, name: "a", meta: true })).toBe(false)

  const input = new InternalKeyHandler()
  let cancelled = 0
  const off = observeComposerInput(input as unknown as KeyHandler, () => false, () => { cancelled++ })
  for (const mods of [{ meta: true, name: "backspace" }, { option: true, name: "d" }, { super: true, name: "backspace" }] as const) {
    input.emit("keypress", new KeyEvent({ name: mods.name, ctrl: false, meta: !!("meta" in mods && mods.meta), option: !!("option" in mods && mods.option), super: !!("super" in mods && mods.super), shift: false, sequence: mods.name, raw: mods.name, number: false, eventType: "press", source: "raw" }))
  }
  expect(cancelled).toBe(3)
  off()
})

test("editsComposer treats multi-code-point text as an edit and keeps keys and escapes non-editing", () => {
  const key = (name: string, sequence: string, mods: Partial<{ ctrl: boolean; meta: boolean }> = {}) => ({ name, sequence, ctrl: false, meta: false, ...mods })
  expect(editsComposer(key("a", "a"))).toBe(true)
  expect(editsComposer(key("", "你好"))).toBe(true)
  expect(editsComposer(key("e", "e\u0301"))).toBe(true)
  expect(editsComposer(key("", "😀"))).toBe(true)
  expect(editsComposer(key("up", "\u001b[A"))).toBe(false)
  expect(editsComposer(key("tab", "\t"))).toBe(false)
  expect(editsComposer(key("escape", "\u001b"))).toBe(false)
  expect(editsComposer(key("", ""))).toBe(false)
  expect(editsComposer(key("a", "a", { meta: true }))).toBe(false)
  expect(editsComposer(key("a", "\u0001", { ctrl: true }))).toBe(false)
})

test("isComposerTextarea matches real textareas and duplicate-runtime brands but not inputs", async () => {
  const setup = await createTestRenderer({ width: 40, height: 6 })
  try {
    const textarea = new TextareaRenderable(setup.renderer, { id: "t" })
    const input = new InputRenderable(setup.renderer, { id: "i" })
    expect(isComposerTextarea(textarea)).toBe(true)
    expect(isComposerTextarea(input)).toBe(false)
    expect(isComposerTextarea(new BoxRenderable(setup.renderer, { id: "b" }))).toBe(false)
    const brand = Symbol.for("@opentui/core/EditBufferRenderable")
    expect(isComposerTextarea({ [brand]: true, insertText() {} })).toBe(true)
    expect(isComposerTextarea({ insertText() {} })).toBe(false)
    expect(isComposerTextarea({ [brand]: true })).toBe(false)
    expect(isComposerTextarea(null)).toBe(false)
  } finally {
    setup.renderer.destroy()
  }
})

test("a textarea without getClipboardText still counts toward marker-ancestor ambiguity", async () => {
  const setup = await createTestRenderer({ width: 40, height: 6 })
  try {
    const root = new BoxRenderable(setup.renderer, { id: "root" })
    const host = new TextareaRenderable(setup.renderer, { id: "host" })
    const other = new TextareaRenderable(setup.renderer, { id: "other" })
    const marker = new BoxRenderable(setup.renderer, { id: "marker" })
    root.add(marker)
    root.add(host)
    root.add(other)
    setup.renderer.root.add(root)
    const hasClipboard = (editor: TextareaRenderable) => editor === host
    const lookup = locateComposerEditor(marker as unknown as EditorNode, (n): n is TextareaRenderable & EditorNode => isComposerTextarea(n), hasClipboard as never)
    expect(lookup.editor).toBeUndefined()
    expect(lookup.reason).toBe("2 editors share the marker ancestor")
    root.remove(other)
    expect(locateComposerEditor(marker as unknown as EditorNode, (n): n is TextareaRenderable & EditorNode => isComposerTextarea(n), hasClipboard as never).editor).toBe(host as never)
  } finally {
    setup.renderer.destroy()
  }
})
