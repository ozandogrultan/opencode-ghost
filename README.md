<h1 align="center">
  <img src="assets/logo.svg" alt="ghost — next-prompt suggestions for OpenCode" height="96">
</h1>

<p align="center">
  <a href="https://github.com/ozandogrultan/opencode-ghost/actions/workflows/ci.yml"><img src="https://github.com/ozandogrultan/opencode-ghost/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/opencode-ghost"><img src="https://img.shields.io/npm/v/opencode-ghost" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="#contributing"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome"></a>
  <a href="https://github.com/ozandogrultan/opencode-ghost/stargazers"><img src="https://img.shields.io/github/stars/ozandogrultan/opencode-ghost.svg?style=social" alt="GitHub stars"></a>
</p>

An **OpenCode V2 plugin for the TUI and OpenCode Desktop** providing next-prompt
suggestions, in the style of Claude Code: after each turn a small model reads
the recent conversation and writes the message you would most likely send next,
shown as a dimmed inline ghost in the empty composer with
<kbd>Tab</kbd>/<kbd>→</kbd> to accept it.

> Why "ghost": it writes the line you were about to type, then waits for you to
> take it.

<p align="center">
  <img src="assets/demo.gif" alt="ghost: a next-prompt suggestion appears in the empty composer and Tab accepts it" width="800">
</p>
<p align="center">
  <img src="assets/desktop.gif" alt="ghost in OpenCode Desktop: a next-prompt suggestion appears in the composer and Tab accepts it" width="800">
</p>

**Install:** add `"opencode-ghost"` to `plugins` in `~/.config/opencode/cli.json`
(for Desktop also register it in `~/.config/opencode/opencode.json`) and restart
opencode ([details](#install)).

## What it does

- **Suggests your next message.** After a turn finishes, it debounces, builds a
  short transcript of the recent turns, and asks a model for one line that
  sounds like you.
- **Inline empty-composer ghost.** The suggestion renders as the textarea's
  dimmed placeholder while the normal composer is empty in an idle session,
  including when unfocused. With the composer focused, `Tab` or `→` inserts it
  as editable text; Enter does not accept
  or submit the ghost. Acceptance never replaces a draft or touches the clipboard.
- **Hides as you type.** Typing and pasting abort pending generation and hide
  the preview. Emptying the composer restores the same completed suggestion
  without another API call; focus changes also reuse it. Navigation keys leave
  it intact. Accepting clears the suggestion.
- **`/suggest` controls it.** Toggle suggestions, set a runtime model override,
  run a minimal model check, reset retry state, or inspect live state and
  diagnostics; settings persist via the plugin's storage.

## Ghost or Quill?

|             | ghost                                      | [quill](https://github.com/ozandogrultan/opencode-quill) |
| ----------- | ------------------------------------------ | -------------------------------------------------------- |
| Suggests    | your whole next prompt                     | the rest of the current word, or the next word            |
| When        | the composer is empty, after a turn        | while you type a draft                                    |
| How         | a small model reads the recent conversation | a local n-gram model, no network                         |
| Model calls | one per turn                               | none                                                      |

Install both: each activates only in its own domain, with no key conflicts.

## Requirements

- [opencode](https://opencode.ai) v2 TUI/Desktop v2.6.5+ (verified with 2.6.7).
- A provider/model and authentication method that support OpenCode's stateless
  `generate.text` endpoint. Set `model` explicitly if no default small model is available.

## Install

### From npm (recommended)

Add the package to your `cli.json` (normally `~/.config/opencode/cli.json`)
and, to use Desktop, also to `opencode.json` in the same directory:

```jsonc
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["opencode-ghost"]
}
```

```jsonc
{
  "plugins": ["opencode-ghost"]
}
```

Then **restart opencode**; it installs the package on startup. Pin a version
with `"opencode-ghost@<version>"`, or change the version and restart to update.
Pass options with the object form shown under [Manually](#manually), using
`"package": "opencode-ghost"`. Put options in both files when using both
clients (`./install.sh` copies the merged options into both).

### From this repo

```sh
git clone https://github.com/ozandogrultan/opencode-ghost.git
cd opencode-ghost
./install.sh
```

Then **restart opencode** to load the installed copy. `install.sh` requires
Node and Bun: it builds the Desktop bundle and copies the package layout into
`<config>/plugins/opencode-ghost/` (`package.json`, `src/`, `gui/plugin.toml`,
`gui/index.js`). It registers the directory in both `<config>/cli.json` and
`<config>/opencode.json` (so Desktop sees it too), migrating an existing v1
`tui.json` or `tui.jsonc` registration (and its options) if one is found.
Removed options (`apiKey`, `endpoint`, `internalSessionMarkerDir`, `argHints`)
are stripped from Ghost registrations. Other configuration is preserved.
The installer accepts JSON objects only. An unparseable `cli.json` or Ghost
legacy TUI config aborts before writing. If `opencode.json` cannot be parsed,
or only `opencode.jsonc` exists, the installer still installs for TUI and
registers `cli.json`, then skips Desktop registration with a warning and leaves
the Desktop config untouched for manual registration using the snippets below.
An unrelated, unparseable legacy TUI config is skipped.
Node is required for the installer; automatic config discovery also requires
`opencode` on `PATH`.

The default target comes from `opencode debug paths`, falling back to
`$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`. Pass one or more config
directories explicitly with `./install.sh /path/to/config`; `./install.sh --all`
also targets an existing `~/.config/opencode` directory. After pulling updates,
rerun the installer and restart opencode. A manual registration pointing at the
repo's `src` only needs a restart.

### Manually

Add the plugin to your `cli.json` (normally `~/.config/opencode/cli.json`).
For an isolated test, set `OPENCODE_CONFIG_DIR` to a separate configuration
directory containing this file; a project's `.opencode/cli.json` is not loaded.

```jsonc
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/absolute/path/to/opencode-ghost/src"]
}
```

Pass options with the object form:

```jsonc
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-ghost/src",
      "options": { "model": "openai/gpt-6-luna-fast" }
    }
  ]
}
```

For Desktop, use the package root (for a local checkout, `/absolute/path/to/opencode-ghost`; for an installed copy, `/absolute/path/to/config/plugins/opencode-ghost`) in `opencode.json`:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/config/plugins/opencode-ghost",
      "options": { "model": "openai/gpt-6-luna-fast" }
    }
  ]
}
```

Restart opencode after changing `cli.json` or `opencode.json`.

Register a directory or package root, not a plugin file. For TUI, either the
repo's `src` directory (which contains `tui.tsx`) or an installed package root
(`/absolute/path/to/config/plugins/opencode-ghost`) works; the package resolves
`src/tui.tsx` through its `package.json` exports. Desktop needs the package root
registered in `opencode.json` so its GUI manifest resolves.

### OpenCode Desktop (experimental)

The same package contains TUI and Desktop plugin. Desktop reads plugins from
`opencode.json`, so register the package there too (not only `cli.json`). For a
local checkout, register the repository/package root (for example
`file:///path/to/opencode-ghost` or `./plugins/opencode-ghost`), not its `src`
directory; run `bun run build:gui` first so `gui/index.js` exists. `./install.sh`
handles the package layout and both config files.

On first load OpenCode Desktop asks you to allow the `Ghost` plugin
(`server-rpc` capability).

Desktop and the TUI share features and options.

The Desktop plugin is experimental and targets GUI plugin contract 1.22.
Desktop option reloads read `opencode.json`; TUI options come from its startup
registration and are not reloaded from the server.

## Options

| Option           | Type       | Default            | Notes                                                        |
| ---------------- | ---------- | ------------------- | ------------------------------------------------------------- |
| `enabled`        | `boolean`  | `true`              | Initial state; `/suggest` toggles it at runtime (persisted).  |
| `model`          | `string`   | OpenCode small default | Explicit `provider/model` or `provider/model@variant` override. Otherwise uses the effective title-agent model or OpenCode's small-model selection policy. |
| `fallbackModels` | `string[]` | `[]` | Ordered backup models, each with an optional `@variant`. Only list providers you trust with the recent conversation. |
| `disabledPaths`  | `string[]` | `[]` | Directories where suggestions are disabled, including their subdirectories. Supports `~/...` and symlink canonicalization. |
| `acceptKeys`     | `string[]` | `["tab", "right"]`  | Key names as reported by the terminal (`tab`, `right`, ...). Modifier aliases (`meta`, `option`, `cmd`, `control`) are normalised; keys with unknown modifiers are ignored. |
| `maxChars`       | `number`   | `120`               | Requested response character budget and maximum displayed suggestion length. |
| `idleDelayMs`    | `number`   | `500`               | Debounce after a turn finishes before generating.               |
| `recentMessages` | `number`   | `10`                | How many recent messages feed the suggestion prompt. The newest message and your last three are kept first. |
| `system`         | `string`   | built-in            | Override the system prompt sent to the suggestion model. The transcript may include a `Tool activity:` line. |

Invalid or excessively large numeric values fall back to defaults (`maxChars`
<= 10000, `recentMessages` <= 1000, `idleDelayMs` <= 2147483647). At most 256
`disabledPaths` entries are accepted; the TUI ignores extra entries with a
warning, while the Desktop path-resolution RPC rejects raw lists longer than
256 entries and fails closed so suggestions stay disabled.

`maxChars` is included as a soft character budget in every generation prompt,
including custom `system` prompts. OpenCode's experimental `generate.text` API
has no output-token limit; the model can exceed the requested budget. Ghost
still enforces `maxChars` on the displayed suggestion: a longer reply is shortened
to the whole sentences that fit, or skipped and logged as `too long` if none do.

## Commands

- `/suggest` — toggle suggestions on/off (persisted).
- `/suggest model openai/gpt-6-luna-fast` — set a persisted runtime model override.
- `/suggest model provider/model@low` — request a specific variant. Use a
  variant ID supported by that model.
- `/suggest model clear` — clear the override and use the configured `model`,
  or the OpenCode small default, never the main model.
- `/suggest debug` — toggle debug mode (persisted). While on, each non-aborted
  generation outcome and each display change shows a toast.
- `/suggest debug on` / `/suggest debug off` — set debug mode explicitly.
- `/suggest log` — show live state, configured fallback order and active
  cooldowns, the last 20 display changes, and the last 20 generation attempts
  (outcome, model, total and stage latency, length and bounded error detail) in
  a dialog, regardless of debug mode.
- `/suggest doctor` — send `Reply with OK.` to the primary and each configured
  fallback, reporting availability and latency. It retries "not found" and
  "unavailable" responses with brief backoff (250ms, 500ms, 1s) within a 5s
  per-model timeout covering model resolution and probe retries, sends no
  conversation transcript, rejects disabled directories, and clears a model's
  cooldown and missing-model memory when the probe succeeds (it never records
  new missing-model entries).
- `/suggest reset` — clear in-memory cooldowns, missing-model memory and the
  catalog cache without changing the configured model.

Model precedence is the persisted `/suggest model` override, then the `model`
option, then the effective title agent's model from OpenCode's public agent API.
OpenCode resolves inherited `agents.title.model`, migrated legacy `small_model`,
and directory definitions such as `agents/title.md` and `agent/title.md`, including
agent deletion/recreation. Explicitly configured variants are preserved.
Without a configured title model, or when the title agent is disabled, Ghost
mirrors OpenCode's internal small-model policy until a public API exists:
within the session model's provider (or the session agent model's provider,
then the location's default provider, then the first enabled text model's
provider when no default exists), choose
the first enabled, active text-input/text-output catalog model in family order
`gpt-luna`, `gemini-flash-lite`, `gemini-flash`, `claude-haiku`.
Like OpenCode's title generation, an override, title or small model without a
configured variant uses its first supported `none`, `minimal` or `low` variant.
To override that choice, append `@variant` to a model in `model`,
`fallbackModels` or `/suggest model`. For example, `provider/fast@high`
requests the `high` variant of `fast`. If the catalog lists `fast@high`
as a model ID, that exact ID takes precedence; Ghost rereads a cached catalog
before ruling it out. If the catalog is unavailable,
Ghost treats the suffix as a variant and lets the provider validate it.

The model catalog is cached for five minutes
(cleared by `/suggest model` and re-enabling, and refetched once before reporting
no small model when a cached catalog has no match); the agent list is read on
each default-model resolution. Ghost never selects the main model as an
implicit backup. Without a matching small model or configured backup, Ghost
warns and skips the suggestion.

When re-enabling with `/suggest`, generation starts without the debounce for the
current idle session if it has conversation text. Loading the plugin or switching
sessions does not itself generate a suggestion.

### Model fallback

To enable fallback, add an ordered list to the plugin's `options`. Replace
these illustrative IDs with models available to you:

```json
{
  "model": "provider-a/small",
  "fallbackModels": ["provider-b/fast@low", "provider-c/light"]
}
```

The usual primary selection still applies, including `/suggest model`. If no
default resolves, Ghost starts with the first backup. Each attempted provider
receives the same recent transcript and may charge for the request. Ghost tries
each distinct combination of provider, model and resolved variant once, in
order, with up to 5 seconds per attempt and 15 seconds total after primary
resolution. Variants have separate cooldowns. Empty or overlong replies, `NONE`, echoes,
content filters, invalid requests and unrecognized errors stop the chain.

A restarting server can report valid models as missing. When no model responds
and at least one is "not found", Ghost retries the chain after 1, 2 and 4
seconds within the same 15-second limit. Missing models get their usual cooldown
only when another model responds; other failures start theirs immediately.

Ghost skips a failing model in the same location for 15 minutes after quota
exhaustion, 1 minute after rate limiting, 10 minutes after access, missing or
unsupported model errors, and 30 seconds after an outage or timeout. A provider
retry delay takes precedence for quota and rate limits. The next eligible turn
after expiry tries the preferred model again. Changing `/suggest model`,
`/suggest reset`, re-enabling suggestions or unloading clears these in-memory
cooldowns. `/suggest log` shows fallback order, active cooldowns, skipped
models, reasons and the model that responded. `/suggest doctor` probes each
configured model with a minimal prompt and clears the cooldown and
missing-model memory for successful probes.

Use `disabledPaths` to stop all requests in sensitive directories:
`"disabledPaths": ["~/work/private"]`. Matching directories and their
descendants skip generation, accepted suggestions and `/suggest doctor`;
sibling paths with the same prefix are unaffected. Paths are canonicalized
through symlinks, compared case-insensitively on macOS and Windows, and an
unresolved session location fails closed while the list is non-empty. Desktop
resolves the canonical paths and the routed session directory through the
server, fails closed while unresolved or after a resolution error, and the
server `ghost.generate` RPC rejects disabled directories even if the client is
bypassed. Relative entries resolve from OpenCode's working directory when the
plugin loads, so prefer absolute paths or `~/...`. Invalid entries are reported
with a warning.

## How it works

- Listens for `session.execution.succeeded` (plus explicit compaction/revert
  recovery events, including `session.compaction.failed`; not failed or
  interrupted executions, idle events or duplicate status events), debounces,
  and builds a short transcript from the visible session's recent
  messages. It adds the names of tools used since
  your last message and whether each one's latest call failed, never their input or output.
  Shell commands run inside Code Mode usually show only that they ran, because OpenCode
  does not record their exit code there; so does a command that exits 1 without output,
  like `grep` finding nothing.
- Generates the suggestion statelessly through OpenCode's `generate.text` API —
  no session is created, and the call is cancelled if typing or pasting occurs,
  a new execution or compaction starts, the session is left, suggestions are
  disabled, model options change, or the plugin unloads.
- A zero-size prompt-footer marker identifies the normal composer through the
  public renderer tree. The textarea's public placeholder setter displays the
  suggestion without changing its buffer, caret, history or undo state.
- Solid effects and a public pre-render callback synchronize placeholder
  ownership. Host hint/color updates are retained while the ghost is visible;
  dismissal restores only values still owned by Ghost, including rich hints.
- Accepting uses the composer editor's `insertText` directly, without submitting.
- Typing, pasting, leaving the session, a new execution, compaction start,
  disabling, model changes and unloading cancel pending generation. Only the
  visible session generates, after a completed turn. Duplicate completion
  events do not generate again; background and subagent sessions do not call
  the model.
- Retains only one suggestion, bounded by `maxChars`, for the visible session.
  Typing/pasting hides the preview without discarding a completed suggestion;
  emptying the composer restores it without generation. Acceptance, a new turn,
  session changes, disabling, model changes and unloading discard it.

## Debugging

Ghost records generation outcomes in a bounded in-memory history (the last
20): outcome (`ok`, `empty`, `too long`, `echo`, `no model`, `error`, `aborted`), the resolved
model with its variant, total latency, message-sync/model-resolution/generation
stage timings, suggestion length and error detail. Latency excludes the debounce;
only reached stages are recorded, including failures and cancellations. `/suggest log`
shows it in a dialog at any time; `aborted` covers attempts cancelled by a newer
turn, leaving the session, disabling or unload, so a missing suggestion can
be traced to an empty or `NONE` reply, an overlong reply, an echo filter, or a provider
error. Cancelled debounces and runs skipped for lack of conversation text or an
ineligible session have no generation entry. `/suggest debug`
toggles the same data as a toast on each recorded outcome (aborts
are logged but not toasted). Error details are capped at 300 characters, and the history is not written to disk.

`/suggest log` also counts, per model, how many suggestions were shown and how many
you accepted since the plugin loaded. A suggestion counts as shown once, even if typing
hides it and it returns. The counts cover the 20 most recently used models, are kept in
memory only and are never sent anywhere.

When a generation is `ok` but nothing is visible, `/suggest log` also shows the
live display state and a bounded history of display changes. Each `shown` or
`hidden` entry names the reason the placeholder is not applied: no
`prompt.footer` marker, an unidentified or ambiguous editor, a non-normal prompt or keymap mode, a draft, selection, extmarks,
a busy or hidden session, or the host overriding the placeholder. The live
section also reports focus, keymap mode and the placeholder colour. With
`/suggest debug` on, each change is toasted.

## Caveats

- **No inline typing completions.** V1's slash-argument and history ghosts
  are not supported. This ghost is a next-prompt placeholder for an empty
  composer, not a completion after typed text.
- **Focus safety.** Modal/form and shell editors are never acceptance targets.
  Non-base keymap modes, autocomplete capture, renderer/editor selections and
  composer extmarks suppress the ghost. The layout around the textarea is not
  inspected, so it works across host layouts.
- **Attachment visibility.** V2 does not expose draft attachments to plugins.
  Attachments without an extmark (image previews, non-image files) cannot be
  detected, so a ghost may appear in those drafts. Disable suggestions with
  `/suggest` when using such attachments.
- **Renderer integration.** Ghost uses OpenTUI's shared edit-buffer brand to
  recognize editors across separate copies of OpenTUI. It still requires a
  single textarea near the prompt footer with the host's `getClipboardText`
  method. Changes to the host layout or input controls may require updates.
- **Key fallthrough.** Without an eligible ghost, Tab/Right fall through to
  the host. OpenCode V2's default agent-cycle shortcut is Shift+Tab.
- **Cost.** One generation per debounced completion in the visible, idle session,
  plus up to four retries on model errors or the configured backup attempts,
  which can repeat up to three times while no model responds and any is "not found".
  Re-enabling and `/suggest doctor` can make additional calls. Point `model`
  at a cheap or free model.
- **Privacy controls.** Each attempted fallback provider receives the recent
  transcript. Disable suggestions globally with `/suggest`, or exclude sensitive
  directories with `disabledPaths`. `/suggest doctor` sends only its fixed
  `Reply with OK.` probe and no transcript.
- **Provider compatibility.** Stateless generation support depends on the
  provider, model and authentication method; normal session generation support
  does not guarantee compatibility. Use `/suggest log` to inspect failures and
  `/suggest model provider/model` to choose a supported model.
- Generation errors show a warning toast, once per plugin load or since the
  last `/suggest model` change. Message-sync failures have a separate
  once-per-load warning. Aborts and `NONE` replies produce no warning or preview.
- Looking up the primary model takes at most 5 seconds. After that, Ghost sends
  a configured model as written, treating any `@` suffix as a variant. Without
  one, it moves to `fallbackModels` or reports the timeout.
- Model resolution uses the session's location and a location-scoped catalog
  cache. Default-model resolution also reads effective agents. The stateless
  endpoint has no location argument; project-only models may fail server-global
  resolution. Only explicit fallback models can receive a request after the
  primary fails.

With `fallbackModels` omitted or empty:

- A starting server can report a valid model as missing while its catalog loads,
  so "not found" and "unavailable" errors retry the same model with backoff (1s,
  2s, 4s, 8s). Ghost then reads a fresh catalog: if it lacks the model, the
  warning says so and suggests `/suggest model`; otherwise it shows the server's
  error. A model confirmed missing is remembered and fails at once while a fresh
  catalog still lacks it; the memory is dropped when the model generates
  successfully, a later catalog read lists it or comes back empty or unreadable,
  `/suggest model` changes, or the plugin unloads.
- Unsupported models fail without retrying and the warning suggests
  `/suggest model`. Provider request errors, such as rejected credentials, fail
  without retrying and show the server's error, except right after a model error
  in the same attempt cycle, where they follow the same backoff.
- While the catalog is empty, default-model resolution skips the turn silently
  and records it in `/suggest log`.

## Development

```sh
bun install
bun run build:gui
bun run test
bun run typecheck
bun run lint:sh
bash scripts/changelog.sh check
```

The TUI plugin can be run without build step. The Desktop window plugin must be
bundled: `bun run build:gui` writes generated `gui/index.js`. Install, test and
package steps rebuild it; `install.sh` requires Bun for that build.

## More OpenCode plugins

- [sesh](https://github.com/ozandogrultan/opencode-sesh) — search, preview, and resume every session across every project.
- [quill](https://github.com/ozandogrultan/opencode-quill) — local word completion and next-word prediction as you type.
- [ember](https://github.com/ozandogrultan/opencode-ember) — prices a cold prompt-cache rewrite before you send.
- [cue](https://github.com/ozandogrultan/opencode-cue) — argument hints for slash commands, as you type.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the check suite and commit
conventions, [AGENTS.md](AGENTS.md) for the design rules, and
[CHANGELOG.md](CHANGELOG.md) for what changed.

## License

MIT
