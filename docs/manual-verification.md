# Ghost manual verification

Use this checklist to verify Ghost against its actual behavior in OpenCode TUI
and OpenCode Desktop. Run each scenario in both clients unless it is marked
**TUI only** or **Desktop only**. Headless UI control is acceptable (see
`headless-desktop-debugging.md`); the steps below describe the actions and
expected result, not a particular test script.

## Setup

1. Start from the commit under test. For Desktop, build the window bundle
   (`bun run build:gui`) before launching; never test an old bundle.
2. Use an isolated project and isolated home/config/data/state directories. Do
   not modify the normal OpenCode profile.
3. Register the plugin with a deterministic model or mock provider. TUI reads
   its startup registration and options from `cli.json`; Desktop reads them from
   `opencode.json`. Put the same plugin entry and options in both config files
   when verifying both clients (`./install.sh` copies merged options to both).
   Set `model` explicitly, use `idleDelayMs: 10` for automated runs (default 500
   is fine for a human run), and keep `acceptKeys` at its default `["tab", "right"]`
   unless a scenario changes it.
4. For a deterministic model, provide two responses per normal turn in this
   order: the assistant reply to the user message, then the next-prompt
   suggestion. Give each scenario distinct strings. The sample strings below
   assume `First answer.` and `commit the changes` are the two responses for a
   turn started by `First prompt`.
5. Keep visual evidence for every appearance check. A text/accessibility
   snapshot may not include placeholder ghost text or toast overlays; use a
   screenshot or recording for those.
6. For each scenario record pass/fail/blocked, the build and client version,
   the action taken, the expected text, and the observed screenshot or log
   excerpt. Stop on a failure until its cause is known.
7. In the TUI, `/new` creates a new session and `/sessions` opens the session
   list. `/undo` reverts the last message and `/redo` restores it. On Desktop,
   use the new-session control, session tabs/session list, and the Undo/Revert
   action. If a slash-command picker remains open, confirm the command so it
   runs.

## Scenarios

### 1. Load, trust, and empty baseline

1. Launch the client with the isolated profile and project.
2. On a fresh Desktop profile, accept the `Ghost` plugin trust prompt and
   confirm the capability is `server-rpc`.
3. Open a session with no completed turn; leave the composer empty.
4. Check for load errors, missing dependency warnings, or an error toast.

Expected: the app reaches its normal ready state, the plugin is loaded, and no
ghost text appears before a turn has completed.

### 2. Suggestion after a finished turn

1. Submit `First prompt` and let the model answer `First answer.`.
2. Provide `commit the changes` as the suggestion response and wait past the
   debounce.
3. Observe the empty composer without typing.

Expected: `commit the changes` appears as dimmed ghost text inside the composer.
No user message is sent and no assistant reply is started. Screenshot.

### 3. Accept with Tab and Right

1. With `commit the changes` visible, press `Tab`.
2. Verify the text becomes normal editable composer text, the composer stays
   focused, and no user message or assistant turn is started.
3. Type ` and push`; verify it is appended to the accepted text.
4. Delete the entire draft (or undo the insertion) back to an empty composer.
5. Verify the ghost `commit the changes` does not return and no new model
   request is sent.
6. Start another turn (provide assistant reply `Second answer.` and suggestion
   `run the tests`), wait for `run the tests` to appear, and press `Right`.
7. Verify the suggestion becomes editable text and does not submit.

Expected: both default accept keys insert without submitting; accepted text is
ordinary editable input; acceptance clears the suggestion, so emptying the
composer does not restore it. Screenshot before accept and after accept.

### 4. Enter, navigation, and non-empty draft

1. With ghost text visible, press `Enter`.
2. Verify the ghost remains visible, no message is sent, and no model call is
   started.
3. If `acceptKeys` is configured to `["tab"]` only, press `Left` and `Right`; if
   using defaults, use only non-accept navigation keys. Verify navigation does
   not alter or accept the ghost.
4. Type `own draft`; verify the ghost disappears.
5. Press `Tab` while `own draft` is present; verify the ghost is not inserted.

Expected: Enter never accepts or submits; navigation leaves the ghost intact;
drafts suppress display and acceptance.

### 5. Reject suggestion by sending your own prompt

1. With ghost `commit the changes` visible, type `My own follow-up`.
2. Verify the ghost hides immediately while typing.
3. Submit `My own follow-up`; let the model answer `Second answer.` and provide
   `run the tests` as the next suggestion.
4. Verify the sent user message is `My own follow-up`, not the ghost.
5. Verify the old ghost does not return and `run the tests` appears as the new
   ghost after the turn.

Expected: the draft wins over the suggestion; the suggestion is cleared on the
new turn and replaced only by the new turn's suggestion. Screenshot.

### 6. Typing during debounce aborts pending generation

1. Configure `idleDelayMs` around 700 ms.
2. Submit a prompt and let the assistant reply finish.
3. Before the debounce expires, type `typing before debounce`.
4. Wait longer than the debounce and inspect pending model calls and the
   composer. The pending suggestion must be cancelled; no model call finishes
   and no ghost appears while the draft is present.
5. Delete the draft back to empty.

Expected: typing aborts the pending suggestion, and clearing the draft shows no
ghost or new model call. A later completed turn generates normally.

### 7. Unusable reply guardrails

Use `maxChars: 20` and run three separate turns after one normal turn.

1. Provide `NONE` as the suggestion response. Expected: no ghost, and
   `/suggest log` records an `empty` generation.
2. Submit `Second prompt`, then provide `Second prompt` itself as the suggestion
   response. Expected: no ghost, and `/suggest log` records `echo`.
3. Submit `Third prompt`, then provide a sentence longer than 20 characters with
   no whole sentence that fits, for example `This sentence is far too long for
   the display budget.`. Expected: no ghost, and `/suggest log` records
   `too long` with the reply length.

Expected: none of these replies are displayed or crash the plugin; the log
shows the outcome for each.

### 8. Revert and restore suggestions

1. Complete a turn and wait for a ghost.
2. Trigger Undo (`/undo` in TUI or the message Undo/Revert action in Desktop).
3. Verify the ghost clears immediately and the previous prompt is restored by
   the host.
4. Clear the composer and wait past the debounce.
5. Verify no suggestion appears while the session is reverted and no model call
   is sent.
6. In TUI, run `/redo` (or send a new prompt in either client) and provide a
   suggestion response such as `redo suggestion`.

Expected: a reverted session clears and blocks suggestions; clearing the revert
(redo or a new execution) resumes generation and shows the new suggestion.

### 9. Session switching discards suggestions and stops background generation

1. In session A, complete a turn and wait for ghost `A suggestion`.
2. Create or switch to a new session B; verify the home/new-session view has no
   ghost from A and no request is made.
3. Complete a turn in B and wait for ghost `B suggestion`.
4. Switch back to A; verify `A suggestion` is not retained or recreated.
5. Switch back to B; verify `B suggestion` was discarded on the switch.
6. If another session or subagent completes while A is focused, verify no
   suggestion request is sent and switching to that session shows no ghost.

Expected: only the visible session generates after a completed turn; switching
sessions cancels pending work and discards the previous suggestion. Screenshot
both sessions and each switch.

### 10. Toggle off and re-enable

1. With a ghost visible, run `/suggest`.
2. Verify the toast says `Prompt suggestions: off`, the ghost is cleared, and no
   suggestion is kept.
3. Submit another prompt and let the turn finish; wait past the debounce.
4. Verify no suggestion model request is sent and no ghost appears.
5. Provide a response for the current session, then run `/suggest` again.
6. Verify the toast says `Prompt suggestions: on` and the ghost appears for the
   current idle conversation without waiting for a new turn.

Expected: off clears and suppresses suggestions; on immediately generates for an
eligible idle session with conversation text.

### 11. Debug mode toasts

1. Run `/suggest debug on`; verify the toast `Ghost debug: on`.
2. Trigger a normal turn and wait for a ghost. Verify toasts are shown for the
   generation outcome (for example `ok ...`) and for display changes such as
   `shown`.
3. Type into the composer and verify a `hidden` display toast is shown.
4. Run `/suggest debug off`; verify the toast `Ghost debug: off`.
5. Trigger another turn and verify no debug toasts appear, while warning toasts
   for real errors would still appear.

Expected: debug toggles the extra outcome/display toasts, not normal warnings or
the `/suggest log` data. Screenshot at least one generation toast and one display
toast.

### 12. Diagnostics and usage counts

1. Run `/suggest log` and verify the dialog/dialog title is `Ghost — diagnostics`.
2. Check it contains the state line (`suggestions ...`, `debug ...`, `model
   ...`), `fallbacks`, `Now`, `Accepted since the plugin loaded`, `Display
   changes`, and `Generations`.
3. Close the dialog, accept a visible suggestion, and run `/suggest log` again.
4. Verify the model's usage line shows one shown and one accepted suggestion
   (for example `1/1 accepted (100%)`), and the generation entry includes the
   model, outcome, length, and reached-stage timings.
5. Trigger typing to hide and restore the ghost, then reopen the log. Verify the
   display history distinguishes `shown`/`hidden` and includes the reason.

Expected: log is available regardless of debug mode, shows current live state and
bounded history, and counts shown once per suggestion and accepted once.

### 13. Model override, clear, and invalid command

1. Run `/suggest model simulation/gpt-sim-model` (replace with a model available
   in the test environment). Verify the toast displays the selected model, the
   current ghost clears, and the next turn uses that model.
2. If the model supports variants, run `/suggest model provider/model@low` and
   verify the log/model label keeps the variant.
3. Run `/suggest model clear`; verify the toast falls back to the configured
   `model` or `OpenCode small default`.
4. Run `/suggest bogus`; verify a warning lists the accepted `/suggest` command
   forms and does not change the model or enabled state.

Expected: valid overrides persist and take effect on the next turn; clear falls
back to configured/default selection; invalid arguments are rejected with the
usage warning.

### 14. Model check (`/suggest doctor`)

1. Provide a response for the minimal probe (`Reply with OK.` or equivalent
   deterministic probe response), then run `/suggest doctor`.
2. Verify the toast `Checking suggestion models...` appears, then the dialog
   `Ghost — model check` shows the primary and any configured fallback models
   with `ok`, latency, or a failure reason.
3. Verify the dialog states that no conversation transcript is sent.
4. In a `disabledPaths` directory, run `/suggest doctor` again; verify it
   reports `Suggestions are disabled for this directory.` without probing.

Expected: doctor probes without sending conversation text, reports each model,
and refuses disabled directories.

### 15. Reset retry state

1. After a suggestion exists or a model has been tried, run `/suggest reset`.
2. Verify the toast `Suggestion retry state reset` and that the retained ghost
   is cleared.
3. Start another turn and verify the normal model can generate again without
   stale cooldown or missing-model state.

Expected: reset clears in-memory cooldowns, missing-model memory, and the
catalog cache without changing the configured model.

### 16. Model failure warning and recovery

1. Complete one normal turn and get a ghost.
2. On the next turn, make the suggestion provider disconnect or return a
   provider error (a mock provider can drop the response).
3. Verify a warning toast names the failure or tells you to configure a
   supported model, no ghost appears, and the app/composer remains usable.
4. Run `/suggest model simulation/gpt-sim-model` (or another valid model), then
   run another turn with a valid suggestion reply.

Expected: the error is bounded and shown once for the warning cycle; after fixing
the model, the next turn produces a ghost normally.

### 17. Disabled paths

1. In an isolated run, configure `disabledPaths` to the active project directory
   (or a `~/...` or symlinked alias of it) and restart.
2. Submit a prompt and let the turn finish; wait past the debounce.
3. Verify no suggestion request is sent and no ghost appears.
4. Run `/suggest doctor`; verify the disabled-directory message.
5. Repeat in a sibling directory outside the disabled path and verify a ghost
   still appears there.
6. On Desktop, if path resolution fails (missing server RPC or error), verify
   generation stays blocked and a resolution warning appears instead of failing
   open.

Expected: canonical/symlinked/`~/...` disabled directories and descendants fail
closed, resolution failures fail closed, and a sibling with a similar prefix is
unaffected.

### 18. Persistence across restart

1. In one isolated profile, run `/suggest debug on`, then `/suggest` to turn
   suggestions off, and optionally set `/suggest model provider/model`.
2. Restart the OpenCode server or application while keeping the same isolated
   data/profile directories.
3. Trigger a new turn. Verify suggestions are still off: no ghost and no model
   request.
4. Run `/suggest` to turn suggestions on and verify the current state/log shows
   debug still on and the model override still present.
5. Start a fresh isolated profile and verify defaults return.

Expected: enabled, debug, and runtime model override persist in the same
profile; temporary diagnostics, cooldowns, usage counts, and suggestions reset.


### 19. Compaction recovery

1. Complete a turn and wait for a ghost.
2. Trigger session compaction (auto-compaction or a provider/test setup that
   emits `session.compaction.started` then `session.compaction.ended`).
3. Verify the ghost clears while compaction is running.
4. After compaction finishes, verify the suggestion is regenerated for the
   same turn without a duplicate request.
5. Repeat with a setup that emits `session.compaction.started` followed by
   `session.compaction.failed`; verify the suggestion is regenerated too.

Expected: compaction clears the old ghost, then `session.compaction.ended` or
`session.compaction.failed` recovers once; failed or interrupted executions and
idle status events do not schedule extra generations.

### 20. Teardown

1. With a ghost visible, disable suggestions with `/suggest` and verify the
   ghost clears.
2. Close the TUI session or Desktop window/application and exit cleanly.
3. Reopen the same isolated profile and verify no stale ghost, toast, or error
   appears before a new turn.
4. Check that no Ghost process or background probe remains and remove temporary
   profiles unless evidence is being kept.

Expected: unload/disable clears owned UI state and leaves no leftovers.
