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
| 12-20 19:10 | Orchestrator | Protocol order of checks on the device | First draft checked the signature before the offline mode. A phone that is off cannot check anything, so offline now answers 503 first. |
| 12-20 19:11 | Claude Code session (Lane A) | Config, code generator, stores, POST /bookings, GET /:code, timeline endpoint, tests. Done in 8 minutes, 121 tests green on my own re-run. | It caught a leak the brief missed: the request log prints the URL, and the URL of GET /:code is the code. It added URL redaction. It also flagged two gaps in my contract, both fixed by the orchestrator after review: the timeline mixed epoch numbers with ISO times, and the config accepted TICK_MS=0 and CLAIM_BATCH=0, which would stop delivery. It went past the brief in one place (writes work on a copy of the state and are swapped in only after the file is saved); kept, because a failed save then changes nothing. |
| 12-20 19:11 | Codex CLI (Lane B) | Guest device simulator and its tests. Done in under 3 minutes, 13 tests green on my own re-run. | Logged errors under the key `error`, which the logger (pino) prints as an empty object; it only expands `err`. Found in review, fixed by the orchestrator. Code lines were very long; a formatter pass is planned for the whole repo. |
| 12-20 19:39 | Ahmed (review of the core diff) | Read the diff and the 7 points where the build left the plan | Overruled the AI on one: guests were compared exactly, so `Ana@x.com` against `ana@x.com` gave a 409. Emails now match ignoring case. Also asked to keep the 415 status instead of folding it into 400, and to write down why an offline device answers before the signature check. |
