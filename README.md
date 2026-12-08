# pi-resilience

Crash recovery and error feedback for [pi](https://pi.dev) coding-agent sessions: survive a crash, reopen the same session, and hand every error — fatal or not — to the agent as a task.

## What it does

- **Prevent.** An unhandled rejection that originates in a local extension never takes pi down: it is logged to `extension-errors.log` and fed to the agent. Anything else keeps pi's own handling.
- **Recover.** `bin/pi-supervised.mjs` runs pi through your launcher and, after a crash (exit code 1 plus a fresh record in `crashes.json`), reopens the crashed session with `pi --session <file>` (fallback `pi --continue`) in the same terminal — at most 3 restarts per 10 minutes, never on a clean exit or a config error. `bin/pi-loadcheck.mjs` captures the startup "Extension issues" in a separate process, so nothing is loaded twice.
- **Learn.** At session start the crash record, suppressed errors and load issues are sent to the agent as a message that starts a turn: *find the root cause, fix it, report*. A turn that dies from a provider error is resumed in time: a 429 usage limit at the reset time it names (printed in UTC+8 by Z.ai), transient errors with backoff (1, 3, 8, 15 min); never auth or bad-request errors. Feeds are deduplicated (10 min) and rate limited (one triggered turn per 2 min); the rest is delivered into the context at the end of the current turn.
- **Resume.** A turn killed by a provider error is resumed automatically: a 429 usage limit at the reset time it names, transient errors and DNS outages with backoff. While a goal owns the loop resilience yields to pi-goal and stands guard, waking a goal that has not moved with `/goal resume`.
- **Reload.** The `reload` tool lets the agent request a reload of extensions; it happens after the agent settles, and the voice extension finishes the answer first.
- **Remind.** Dated reminders (`reminders.json`, `/resilience remind <date> <text>`) are shown once at session start when due.
- **Review once.** Before a goal closes, the `critic` subagent reviews the plan and its evidence table under a hard tool budget; `goal_complete` stays blocked until it records `ok` for the current plan state, and a repeated finding asks the operator through `goal_wait`.
- **Steering gates.** In a project with a steering root, `git commit` runs `steering_check` first and an error list blocks the commit (exceptions are declared, never silent); `goal_complete` also needs a clean steering check recorded by the critic. Zero model calls. Switch: `/resilience steering on|off`.

## Install

As a pi package (once published to npm):

```
pi install npm:pi-resilience
```

From a checkout: `pi install /path/to/pi-resilience`. Requires pi 1.7.0 or newer (tested) and Node 22. Type-checks against `@earendil-works/pi-coding-agent` as a peer.

## Commands

| Command | Effect |
|---|---|
| `/crashes` | Last crash records pi kept, plus the resilience state |
| `/resilience` | The same state |
| `/resilience resume` | The scheduled continuation, if any |
| `/resilience resume cancel` | Cancel it |
| `/resilience crash-test` | Crash pi on purpose in 3 s to exercise the supervisor and the crash feed |
| `/resilience watch` | The watches: every source, deadline and state; `/resilience watch cancel <id>` cancels one |

## Watches

Work that outlives the turn — a detached dump, trainer or A/B chain — is launched with a liveness contract, registered by the agent with the `watch` tool: `add --log <path> --grep <regex>` (or `--file <path>`, or `--pid <n>`), `until` (ISO, `HH:MM` or `+90m`; required), `message` (what to do when woken), `stall` (minutes the log may stay unchanged, default 30), `kill` (opt-in: terminate the PID at the deadline). A poller reads the registry (`watches.json`, scoped by session id) every 30 seconds and spends no model calls; a marker line, a marker file, the exit of the PID, the stall or the deadline wakes the registering session once, in a turn that starts with the facts (last line, bytes since registration, minutes silent, PID alive) and the registered instruction. While the agent runs the wake queues as a follow-up; after a crash and reopen the registry is read again and the watch is armed. The harness never terminates what did not declare itself dead: only a watch with `kill` acts, at its own deadline. `watch list`, `watch cancel <id>`, `watch extend <id> --until <time>`.

Three things ride on the same contract. **The gate**: a `bash` command that launches a process outliving the call (`start`, `start /b`, `Start-Process`, `Start-Job`, `nohup`, `setsid`, a trailing `&` that is not `&&`, `schtasks /create`, `wmic process call create`, the node option `detached: true`) is blocked while the session has no armed watch; the exception is the tag `[watch-allow: reason]`; `/resilience watch-gate on|off`. **Silence**: a tool call with no update for 60 minutes (`PI_SILENCE_MINUTES`) is reported once and never interrupted. **`bg_wait`**: the armed watches are background work of the session, so a wait inside a turn and the wake between turns watch the same thing.

## Optional supervisor

The extension alone covers prevention and learning. Recovery needs the supervisor as the parent of pi, started instead of pi:

Windows (`pi.cmd`): set your environment, then

```
"%LOCALAPPDATA%\pi-node\current\node.exe" "C:\path\to\pi-resilience\bin\pi-supervised.mjs" %*
```

POSIX (`pi`):

```sh
exec node /path/to/pi-resilience/bin/pi-supervised.mjs "$@"
```

Environment: `PI_LAUNCHER` (default `<agent-dir>/bin/pi.cmd`, pi's managed launcher), `PI_SUPERVISOR_MAX` (default 3), `PI_SUPERVISOR_PAUSE` (seconds, default 3), `PI_CODING_AGENT_DIR`. Log: `<agent-dir>/supervisor.log`. Self-test of the decision logic: `node bin/pi-supervised.mjs --selftest`.

## Files, all in the agent directory

`crashes.json` (written by pi), `resilience.json` (state: fed crashes, pending resume), `extension-errors.log`, `load-issues.json`, `supervisor.log`.

## Limits

- The supervisor only applies to pi started through it; `/reload` does not add it.
- Handler errors of third-party extensions that are shown only as notifications cannot be intercepted; extensions are encouraged to report their own failures with `pi.sendMessage`.
- Load issues cover load failures; shortcut conflicts and deprecation notices shown by the TUI are not included.
- A crashed pi core is reopened and reported, not fixed.

## License

MIT

## Development

Type-check with the package's own config: `npm install && npx tsc -p tsconfig.json`. The devDependencies pin the exact types pi 1.7.0 ships (`typebox`, `@types/node`, `@earendil-works/pi-coding-agent`), so a language server reports no phantom module errors; bump them together with pi.
