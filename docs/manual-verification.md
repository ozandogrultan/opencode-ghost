# Manual verification

Use this guide for changes that need real runtime evidence beyond unit tests.
The steps are tool- and integration-agnostic; substitute the application,
shortcut keys, and expected text for the change under test.

## Preflight

1. State the behavior under test and the expected visible result in one sentence.
2. Run the automated checks first so manual time is spent on runtime behavior.
3. Build every generated artifact before launching. Never test an old bundle.
4. Use an isolated environment for configuration, data, state, and cache. Do not
   modify the maintainer's normal profile during verification.
5. Prepare deterministic inputs. Prefer a mock model, fixture server, or seed data
   over live services and real credentials.
6. Record the exact build, commit, command, and environment used.

## Test cases

Run the cases in this order. A failure stops the run until the cause is known or
the case is explicitly marked blocked.

### 1. Startup and load

1. Launch the application with the isolated environment.
2. Confirm the relevant plugin or feature loads without an error dialog, crash,
   or missing dependency warning.
3. If the host asks for trust, permission, or capability approval, complete it
   and confirm the feature becomes active.
4. Capture the initial screen or state.

Expected: the application reaches its normal ready state, and the feature is
loaded and discoverable.

### 2. Empty and baseline state

1. Put the interface in its default empty state.
2. Confirm nothing is shown when the feature has no content to present.
3. Trigger the smallest valid action that should produce output.

Expected: no stale preview, placeholder, or banner appears before the action,
and the first valid action produces the expected result.

### 3. Primary flow

1. Perform the main user journey from start to finish.
2. Verify the visible result, not only internal state.
3. Exercise the primary confirmation action and verify the result becomes
   ordinary editable state, not an automatic submission.
4. Capture before and after evidence.

Expected: output appears in the correct location, with the expected content and
styling, and confirmation behaves exactly as documented.

### 4. Editing, dismissal, and restore

1. Type or edit input while output is visible. Confirm the feature yields.
2. Empty or reset the input. Confirm the previous result returns without an
   unnecessary extra request when restoration is expected.
3. Confirm once, edit or delete the inserted text, and repeat the empty/restore
   cycle.
4. If the host supports undo, undo the insertion and verify the retained result
   returns correctly.

Expected: no duplicate output, no lost user text, and no extra generation or
network request during pure restore behavior.

### 5. Guardrails and negative cases

1. Repeat the trigger while the input is non-empty; output must stay hidden or
   inactive.
2. Open a picker, menu, or modal; the feature must not display or capture input
   behind it.
3. Start a busy/streaming action; the feature must cancel or suppress stale
   output.
4. Trigger a disabled setting, disabled path, or unavailable capability; verify
   the documented warning or silent pause.
5. Force a malformed or unavailable response; verify a bounded error message and
   that the application stays usable.

Expected: every guard fails closed, with no crash, stuck spinner, or stale text.

### 6. Cancellation and races

1. Start an operation and interrupt it before completion.
2. Start a newer operation while the older one is still pending.
3. Change session, route, folder, or target during a pending operation.

Expected: only the newest eligible result appears; old results never overwrite
newer state.

### 7. Persistence and reload

1. Change the feature's persisted setting.
2. Reload the plugin or restart the application.
3. Confirm the setting and behavior survive, and that a fresh profile starts
   with defaults.
4. Change configuration on disk and verify any documented live reload.

Expected: state persists only where documented; temporary diagnostics do not
persist.

### 8. Teardown and cleanup

1. Disable or unload the feature while its output is visible.
2. Close the window or exit the application.
3. Confirm no owned UI remains and no orphan process or background request stays
   alive.
4. Remove temporary profiles and artifacts, unless evidence is being kept.

Expected: clean teardown with no leftovers in the normal profile.

## Evidence

For each case, keep:

- case number and name;
- exact action or script step;
- expected and observed result;
- screenshot path or state dump for visual claims;
- relevant log tail on failure.

A semantic UI snapshot is not proof for canvas, overlay, or custom-painted
content. Capture an image when the assertion is visual.

## Notes for AI agents

1. Inspect the current state before acting. Prefer semantic elements by ID or
   accessible role, then coordinates only as a fallback.
2. Use one action per step and wait for the expected visible state before the
   next action. Do not rely on fixed sleeps alone; use a short sleep only for
   animation or overlay settling before a screenshot.
3. Treat text waits as polling for rendered content. If content is visual-only,
   capture and inspect an image instead.
4. Keep all test data inside a temporary project and isolated home/config/data
   directories. Never reuse the user's real configuration or credentials.
5. Stop and report a blocked case when startup, approval, or tooling itself
   fails; do not work around host security prompts.
6. Report failures with the smallest decisive evidence: expected text, observed
   screenshot or state, and the last relevant log lines.
