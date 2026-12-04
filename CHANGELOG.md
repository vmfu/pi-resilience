# Changelog

## 0.1.0 - 2026-12-04

- Prevent: unhandled rejections from local extensions are suppressed, logged and fed to the agent; everything else keeps pi's handling.
- Recover: `bin/pi-supervised.mjs` reopens the crashed session (`pi --session <file>`, fallback `pi --continue`), bounded to 3 restarts per 10 minutes; `bin/pi-loadcheck.mjs` captures startup load issues in a separate process.
- Learn: crash records, suppressed errors and load issues are fed to the agent as a message that starts a turn; a turn that died from a provider error is resumed (429 usage limit at the named reset time, transient errors with backoff); dedupe and rate limits.
- Commands: `/crashes`, `/resilience`, `/resilience resume [cancel]`, `/resilience crash-test`.
