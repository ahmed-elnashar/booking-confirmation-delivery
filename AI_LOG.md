# AI log

Written while working, not after. It feeds the "AI LOG" section of the README.

## How the work is split

- **Orchestrator**: Claude Code (Fable 5.2). Plans, writes the contracts (`src/types.ts`,
  `docs/PROTOCOL.md`), writes the briefs, reviews every diff, runs the gates, commits.
- **Implementers**: separate Claude Code and Codex CLI sessions. One bounded task each. They get a
  written brief and no chat history. They never commit.
- **Review**: two-model debate review on every pull request (one model finds issues, a second one
  argues against them, the first makes the final call).
- **Ahmed**: decided the design before any code, reads every pull request before it merges.

## Entries

| When | Who | What | What was wrong / what changed |
|---|---|---|---|
| 12-20 19:04 | Orchestrator | Repo, tooling, shared types, signing helpers, protocol document | The plan did not say how the device gets the ack token. Fixed in the protocol: the server sends it inside the message and keeps a second, server-only secret for it. |
| 12-20 19:08 | Orchestrator | Delivery timeline endpoint contract | The plan would have shown the full delivery record to the booking caller, which includes the code. That breaks "not through the POST response" by one extra call. The contract now leaves the code out. |
