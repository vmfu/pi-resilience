# Changelog

## 0.3.8 - 2026-12-12

- `parseCritic`: a line `FINDING|none|…` or `FINDING|ok|…` is the reviewer saying nothing remains - a note, not a finding. The live case of 2026-12-12: a delta review opened with `FINDING|none|both previous findings verified fixed` and closed with `VERDICT|ok`; the parser turned it into not_ok, streak 2, and the completion gate stayed shut. The follow-up task and the critic's protocol now say: when nothing remains, write no FINDING line at all.

## 0.3.7 - 2026-12-12

- A plan named by a relative path in the objective (`Execute the plan _ru_draft/…/PLAN.md`) resolves against the session's directory when the file is there, so the plan's text is part of the critic stamp again; before, such a goal's stamp covered only the objective and HEAD, and an uncommitted plan edit was invisible to the gate (119 assertions).

## 0.3.6 - 2026-12-12

- The critic gate names what moved: the verdict records the HEAD it was given for, and a stale verdict's reason says which HEAD it was for and which the repository is at now, with the order - commit first, the critic in a call of its own, then goal_complete. The live case of 2026-12-12: a commit and the critic in one codemode call, one second apart - the critic's stamp was taken before the commit landed, its ok two minutes later was stale, and the gate said only "the plan or the repository changed".
- The critic tool re-reads the state after the review: when HEAD or the plan moved during it, the result opens with that fact and both HEADs, and the log records it (118 assertions).

## 0.3.5 - 2026-12-12

- Session-scoped timers end at `session_shutdown`: the goal guard and the resume of the old extension instance are cancelled on /reload, a session switch and a fork; the new instance re-arms both from the persisted state, as before. The live crash of 2026-12-11 23:47Z: a guard left behind by the pre-reload instance fired, its callback read `sessionManager` of a stale ctx, the runner threw inside a setTimeout callback and pi crashed (the supervisor reopened the session). Belt and braces: a timer that still fires reads the branch through a guard, logs and stops instead of rescheduling.
- Tests: the stale-context case (a timer fires on a context the runner has invalidated) and the shutdown case (`session_shutdown` cancels the armed timers) in `goal-guard.test.mjs`; without the fix the test process dies with the production error.

## 0.3.4 - 2026-12-08

- The grep matches only what the log gained after the registration (`sizeAtAdd` slices the tail): a marker left by an earlier run of the chain no longer fires the watch on its first tick — the live case of 2026-12-08, two stale wakes on an old `W25_FAIL` line. A file rewritten smaller than at registration is read as all new.
- A cancel or an extension that lands in the registry while a tick evaluates is no longer overwritten: the tick applies its firings to a fresh read and only to the watches still armed there (a cancelled watch never fires; a deadline extended past the moment does not fire).
- The wake's stamp carries the local time next to UTC; `watch add` names the other armed watches on the same source. Cancels and extensions are stamped in the registry and logged, so the order of events is provable afterwards; the event fact says the match is in the lines written after the registration, with the new byte count.

## 0.3.3 - 2026-12-08

- Tests: the launch forms `Start-Job`, `setsid` and `wmic process call create` have cases; two watches firing in one poll tick wake once (the join); the `watch` tool's refusals (no until, a past until, no message, a log without grep or pid) and a complete registration through the registered handler (goal-guard). README lists every launch form.

## 0.3.2 - 2026-12-08

- The launch gate recognises the node spawn option in its option form only (`detached: true`); the bare word - as in a commit message about chains that outlive the turn - is not a launch (it blocked the first W3 commit).

## 0.3.1 - 2026-12-08

- The gate on detached launches: a `bash` command that starts a process outliving the call (`start`, `start /b`, `Start-Process`, `Start-Job`, `nohup`, `setsid`, a trailing `&`, `schtasks /create`, `wmic process call create`, `detached`) needs an armed watch of this session, or the tag `[watch-allow: reason]`; a pre-launch check that touches no running process. `/resilience watch-gate on|off`.
- Silence inside a turn: a tool call with no update for `SILENT_MINUTES` (default 60; `PI_SILENCE_MINUTES`) is reported once - to the log, to the UI and queued for the next turn - and never interrupted: a long legitimate job must not be cut.
- One watch, two consumers: the armed watches are registered as background work in the pi-subagents registry (created in its documented shape when absent), so `bg_wait` inside a turn waits on the same watch that wakes the session between turns; `reconcile` ticks.
- End to end in a real headless session (pi-setup `scripts/watch-e2e.mjs`, 4 model requests): the provider listed, a detached launch blocked, a marker written by a detached process waking a turn 0.4 s later (the model read the log and cancelled the watch itself), a 75 s call reported silent at the threshold and run to its end. watch.test.mjs 41 assertions, goal-guard 104.

## 0.3.0 - 2026-12-08

- Watches: liveness contracts for work that outlives the turn. The `watch` tool registers a detached chain's sources (a marker regex in a log, a marker file, a PID), its required deadline (`until`) and its stall (`--stall`, default 30 minutes); a poller (30 s, zero model calls) wakes the registering session once, with the facts (last line, bytes since registration, minutes silent, PID alive), through `sendMessage` with `triggerTurn` — queued as a follow-up while the agent runs, re-armed after a crash and reopen because the registry (`watches.json`) is read every tick and scoped by session id. `watch list|cancel|extend`, `/resilience watch [list|cancel <id>]`. `kill` is opt-in per watch at the deadline: the harness never terminates what did not declare itself dead. 28 assertions on five real sources.

## 0.2.12 - 2026-12-08

- Usage hint service: the report's `capturedAt` is the time the report is made, not the time the error was seen — pi-goal accepts a hint only when `capturedAt` is at or after its query began (its `usage-reset.ts`), so every hint of the 2026-12-08 outage was rejected as stale and pi-goal fell back to 15-minute polling (twelve continuations in three hours, each preceded by "usage hint served" in resilience.log). The error's own time goes to the report notes. The test replays pi-goal's acceptance rules; 98 assertions.

## 0.2.11 - 2026-12-08

Prompt diet, duplicate rules: every `promptGuidelines` bullet that repeated a section or the work system removed (one rule, one home) — the critic gate rule lives in the work system and the tool description; the reload rule in the work system.

## 0.2.10 - 2026-12-08

Prompt diet (fixed per-request overhead of the harness, measured by pi-setup scripts/prompt-size.mjs): `critic` and `reload` descriptions to two sentences.

## 0.2.9 - 2026-12-07

- Usage hint service on the public bus (`usage:query:v1`, `usage:capabilities:v1`): pi-goal reads a reset hint only from there and otherwise polls every 15 minutes — seen live as ten continuation attempts before a reset; resilience answers for zai with the reset time the error printed (UTC+8), one bucket keyed to the current model. The scope (session object and id), unknown providers and foreign sessions are handled per the protocol.
- Critic budgets in the delegation: full review soft 10 / hard 20 with every tool blocked at the hard count (the prompt tells the critic it has 10 and must answer when tools are refused); follow-up soft 3 / hard 6 on `zai/glm-5.3-flash` (`criticRequest`, `CRITIC_FOLLOWUP_MODEL`). The follow-up task carries the previous run's held and not-checked lines as its memory (`critic-last.txt`).
- The three-in-a-row refusal applies only outside a goal: in goal mode autonomy wins and the critic keeps running.
- `classify` returns the raw `resetAt`; 97 assertions.

## 0.2.8 - 2026-12-07

- `critic` with `followUp: true`: a delta review after a not_ok — the previous findings against the current state, one sonic test, at most 5 tool calls (`followUpTask`); a not_ok answer ends with the rule for the agent (fix the class, not the instance; re-audit; follow up).
- The streak of consecutive not_ok verdicts is kept (`streak`); at three the tool refuses another run without `force: true` — `goal_wait` with the findings for the operator (`nextStreak`, `criticRefusal`, `CRITIC_STREAK_CAP`). The critic agent reads in batches, sweeps every task for the class of its first finding and enumerates what a wrong number should count.
- `test/goal-guard.test.mjs`: 87 assertions.

## 0.2.7 - 2026-12-07

- Critic budget: the `critic` tool takes `testResults` (the agent's latest test outputs) and attaches them to the task; the critic analyses them instead of re-running the suites 1:1, and designs one quick independent check of a central claim of its own (a "sonic test", under a minute, from a different angle) reported as `SONIC|claim|how|what it showed`; the critic agent allows one shell command up to three minutes. `criticTask` and `CRITIC_TEST_RULES` exported; 84 assertions.

## 0.2.6 - 2026-12-07

- Gates are heard: every block (commit gate, completion gate) and every critic verdict is announced over the event bus (`pi-voice/announce`) with a spoken summary — the violations named, the verdict and up to three findings, the steering record; the voice extension speaks them even when the narration of answers is off, verdicts in the critic's voice.
- Findings are filed: the critic's FINDING lines are appended as a dated draft under `## Drafts from the critic` in the plan repository's `docs/lessons.md`; the agent edits them into lessons.
- Commit gate reads every `git … commit` of a command with its own directory: one bash call that commits in two repositories is checked in the one with a steering root (before, the last `cd` before the first `git` decided, and the gate stayed silent). Found on the agent's own commit: two repositories in one command, no log line for the gated one.
- `test/goal-guard.test.mjs`: 81 assertions (announcements on the bus, the speech of gates and verdicts, the draft file, several commits in one command).

## 0.2.4 - 2026-12-07

- Commit gate reads the directory the way agents type it: the last `cd <dir>` before `git commit`, `git -C` with single or double quotes, and MSYS paths (`/f/Projects/x`) converted for node; before, `cd '<repo>' && git commit` slipped past the gate silently. `commitDirectory` exported; 71 assertions.
- Commit gate: a `bash` call that runs `git commit` in a directory with a steering root (`.pi/steering/` with markdown) first asks `steering_check` over the event bus (`pi-cartograph/steering-check`); errors block the call with the violation list and the two explicit ways out — an `allow` rule in the structure block or `[steering-allow: reason]` in the commit message (logged). Silent without a steering root; never blocks on its own failure; `git -C <dir>` honoured. Switch: `/resilience steering on|off`.
- Completion gate: `goal_complete` also needs the critic's verdict to carry a clean `steering_check` of the plan's repository and of the session's (recorded by the `critic` tool when it runs); a verdict recorded while the check was unavailable says so.
- `critic` runs steering_check itself (deterministic, no model call) and reports `STEERING|clean` or `STEERING|violations|...`; the critic agent gets `steering_check` in its tools.
- `test/goal-guard.test.mjs`: 66 assertions (pure gate decisions and wiring over a fake event bus).

## 0.2.3 - 2026-12-07

- The critic: one bounded review before a goal closes. `goal_complete` is blocked (through the `tool_call` event) until the `critic` tool has recorded `ok` for the current plan state — the stamp is the objective, the plan text and the repository head, so any change makes a verdict stale. The `critic` tool delegates to the `critic` subagent (glm-5.4 in a fresh context — the plan is metered by requests, so the cap on tool calls is the cost control, not the model; at most 20 tool calls, three short commands) with the plan, the objective, the recent commits and the agent's report; the answer is `FINDING|kind|what|fix` lines and `VERDICT|ok|not_ok`. A repeated finding makes the gate ask for `goal_wait` instead of another fix. Switch: `/resilience critic on|off`.
- `agents/critic.md`: the reviewer agent (read, grep, ls, bash; acceptance read-only).
- `test/goal-guard.test.mjs`: the gate without, with a stale, with a not_ok and with a fresh ok verdict; the switch; the answer protocol; the goal context; the wired `tool_call` handler.
## 0.2.2 - 2026-12-07

- Queued command: `<agent-dir>/queued-command.txt` is sent as the user's message after the agent settles — once; the file is removed after a successful send, so the agent can start a `/goal` for itself or the operator can leave a command.
- `test/goal-guard.test.mjs`: the queued command is sent once and the file is gone; a second settle sends nothing.
## 0.2.1 - 2026-12-07

- Periodic continuation without surrender: the attempt caps (4 for transient errors, 12 for a usage limit) are gone. After the backoff ladder (1, 3, 8, 15 minutes) the same period repeats until the connection returns (`PI_RESILIENCE_RETRY_MS`, default 15 minutes); a usage limit is retried every 20 minutes or at the reset time the provider names. The ladder and the step scale with the period, so tests run in seconds.
- The goal guard is periodic: a goal that stays in `waiting` or `usage_limited` after an error is woken with `/goal resume` at the steady period until its state changes; a wake that works ends the guard.
- `/resilience resume` and `/resilience` show the ladder, the steady period and the limit step.
- `test/goal-guard.test.mjs`: no surrender over seven failed turns; three periodic wakes of a waiting goal, then silence once it moves.
## 0.2.0 - 2026-12-07

- `reload` tool: self-service reload. The agent requests it; after the agent settles the extension sends `/resilience-reload` and pi reloads (`/resilience reload on|off` switches it). Every reload path sets the `pi.resilience.reloadPending` flag so the voice extension finishes the answer before the reload.
- Quota untangling: while a goal owns the loop (a `goal-state` entry with a status other than complete) resilience yields to pi-goal and stands guard; `PI_RESILIENCE_GUARD_MARGIN_MS` (30 minutes) past the earliest resume time it wakes a goal that has not moved with `/goal resume`. Scheduler delays are capped at the 32-bit timer maximum.
- DNS failures are transient (`getaddrinfo ENOTFOUND`, `EAI_AGAIN`, a bare «Connection error») and are resumed with backoff like other transient errors.
- Dated reminders: `reminders.json`, `/resilience remind <date> <text>`, shown once at session start when due.
- `test/goal-guard.test.mjs`: the source compiled on the fly and driven with a fake pi (resume decisions, the guard timer, the 429 reset hint).

## 0.1.0 - 2026-12-04

- Prevent: unhandled rejections from local extensions are suppressed, logged and fed to the agent; everything else keeps pi's handling.
- Recover: `bin/pi-supervised.mjs` reopens the crashed session (`pi --session <file>`, fallback `pi --continue`), bounded to 3 restarts per 10 minutes; `bin/pi-loadcheck.mjs` captures startup load issues in a separate process.
- Learn: crash records, suppressed errors and load issues are fed to the agent as a message that starts a turn; a turn that died from a provider error is resumed (429 usage limit at the named reset time, transient errors with backoff); dedupe and rate limits.
- Commands: `/crashes`, `/resilience`, `/resilience resume [cancel]`, `/resilience crash-test`.
