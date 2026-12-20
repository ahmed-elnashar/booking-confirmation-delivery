# AI log

Written while working, not after. It feeds the "AI LOG" section of the README.

## How the work is split

- **Orchestrator**: Claude Code with Claude Fable 5.2. Plans, writes the contracts (`src/types.ts`,
  `docs/PROTOCOL.md`), writes the briefs, reviews every diff, runs the gates, commits.
- **Implementers**: separate sessions with one bounded task each. They get a written brief and no
  chat history. They never commit. Claude Code with Claude Opus 5.5 for the booking side (Lane A)
  and the delivery engine (Lane C), the Codex CLI for the guest simulator (Lane B). Later lanes:
  Opus for the checkpoint changes (Lane C2) and for health, metrics and the demo (Lane D), Claude
  Sonnet 5.5 for the guest simulator UI (Lane E).
- **Review**: two-model debate review on every pull request. Claude Opus 5.5 finds issues, Codex
  argues against them and may add its own, Opus makes the final call.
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
| 12-20 19:41 | Claude Code session (Lane C) | Dispatcher loop, backoff, signed send, POST /acks, reconnect fast path, end to end tests. Done in 13 minutes. | Its sandbox blocks listening on 127.0.0.1, so it could not run its own 10 end to end tests. It said so plainly, and checked the test logic another way (it swapped the sockets for in-process calls in a throwaway setup). I ran the real thing outside the sandbox: 198 tests, three runs in a row, all green. It found a real bug in the guest simulator from Lane B: a guest contact longer than 100 characters once URL-encoded got a 414 on every try, so that guest would never be delivered. Fixed by the orchestrator with a test. It also broke its own code on purpose in 7 ways to see if the tests notice; one change got through, so it added the missing test. |
| 12-20 19:40 | Debate review (Claude main, Codex debate) | Review of PR 1, round 1 | Two real findings, both confirmed by the second model and fixed: (1) the log redaction missed `/a2b34/` and a percent-encoded code, (2) the guest simulator read WEBHOOK_SECRET without the trim and fallback the server uses, so one shared env could give the two processes different keys. The Codex reviewer added a third: two server processes on one data file overwrite each other. True, and already a stated limit (one process), so it got a comment in the code and a NOT BUILT line, no lock. The review tool itself then failed: Codex labelled its finding with a category the tool does not know (`data_loss`), so nothing was posted. I read the findings from the tool's cache and ran the review again on the fixed head. |
| 12-20 19:43 | Ahmed (checkpoint decisions) | 9 decisions on PR 1 | Two changes to what the AI built: client errors keep their real status (400, 413, 415) in one JSON shape, and the guest check ignores case for names too, not only emails. |
| 12-20 19:48 | Debate review (Claude main, Codex debate) | Review of PR 1, round 2, posted on the PR | Verdict: ship. One more redaction gap, agreed by both models and fixed: a request sent in the absolute form (`GET http://host/a2b34`) reached the code route with the code still in the log. It also caught that the PR description still said names must match exactly, after the code had changed. Description fixed. Three rounds on the same 10-line function found three different holes: the idea was right from the first version, the edge cases were not. |
| 12-20 20:11 | Ahmed (checkpoint decisions on the delivery engine) | Read the engine and 7 design points | Three changes to what the AI built. (1) `tick()` gets its own running flag; the AI had argued that the atomic claim is enough, which is true for correctness, but a skipped tick is cheaper than a useless one. (2) Shutdown order: the AI closed the HTTP server first and called a lost ack "safe because it is sent again". Ahmed turned it around: stop the dispatcher, wait a bounded time for the last acks, then close. (3) The device-online call was unsigned, with the AI's reasoning that it can only cause an early retry. Now signed with the webhook secret. |
| 12-20 20:12 | Claude Code sessions (Lanes C2, D, E) | The three changes above; health, metrics, demo and Docker; guest simulator UI | (filled in after review) |
