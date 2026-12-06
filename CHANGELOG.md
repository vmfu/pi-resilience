# Changelog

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
