# Headless OpenCode Desktop setup and debugging

OpenCode Desktop (the Rune app / `opencode.appimage`) can run without a display.
Two paths are useful:

- **`opencode-drive`** for scripted end-to-end UI tests with a simulated model,
  isolated profile, screenshots, and optional MP4/replay export.
- **Rune tooling flags** for quick offscreen snapshots, element trees, and
  debugging of one launch.

Both paths use Mesa lavapipe (`VK_ICD_FILENAMES`) for CPU rendering on Linux, so
no GPU, Wayland session, or Xvfb is required.

## Requirements

- Bun 1.3.14 or newer.
- OpenCode V2 CLI (`opencode` or `opencode2`) on `PATH`.
- OpenCode Desktop binary: either an installed `opencode-desktop`, an extracted
  AppImage, or the AppImage file itself.
- Optional: `ffmpeg` on `PATH` for `--export video` or `--export replay`.
- Network access to install npm packages on first setup.

Useful Nix packages if a non-mocked display or host input tooling is needed:

```sh
nix shell nixpkgs#ffmpeg nixpkgs#xvfb-run nixpkgs#xdotool nixpkgs#imagemagick
```

## 1. Scripted GUI host with opencode-drive

Create a scratch project outside the repository:

```sh
mkdir -p /tmp/opencode-desktop-drive
cd /tmp/opencode-desktop-drive
cat > package.json <<'EOF'
{
  "private": true,
  "type": "module",
  "dependencies": {
    "effect": "4.0.1",
    "opencode-drive": "3.1.0"
  }
}
EOF
bun install
```

Write a minimal GUI drive script (`drive.ts`). Pass a built Desktop binary via
`gui({ binary })`; the AppImage path also works on this machine. Config entries
use the package path so the Desktop GUI plugin resolves through
`./gui-experimental`, and the first launch needs the plugin trust dialog
accepted with `plugin-trust-enable`.

```ts
import { Effect } from "effect"
import { Llm, OpenCodeDriver, gui, llm } from "opencode-drive"

const workspace = "/var/home/user1/Projects/opencode-ghost"
const desktop = "/var/home/user1/AppImages/opencode.appimage"
const ghostToken = "GHOST_ACCEPT_42"

export default OpenCodeDriver.use(
  {
    project: {
      name: "ghost-desktop-check",
      files: { "README.md": "# Ghost desktop check\n" },
    },
    config: {
      plugins: [
        {
          package: workspace,
          options: {
            model: "simulation/gpt-sim-model",
            idleDelayMs: 10,
            acceptKeys: ["tab"],
            maxChars: 200,
          },
        },
      ],
    },
    opencode: { command: ["/var/home/user1/.npm-global/bin/opencode"] },
    keepArtifacts: true,
    hosts: {
      desktop: gui({
        binary: desktop,
        viewport: { width: 1280, height: 800 },
        timeout: 90_000,
      }),
      llm: llm(),
    },
  },
  ({ hosts, artifacts }) =>
    Effect.gen(function* () {
      const enable = yield* hosts.desktop.getElement("plugin-trust-enable", { timeout: 30_000 })
      yield* hosts.desktop.click(enable)

      // One queue() call is one future model response, not one text part.
      yield* hosts.llm.queue(Llm.text("I added the test. The suite passes."))
      yield* hosts.llm.queue(Llm.text(ghostToken))

      yield* hosts.desktop.submit("Add a test")
      yield* hosts.desktop.waitFor("The suite passes.", { timeout: 45_000 })
      yield* Effect.sleep("2 seconds")

      // Inline ghost/overlay text may not appear in the semantic UI snapshot.
      // Use a screenshot when the assertion is visual.
      yield* hosts.desktop.screenshot("ghost-visible")
      yield* hosts.desktop.press("tab")
      yield* Effect.sleep("500 millis")
      yield* hosts.desktop.screenshot("accepted")

      yield* Effect.log(`artifacts=${artifacts}`)
    }),
)
```

Run and typecheck it:

```sh
./node_modules/.bin/opencode-drive check ./drive.ts
./node_modules/.bin/opencode-drive run ./drive.ts
./node_modules/.bin/opencode-drive run ./drive.ts --export replay,video
```

What the run writes:

- artifacts: `/tmp/opencode-drive/run-<uuid>/` when `keepArtifacts: true`;
- screenshots and recordings: `/tmp/opencode-drive/output/run-<uuid>/`;
- service logs: `<artifacts>/logs/service.stdout.log` and
  `service.stderr.log`;
- server log: `<artifacts>/logs/opencode/log/opencode.log`;
- Desktop logs: `<artifacts>/hosts/desktop/logs/rune.stdout.log` and
  `rune.stderr.log`.

For a TUI host instead of Desktop, swap `gui({...})` for
`tui({ viewport: { cols: 118, rows: 34 } })`; the same LLM queue, actions, waits,
and screenshots apply.

### Common gotchas

- `hosts.llm.queue(Llm.text("a"), Llm.text("b"))` is one response with two text
  chunks. Call `hosts.llm.queue(...)` once per response.
- Wait for the main reply, then sleep briefly before capturing or checking a
  visual ghost/overlay; a `waitFor()` on ghost-painted text can time out even
  when the screenshot shows it.
- The trust dialog is only shown on a fresh isolated profile. Click
  `plugin-trust-enable` before using the plugin's UI.
- `--plugin-dir`/dev-folder launching avoids the trust dialog, but package
  `options` from `opencode.json(c)` are not attached to the direct dev plugin.
  Use the package config entry above when testing configured options.
- Run scripts from a temporary project; opencode-drive provides isolated HOME,
  config, data, and state directories automatically.

## 2. Rune built-in headless flags

The Desktop binary itself supports offscreen capture and inspection:

```sh
# List built-in scene names.
/var/home/user1/AppImages/opencode.appimage --list-scenes

# Render a scene offscreen to PNG and dump the element tree.
/var/home/user1/AppImages/opencode.appimage \
  --scene session \
  --snap /tmp/session.png \
  --tree /tmp/session-tree.json \
  --at 1 --size 1200x800

# List Rune's complete tooling flag set.
/var/home/user1/AppImages/opencode.appimage --help
```

Useful flags:

- `--snap OUT.png` — offscreen render at `--at` seconds.
- `--scene NAME` — start from a named scene.
- `--tree OUT.json` — element tree with animated values.
- `--script FILE.json` — replay timestamped input events headlessly.
- `--inspect-socket PATH` — JSON-RPC control socket (with `--realtime` for
  headless live driving).
- `--plugin-dir DIR` — load a plugin folder for one launch without asking.
- `--plugin-index` — print plugin locations, state, and contributions.
- `--plugin-hot` — reload a plugin in place when files are saved.

For isolated direct launches, point `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
`XDG_CACHE_HOME`, `XDG_STATE_HOME`, and `XDG_RUNTIME_DIR` at temporary
directories.

## Fallback: X11 virtual display

If a build or tool cannot run headlessly, use Xvfb with `xdotool` and ImageMagick
from Nix:

```sh
nix shell nixpkgs#xvfb-run nixpkgs#xdotool nixpkgs#imagemagick --command \
  xvfb-run -a -s "-screen 0 1440x900x24" sh -c '
    /path/to/opencode-desktop & pid=$!
    sleep 5
    import -window root /tmp/opencode.png
    kill $pid
  '
```

This is a fallback only; `opencode-drive` is preferred for deterministic
verification because it also provides the simulated model, semantic actions,
screenshots, and replay evidence.
