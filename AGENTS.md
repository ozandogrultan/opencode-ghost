# AGENTS.md — ghost

## What this is

An [opencode](https://opencode.ai) **V2 TUI and Desktop plugin** that suggests
your next prompt after each turn, rendered as a dimmed inline placeholder in the
empty composer with `Tab`/`→` to accept, plus TUI `/suggest` commands (`model`,
`debug`, `log`, `doctor`, `reset`). `README.md` is the user-facing contract —
read it before changing behaviour.

## Layout

- `src/tui.tsx` — the TUI plugin: `Plugin.define({ id, setup })`, execution
  hooks, generation, display-state tracking, the pre-render frame callback, the
  footer marker, the accept keymap, and `/suggest` commands/dialog.
- `src/index.ts`, `src/rpc.ts` — server plugin entry and `ghost.generate` RPC
  contract that let the Desktop window plugin reuse stateless generation.
- `src/gui/` — Desktop controller and structural host types; `gui/init.ts` and
  `gui/plugin.toml` are the window entry and manifest; `gui/index.js` is built by
  `scripts/build-gui.ts` (`bun run build:gui`).
- `src/keys.ts`, `src/paths-browser.ts` — browser-safe key parsing and path
  matching shared with the GUI bundle; TUI keeps Node path canonicalization in
  `src/paths.ts`.
- `src/options.ts`, `src/paths.ts`, `src/text.ts`, `src/transcript.ts`,
  `src/stateless.ts`, `src/fallback.ts`, `src/pipeline.ts`, `src/composer.ts`,
  `src/lifecycle.ts`, `src/placeholder.ts`, `src/keymap.ts`,
  `src/diagnostics.ts`, `src/errors.ts` —
  helpers (option parsing/validation, directory privacy matching, text
  normalization and model resolution, transcript building, single/timeout
  generation calls, fallback cooldown policy, unified generation orchestration,
  composer discovery/eligibility and pre-keymap input observation,
  debounce/cancellation/deduplication, placeholder ownership, keymap layers,
  bounded diagnostics, and model/provider error classification).
- `assets/` — README logo (`logo.svg`) and square mark (`icon.svg`); wordmark is
  outlined DejaVu Sans Mono Bold paths, no font dependency.
- `test/` — bun tests (`bun test`); `bunfig.toml` preloads OpenTUI's reactive Solid build.
- `test/eval/` — synthetic fixtures and the `bun run eval` runner for comparing models
  and prompts on a running server; makes real model calls, so it stays out of tests and CI.
- `tests/changelog.sh`, `scripts/changelog.sh` — release bookkeeping.
- `install.sh` + `scripts/install.mjs` — the bash wrapper resolves targets and
  `scripts/install.mjs` copies the plugin into opencode's config and registers it in
  `cli.json` by directory, migrating old v1 `tui.json`/`tui.jsonc` registrations
  if found. Supports explicit config directories and `--all`.

## Commands

```bash
bun install
bun run build:gui   # rebuild gui/index.js and sync manifest version
bun run test        # bun test + changelog tooling
bun run typecheck   # tsc --noEmit
bun run lint:sh     # bash -n on the scripts
bash scripts/changelog.sh check
```

## Hard-won rules — do not regress

- **Local TUI registrations target directories.** V2 skips file targets;
  register the installed `plugins/opencode-ghost` directory or the repo's `src`.
  Validate both CLI and legacy TUI configs before changing installed sources.
- **Observe input before the keymap.** Prepend public renderer key/paste
  listeners and remove them on unload. Handled keys stop propagation; ordinary
  listeners cannot reliably cancel generation or dismiss previews.
- **Generation is stateless.** Suggestions come from `context.client.generate.text`,
  which creates no session. Never reintroduce a hidden-session fallback.
- **Tool data stays out of prompts.** The transcript may name tools and say
  `ok`, `failed` or `ran` (unknown); output may be checked locally, but never send
  tool input, output or error text. Keep the user's last
  messages when trimming.
- **Default to the small model.** Runtime and option overrides precede the
  effective public title-agent model, then the host's same-provider small-model
  family policy. Only explicit `fallbackModels` may follow the primary; never
  infer a backup from the main model or catalog. Recheck cancellation and route
  before each attempt. Keep cooldowns bounded, in memory and location-scoped.
  Route both fallback modes through `src/pipeline.ts`.
- **Directory pauses are hard boundaries.** `disabledPaths` blocks generation,
  accepted suggestions and `/suggest doctor` for matching directories and their
  descendants, without matching sibling prefix paths. Check the session's own
  location, fail closed when it is unknown, canonicalize symlinks and report
  invalid entries.
- **Diagnostics stay bounded.** Retain at most 20 generation outcomes and 20
  display changes in memory, with error details capped at 300 characters.
  `/suggest log` shows fallback order, active cooldowns and both histories in a
  centered, scrollable dialog; `/suggest debug` persists toast verbosity.
  Shown/accepted counts cover at most 20 models and contain no suggestion text.
  Include reached-stage timings, but never persist diagnostic history.
- **Direct insertion, no clipboard.** Identify the editor through a session-scoped `prompt.footer`
  marker and public renderer ancestry, checking the host composer's clipboard
  expansion method as an identity guard. The host textarea has no explicit ID.
  Refuse if identity, normal mode or focus cannot be established.
- **`acceptKeys` stays scoped.** The V2 agent-cycle key is `shift+tab`; the
  accept command only claims it while a suggestion is visible and the
  actual composer is empty, idle, in normal/base mode and focused.
  Otherwise `run` returns `false` so the key falls through to the host.
- **Every generation is cancellable.** A debounced `AbortController` run backs
  each suggestion; it is aborted when a newer turn finishes, the visible
  session changes, typing/pasting occurs, execution starts, suggestions are
  disabled, or the plugin unloads. Deduplicate the most recent 1,024 completion
  IDs across the load.
- **Own only the placeholder.** Use the textarea's public placeholder/color
  setters, never its buffer, for display. Synchronize through Solid effects and
  the public pre-render callback, preserving host updates and rich placeholders.
  Restore only owned values on dismissal/replacement/unload; skip destroyed editors.
- **No inline typing ghosts.** Only an empty eligible composer displays a
  next-prompt placeholder, including when unfocused. Acceptance requires focus,
  inserts editable text and never submits it.
- **Retain only one suggestion.** Typing/pasting aborts pending generation and
  hides the preview without discarding the completed suggestion. Emptying the
  composer restores it without generation, including after accepting the ghost
  and deleting or undoing the inserted text; focus changes never generate. New
  turns, session changes, disabling, model changes and unload clear the retained
  value. Keep text bounded by `maxChars` and no session history.

## Verifying

```bash
bun install
bun run test && bun run typecheck && bun run lint:sh
bash scripts/changelog.sh check
```

## Conventions

Commits follow [Conventional Commits](CONTRIBUTING.md#commit-messages); the type
decides the release bump. See `CONTRIBUTING.md` and `RELEASING.md`.
