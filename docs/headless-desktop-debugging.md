# Headless OpenCode Desktop setup and debugging

OpenCode Desktop can be driven without a physical display or GPU. Use the
scripted UI host (`opencode-drive`) for repeatable verification, or the Desktop
binary's Rune tooling flags for one-off snapshots and inspection. The approaches
are primarily Linux-tested; on macOS and Windows the same ideas apply, but the
binary path, display/CI setup, and environment isolation differ.

## Requirements

- A recent Bun runtime.
- OpenCode V2 CLI (`opencode` or `opencode2`) available on `PATH` or passed as
  an explicit command.
- An OpenCode Desktop executable: installed desktop app, an extracted binary, or
  a platform package that can be launched from a path.
- Optional: `ffmpeg` for replay/video export.
- Network access on first install for Bun packages.

Use an isolated scratch directory for driver scripts and an isolated profile for
all home/config/data/state paths. Never run write-capable tests against a normal
profile.

## 1. Scripted UI host with opencode-drive

Create a scratch Node/Bun project outside this repository and install the driver
packages:

```sh
mkdir -p "$HOME/opencode-desktop-drive"
cd "$HOME/opencode-desktop-drive"
bun add effect opencode-drive
```

A minimal drive script defines a deterministic project, plugin configuration,
a Desktop host, and a simulated LLM host. Substitute local placeholder paths for
the Desktop executable, OpenCode CLI, and plugin package:

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, gui, llm } from "opencode-drive"

export default OpenCodeDriver.use(
  {
    project: {
      name: "desktop-plugin-check",
      files: { "README.md": "# Desktop plugin check\n" },
    },
    config: {
      plugins: [
        {
          package: "<absolute-path-to-plugin-package>",
          options: { model: "simulation/gpt-sim-model", idleDelayMs: 10 },
        },
      ],
    },
    opencode: { command: ["<path-to-opencode-cli>"] },
    keepArtifacts: true,
    hosts: {
      desktop: gui({
        binary: "<path-to-opencode-desktop-binary>",
        viewport: { width: 1280, height: 800 },
        timeout: 90_000,
      }),
      llm: llm(),
    },
  },
  ({ hosts, artifacts }) =>
    Effect.gen(function* () {
      // Fresh Desktop profiles show the plugin trust prompt first.
      const allow = yield* hosts.desktop.getElement("plugin-trust-enable", { timeout: 30_000 })
      yield* hosts.desktop.click(allow)

      // One queue call is one future response; each response is a distinct turn.
      yield* hosts.llm.queue(Llm.text("The turn completed."))
      yield* hosts.llm.queue(Llm.text("run the tests"))
      yield* hosts.desktop.submit("Add a test")
      yield* hosts.desktop.waitFor("The turn completed.", { timeout: 45_000 })
      yield* Effect.sleep("2 seconds")

      // Ghost/placeholder text may not exist in semantic snapshots. Inspect
      // screenshots when asserting visual output.
      yield* hosts.desktop.screenshot("ghost-visible")
      yield* hosts.desktop.press("tab")
      yield* Effect.sleep("500 millis")
      yield* hosts.desktop.screenshot("accepted")
      yield* Effect.log(`artifacts=${artifacts}`)
    }),
)
```

Run and validate the script:

```sh
bunx opencode-drive check ./drive.ts
bunx opencode-drive run ./drive.ts
bunx opencode-drive run ./drive.ts --export replay,video
```

What `opencode-drive` gives you:

- An isolated project, HOME, config, data, state, and simulated LLM for every
  run.
- Deterministic model responses without live provider credentials.
- Semantic actions (`submit`, `type`, `press`, `enter`, `arrow`, `click`,
  `focus`), text waits, screenshots, and optional replay/video export.
- A run artifact directory reported by `artifacts=` in the log. By default the
  driver keeps screenshots and recordings alongside its run output; locate them
  from the printed path instead of assuming a fixed OS directory.
- Service logs under the artifact directory: `logs/service.stdout.log`,
  `logs/service.stderr.log`, `logs/opencode/log/opencode.log`, and
  `hosts/desktop/logs/rune.stdout.log` / `rune.stderr.log`.

For a TUI host, replace `gui({ ... })` with
`tui({ viewport: { cols: 118, rows: 34 } })`; the same LLM queue, actions, waits,
and screenshot flow apply.

### Common driver gotchas

- Keep one response per `hosts.llm.queue(...)` call. Passing multiple outputs in
  one call creates one response with multiple chunks.
- Wait for the main reply, then allow a short settle delay before checking or
  screenshotting a visual ghost/overlay. `waitFor(text)` may time out on
  placeholder or canvas-painted text that is visible in the image.
- The trust dialog appears on a fresh profile. Click `plugin-trust-enable`
  before expecting configured plugin behavior.
- Loading a plugin through a direct `--plugin-dir` development folder avoids the
  trust prompt, but package `options` from the OpenCode config are not attached
  to that direct folder. Use the package config entry when testing options.
- If an AppImage or packaged launcher is awkward to pass directly as `binary`,
  use the extracted/installed executable instead.

## 2. Linux example (not a cross-platform recipe)

On Linux, the Desktop app can often render offscreen with Mesa lavapipe when no
Vulkan ICD is forced, so neither a GPU nor a display server is needed. If a
build requires a virtual X display for a direct launch, Xvfb plus `xdotool` and
ImageMagick is a common fallback; on Nix systems these are available through:

```sh
nix shell nixpkgs#ffmpeg nixpkgs#xvfb-run nixpkgs#xdotool nixpkgs#imagemagick
```

The author's Linux path used an AppImage/installed Desktop executable and Nix
only for those optional host tools; treat that as one working example, not a
requirement.

## 3. macOS and Windows recommendations

- **macOS:** pass the executable inside the installed app bundle (or an
  installed `opencode-desktop` binary) to `gui({ binary })`. Prefer the
  scripted driver for headless screenshots; it uses Rune's own image capture
  rather than X11. If a direct launch needs a desktop, run it on a logged-in
  macOS CI runner or a local GUI session, and grant any screen-recording
  permissions required by the runner. There is no Xvfb step.
- **Windows:** pass the installed `.exe` path to `gui({ binary })`. Run the
  driver from a native Windows shell. For CI, use an interactive/virtual desktop
  runner if the app insists on a visible window; no X11 packages are involved.
  Isolate profile paths using equivalent Windows environment variables rather
  than Linux XDG variables.
- **All platforms:** first verify the executable and OpenCode CLI launch
  normally from a shell, then add the driver's isolated environment. If image
  capture works but semantic `getElement`/`click` queries differ by app build,
  prefer screenshots plus keyboard actions or update the driver/app pair.

## 4. Direct Rune tooling flags

Use these when you do not need a full scripted driver run:

```sh
# Discover built-in scenes and all tooling flags for this build.
<path-to-desktop-binary> --list-scenes
<path-to-desktop-binary> --help

# Offscreen render, element tree, and scripted input replay.
<path-to-desktop-binary> \
  --scene session \
  --snap <out-dir>/session.png \
  --tree <out-dir>/session-tree.json \
  --at 1 --size 1200x800
```

Useful flags (confirm against `--help` for your build):

- `--snap OUT.png` — offscreen render at `--at` seconds.
- `--scene NAME` — start from a named scene.
- `--tree OUT.json` — element tree with animated values.
- `--script FILE.json` — replay timestamped input events.
- `--inspect-socket PATH` — JSON-RPC control socket (add `--realtime` for
  live headless driving where supported).
- `--plugin-dir DIR` — load a plugin folder for one launch without asking for
  trust.
- `--plugin-index` — print plugin locations, state, and contributions.
- `--plugin-hot` — reload a plugin in place when files are saved.

For isolated direct launches, point the platform's profile environment at
temporary directories: on Linux/macOS use `HOME`, `XDG_CONFIG_HOME`,
`XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, and `XDG_RUNTIME_DIR` where
supported; on Windows isolate the user profile and app-data directories.

## 5. Virtual display fallback

Only use this when the binary cannot render offscreen. On Linux, Xvfb plus a
window screenshot tool is sufficient:

```sh
nix shell nixpkgs#xvfb-run nixpkgs#xdotool nixpkgs#imagemagick --command \
  xvfb-run -a -s "-screen 0 1440x900x24" sh -c '
    <path-to-desktop-binary> &
    pid=$!
    sleep 5
    import -window root <out-dir>/desktop.png
    kill "$pid"
  '
```

On macOS and Windows, prefer a logged-in CI runner or virtual desktop session
instead of Xvfb. `opencode-drive` remains the recommended path because it also
provides isolated profiles, simulated model responses, semantic actions,
screenshots, logs, and replay evidence.
