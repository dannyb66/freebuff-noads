# Claude Code `/loop` and Freebuff: research, options, and implementation plan

**Status: parked.** This is research and a possible design only. It is not implemented and not planned for the current version.

Checked on December 31, 2026 against the installed Freebuff `0.2.40` binary, the `0.2.39` npm launcher, and the `CodebuffAI/freebuff` source on GitHub (`main`).

## 1. What Claude Code `/loop` does

`/loop` is a bundled Claude Code skill over an in-session cron scheduler (`CronCreate`, `CronList`, `CronDelete`).

| What you give | Example | Result |
|---|---|---|
| Interval and prompt | `/loop 5m check the deploy` | The prompt runs on a fixed schedule. |
| Prompt only | `/loop check the deploy` | Claude picks the next delay (1 minute to 1 hour). |
| Interval only, or nothing | `/loop` | A built-in maintenance prompt runs, or your `loop.md` if it exists. |

Key behavior:

- Units are `s`, `m`, `h`, `d`. The shortest interval is 1 minute.
- Tasks fire between turns, while the session is open and idle. If Claude is busy, a due task waits for the turn to end. Missed runs do not catch up.
- A session can hold up to 50 tasks. Recurring tasks expire after 30 days. Recurring runs can start late (jitter).
- `CLAUDE_CODE_DISABLE_CRON=1` turns the scheduler off.
- `/goal` is the condition-driven sibling: after each turn, a checker model decides if the goal is met.

Sources: [Run prompts on a schedule](https://code.claude.com/docs/en/scheduled-tasks), [Commands](https://code.claude.com/docs/en/commands), [Keep Claude working toward a goal](https://code.claude.com/docs/en/goal). Local Claude Code version: 2.1.358.

## 2. What Freebuff has today

- **CLI is interactive only.** `freebuff --help` lists `login`, `doctor`, `/import`, `--continue [id]`, `--cwd`, `--trust-agents`, `-v`, `-h`. There is no prompt flag and no headless mode. Local checks on `0.2.40`:
  - `freebuff --print --prompt "hi"` → `error: unknown option '--print'`
  - `freebuff --prompt "hi"` → `error: unknown option '--prompt'`
  - `freebuff --loop 5m hi` → `error: unknown option '--loop'`
- **No `/loop`, `/mission`, or `/goal`** in the slash command list. `/queue` queues messages and can edit, reorder, or delete them; it has no timer.
- **Message queue exists.** `use-message-queue.ts` runs queued user messages one at a time when the session is idle.
- **Mid-turn submits are steered, not queued.** `commands/router.ts` turns plain text submitted during a running turn into a steering message for the active run (when no queue entries exist). Slash commands submitted while busy go to the queue instead.
- **Background wakes exist, but are gated.** A finished `run_terminal_command` with `process_type: BACKGROUND` can wake the agent with an automatic event turn. It requires the server session flag `backgroundWakes === true` (`freebuffBackgroundWakes()`), is limited to 30 event turns per hour (`WAKE_TURNS_PER_HOUR`), and relies on the model starting the next background command. It is not a general scheduler.
- **Skills are prompt-only.** Loaded from `~/.agents/skills/` and `<project>/.agents/skills/`, then exposed as `/skill:<name>`. They cannot time themselves.
- **Preload guard exists.** `cli/src/utils/preload-guard.ts` detects a foreign Bun preload by scanning `process.execArgv` and `require.cache`, reports it on stderr, and continues (`REFUSE_FOREIGN_PRELOAD = false`). The guard is a speed bump: it runs after the preload has already executed. The existing `freebuff-noads` preload removes itself from `execArgv` and `require.cache`, so no warning appears.
- **Headless PR #1871** (`--print --prompt`) was closed unmerged on December 13, 2026. Issue #947 asks for headless mode.

## 3. Feasible seam found by reverse-engineering

The wrapper already runs code inside the Freebuff process through `BUN_OPTIONS=--preload=<preload.cjs>`. Two facts in the Freebuff source and two local probes show that the wrapper can drive a loop today.

### 3.1 Input can be injected through `process.stdin`

Freebuff renders its TUI with OpenTUI (`@opentui/core@0.3.4`). The renderer attaches a `data` listener to `process.stdin` after it puts the terminal in raw mode (`renderer.stdin.on("data", this.stdinListener)` in `setupTerminal`). Keypresses and bracketed-paste sequences from that stream are parsed into `KeyEvent`/`PasteEvent` objects.

A preload can wait until `process.stdin.isRaw === true` and `process.stdin.listenerCount('data') > 0`, pause briefly, then call:

```js
process.stdin.emit('data', Buffer.from('\x1b[200~' + prompt + '\x1b[201~')); // bracketed paste
// ~400 ms later:
process.stdin.emit('data', Buffer.from('\r')); // Enter
```

Local probes on Freebuff `0.2.40` in a real PTY:

- A preload that emitted a bracketed paste put the text into the live composer. Screen capture showed `inject probe hello▍` in the input box.
- The same preload then emitted `\r` after a bracketed paste of `/help`. Freebuff opened the Keyboard shortcuts screen and cleared the input. Enter submission works. `/help` is a local command, so no model call or session admission happened.

This works without a pseudo-terminal library: it is a plain JS stream event inside the same process, on macOS and Linux. Windows is unverified.

### 3.2 Idle state is visible in the transcript file

Freebuff saves the active chat to:

```text
<configDir>/projects/<basename(projectRoot)>/chats/<chatId>/chat-messages.json
```

- `configDir` is `FREEBUFF_CONFIG_DIR` if set, else `~/.config/manicode` (with a development suffix if a non-prod environment is set).
- `projectRoot` is the working directory Freebuff was started in (or `--cwd`).
- Messages are saved about every 5 seconds during a run, and at turn completion.
- Each message has `variant: "user"` or `"ai"`. A finished AI message has `isComplete: true`; the streaming AI message does not. A completed turn therefore ends with an AI message that has `isComplete: true`. A fresh chat has no file yet.

So the loop controller can tell when the session is idle and when the injected turn has finished, without reading screen text or Freebuff internals.

### 3.3 Transcript path and state machine caveats

- `getMostRecentChatDir()` ranks chat folders by the newest `run-state.json` or `chat-messages.json`, not by directory name. The controller should do the same and re-check the newest chat folder on each cycle, so `/new` or `/history` does not break the loop.
- After injecting, the transcript may not update for a few seconds. Keep an "injected, waiting for start" state: record the baseline (chat dir, message count or last user message id). Treat the turn as started when a new user message appears, and as done when the newest message is an AI message with `isComplete: true`.
- Chat messages can be edited or restored; `isComplete` is optional. If it is missing or the format changes, the loop should stop injecting and record a trace line instead of guessing.

## 4. Options for the wrapper

| Option | Feasible now? | Notes |
|---|---|---|
| A. Wrapper `loop` subcommand using preload input injection and transcript idle wait | Yes | Works with `0.2.40`. No new runtime dependency. Keeps the TUI and ad filter in one process. |
| B. Upstream `/loop` or headless mode | No | Cleanest long-term path. Needs Freebuff work. |
| C. Skill over background wakes | Partly | Needs server `backgroundWakes` flag, 30 turns/hour, and model cooperation to start the next background command. Good as an optional upstream feature, not a reliable wrapper loop. |
| D. External PTY driver (`expect`-style) | Yes, fragile | Screen-text and timing dependent; needs a PTY helper. Rejected. |

### Recommended: Option A

Keep the normal wrapper behavior unchanged. Add an explicit `freebuff-noads loop` subcommand (experimental). The launcher passes a small config file to the same preload, which injects each prompt when the chat is idle.

## 5. Implementation plan

### 5.1 CLI surface

```text
freebuff-noads loop [loop options] <interval> <prompt...>
```

- `interval`: `<number><unit>`, units `s`, `m`, `h`, `d`. Minimum 60 seconds, same as Claude Code. Seconds round up to the next whole minute (or accept any value >= 60 s; document the choice). Reject malformed or too-small values with exit code 2.
- `prompt`: all remaining arguments joined with spaces, or `--prompt-file <path>` for multi-line prompts. (Optional in v1; the literal form is the core.)
- `--max-runs <n>`: stop scheduling after `n` runs (default: unlimited until Freebuff exits).
- `--first-delay <duration>`: extra delay after the TUI is ready before the first prompt (default ~3 s).
- Forward `--cwd <dir>` and `--continue [id]` to Freebuff. Reject other Freebuff flags for now, or pass them through and document the order.
- Later (optional): bare `loop <interval>` reads `.agents/loop.md` or `loop.md`; self-paced mode reads a marker from the reply. Not needed for v1.

### 5.2 Files

- `lib/loop.js` (new)
  - `parseInterval(text)` → milliseconds (min 60,000).
  - `parseLoopArgs(argv)` → `{ intervalMs, prompt, maxRuns, firstDelayMs, freebuffArgs }`.
  - `buildLoopConfig(...)` → `{ intervalMs, prompt, maxRuns, firstDelayMs, projectRoot, configDir }`.
  - `runLoop(argv, options)`: parse, write a `0600` JSON config file in a temp dir, set `FREEBUFF_NOADS_LOOP_CONFIG=<path>`, and call the existing launcher `run(freebuffArgs, env, options)` so signal handling, preload setup, Windows quoting, and exit codes stay in one place. Delete the config file in `finally`.
- `lib/loop.cjs` (new; CommonJS, required by `preload.cjs`)
  - Pure helpers for tests: `isIdleMessages(messages)`, `findLatestChatDir(projectDataDir)`, `turnStartedSince(baseline, messages)`, `turnCompletedSince(baseline, messages)`, `buildPasteChunk(text)`, `buildLoopState`/poll logic with injectable `fs`, `stdin`, timers.
  - Runtime controller: gate on Freebuff executable + `FREEBUFF_NOADS_LOOP_CONFIG`; read and delete the env var and config file reference; never print to the terminal; optional JSONL trace to `FREEBUFF_NOADS_TRACE` (type `loop`) or a separate `FREEBUFF_NOADS_LOOP_TRACE`.
  - Sequence:
    1. If `process.stdin.isTTY` is not true, exit the loop silently (the wrapper fails earlier when it cannot inherit a terminal? check; add a clear error in `lib/loop.js` when stdin is not a TTY).
    2. Poll every 250 ms until `process.stdin.isRaw === true && process.stdin.listenerCount('data') > 0` (renderer attached). Time out after 60 s; log and stop.
    3. Wait `firstDelayMs` for the first frame, auth check, and composer focus.
    4. Repeat until process exit or `maxRuns`:
       - Wait until the newest chat transcript is idle: no chat file yet, or its last message is an AI message with `isComplete: true`. Re-read every 2 s; wait if the last message is a user message or an incomplete AI message.
       - Snapshot baseline: newest chat dir + message count + last user message id.
       - Inject: `stdin.emit('data', Buffer.from('\x1b[200~' + prompt + '\x1b[201~'))`, then after 400 ms `stdin.emit('data', Buffer.from('\r'))`.
       - Wait for the injected turn: poll the transcript until a new message appears (started, timeout 30 s) and then until the last message is an AI message with `isComplete: true` (no timeout while the run is active; stop if Freebuff exits). If not started in 30 s, log and retry once, then pause scheduling.
       - Increment run count. If `maxRuns` is reached, stop scheduling and leave the TUI open.
       - Sleep `intervalMs`, then repeat.
  - The preload must not inject while the user is typing. Document that loop mode owns the composer; the user should not type during the loop. Also skip injection if Freebuff is on a non-chat screen (login, project picker, ask-user): detect only via transcript waiting; an injected prompt will not start a run in those states and the 30 s retry/pause guard will catch it.
- `lib/preload.cjs`
  - After ad-filter activation, require `./loop.cjs` and call `startLoopIfConfigured()` when enabled. Keep the single activation gate; loop is off unless `FREEBUFF_NOADS_LOOP_CONFIG` is set. Clear the loop env var in `cleanupPreloadState` so child processes never inherit it.
- `lib/launcher.js`
  - `preparePreload` currently copies only `preload.cjs` when the install path has spaces. Copy `loop.cjs` too (or copy the whole required set) and update tests.
- `README.md`
  - Replace the "no loop" section with loop usage, behavior, limits, and the terms warning.
- `docs/claude-code-loop.md`
  - This document: research, seam proof, and plan.

### 5.3 Behavior details and limits

- Fixed interval, sequential runs: after a run finishes, wait the interval, then start the next. If a run takes longer than the interval, the next run starts after it finishes. This matches Claude's "due task waits, missed runs do not catch up".
- If the user sends a manual message, the user message appears in the transcript; the loop waits until that turn completes before injecting the next prompt.
- If the user opens `/new` or resumes another chat, the newest chat folder changes; the loop follows the newest folder on the next cycle.
- If the user exits Freebuff, the loop stops with the process. `--max-runs` adds a bounded stop.
- Loop mode does not add jitter or a 30-day expiry; it runs only while this Freebuff process is open, so expiry is unnecessary.
- Token use and session admission stay under Freebuff's normal rules: every loop prompt is a normal user turn and spends the same free-session allowance. The wrapper does not bypass limits.
- Ad hiding stays active because the loop uses the same preload process.

### 5.4 Tests

Offline unit tests (no Freebuff needed):

- Interval parsing: `30s`/`59s` rejected, `60s`/`1m`/`2h`/`1d` accepted, bad units and overflow rejected.
- Arg parsing: interval + prompt, `--max-runs`, `--prompt-file`, `--cwd`/`--continue` forwarding, missing prompt, unknown flags.
- Config file creation, env var, cleanup, and `cleanupPreloadState` removing `FREEBUFF_NOADS_LOOP_CONFIG`.
- Transcript helpers with sample `chat-messages.json` shapes: fresh chat, active AI message without `isComplete`, completed AI message, user-only, malformed JSON, missing file.
- Injection sequence with a fake stdin `EventEmitter` and fake timers: waits for raw mode + data listener, emits bracketed paste, emits `\r` 400 ms later, respects `maxRuns`, stops when not Freebuff.
- `preparePreload` copies both `preload.cjs` and `loop.cjs` when the path has spaces.

Optional live smoke (manual, spends one real Freebuff turn): run `freebuff-noads loop 1m "Reply with the single word pong" --max-runs 1` in a test project, confirm two user messages max and the trace lines. Do not add it to `npm run check` because it needs login and quota.

### 5.5 Rollout

1. Add `lib/loop.js`, `lib/loop.cjs`, preload/launcher changes and tests. Keep the default `freebuff-noads` path identical.
2. Run `npm run check` and `npm run pack:check`.
3. Manual live check in a non-critical project.
4. Mark `loop` experimental in README. If Freebuff later adds upstream `/loop` or headless mode, keep the CLI shape and delegate to it.

## 6. Risks and terms

- Freebuff's preload guard exists specifically to detect injected preloads; `freebuff-noads` already removes its preload from `execArgv` and `require.cache` so the guard does not report it. Input injection is one step further inside Freebuff's UI. Both may conflict with Freebuff's Terms of Service (see README Limits and terms: free access only through "normal interfaces and intended functionality", no wrappers or scripts, and a human must start each session). Automated loops likely conflict with these terms and can lead to account suspension or termination. This is not legal advice. Check the terms before using or sharing this.
- Fragility: injection depends on OpenTUI continuing to read keys from `process.stdin` and on composer paste/Enter handling. A Freebuff update can break it; the `loop` command should stay optional and easy to remove. The preload-guard is another possible break.
- Transcript format: idle detection depends on `chat-messages.json` and the `isComplete` field. If the format changes, the loop must fail closed (stop injecting) rather than send duplicate prompts.
- Not a true in-session scheduler: the loop lives in the wrapper process. If Freebuff crashes or is closed, the loop stops. That is acceptable for a foreground CLI loop.
- Windows: stdin stream injection may work, but it is unverified. macOS and Linux are the supported targets.

## 7. Recommendation

Implement Option A as an experimental `freebuff-noads loop` subcommand. The seam is proven on Freebuff `0.2.40`: the preload can inject prompts into the composer, submit them, and read idle state from the transcript. Keep the normal wrapper unchanged, keep upstream `/loop`/headless as the long-term clean path, and state the terms risk clearly before shipping.
