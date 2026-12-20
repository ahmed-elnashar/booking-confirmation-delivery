# How AI was used

AI wrote almost all of the code. An AI session drafted the design plan from the brief and my
workflow. I reviewed it and made the decisions at each checkpoint. The log written while
working is [AI_LOG.md](../AI_LOG.md). The README has the short version of this page.

**How I set it up**

| Role | Tool | What it did |
|---|---|---|
| Planner | An AI session, before the first work session | Drafted the design plan from the brief and my workflow: stack, design, phases, the must-pass tests. |
| Orchestrator | Claude Code (Claude Fable 5.2) | Wrote the shared types and the protocol document first, then one written brief per task. Reviewed every diff, ran the checks itself, committed. |
| Implementers | Claude Code with Claude Opus 5.5 (bookings and store, delivery engine, health, metrics, demo, and the three extras of round 2), Claude Sonnet 5.5 (device page), Codex CLI (device simulator) | One bounded task each, in a separate session that sees only the brief. They never commit. |
| Reviewers | Claude Opus 5.5 and Codex, as a debate | One model looks for problems, the other argues against them and adds its own, the first makes the final call. Posted on every pull request. |
| UI tester | Claude Sonnet 5.5 driving Playwright | Opened the device page in a real browser, recorded the walk-through. |

The two implementers that built the two sides of the wire (server and device) never saw each
other's code. They both worked from `docs/PROTOCOL.md`. The first end to end run passed, which told
me the contract was good enough.

**Where I changed the AI plan**

At each checkpoint I got the diff and the list of places where the protocol or the build had left
the plan, and I decided each one.

Checkpoint 1, the core (bookings API, store, device simulator):

- Changed: guests were compared exactly, so `Ana@x.com` against `ana@x.com` was "another guest" and
  got a `409`. Now the compare ignores case, for names too.
- Changed: every client error had become a `400`. I kept one error shape but the real status
  (`400`, `413`, `415`).
- Kept, against the plan: the plan did not say how the device gets the ack token. The orchestrator's
  protocol, written before the build, put it inside the message, made with a second secret that only
  the server has.
- Kept, against the plan: the plan showed the whole delivery record in the timeline, code included.
  That gives the code to the booking caller with one extra call. The timeline has no code.
- Kept: the code is hidden in the request log, a write works on a copy and is swapped in only after
  the file is saved, and a phone that is off answers `503` before the signature check.

Checkpoint 2, the delivery engine:

- Changed: on shutdown the build closed the HTTP server first and called a lost ack "safe, because
  it is sent again". I turned the order around: stop sending, wait a short time for the last acks,
  then close.
- Changed: the "device is online" call was unsigned, with the reason that it can only cause an
  early retry. Now it is signed like every other call from the device.
- Changed: the build argued that the atomic claim in the store makes an overlap guard on the tick
  useless. True for correctness. I added the guard anyway: a skipped tick is cheaper than a useless
  one.
- Kept: the order of checks on an ack (`400`, `401`, `404`), and no special code for a restart.

Checkpoint 3, review findings and the documents:

- Decided: the one open review finding (the "device is back online" shortcut can miss a delivery
  whose send is still open) is written under NOT BUILT, not fixed. Changed later, in the last
  extras round: fixed, with a test for the exact race and a scenario that fails on `v1.1`.
- Decided: I had not sent questions to Pentice, so "never twice" and the public `GET /:code` are
  stated as my own assumptions.

Checkpoint 4, the extras round:

- Chosen: the ops view with a manual resend, the limit on failed lookups, the chaos run with
  numbers, the reconciliation check. Skipped: two smaller ones.
- Decided: the ops routes need a token, and the lookup limit counts misses only.
- Kept: the orchestrator's change to its own rule, made after the first real run of the scenario:
  a badly formed code does not count as a miss (a browser's `/favicon.ico` request would have
  locked a guest out).
- Added to NOT BUILT: the limit is per IP, so guests on one shared Wi-Fi can lock each other out.

Checkpoint 5, the second extras round:

- Asked before the merge: a Docker run with the ops token, and why a scenario said "429 after 5"
  when the default is 10. The scenario used a lower setting and did not say so. Now it does.
- Chosen: percentiles in `/metrics`, the fix of the open review finding, and a Postgres store as a
  stretch on its own branch, with a rule: not fully green by 22:30 means not merged.
- Changed: TIME SPENT became a session table that every pull request updates, after a tag was about
  to carry a stale number.
- Asked: CI must run the Postgres tests, not skip them. The job now fails when any test is skipped.
- Chosen, late: a live ops console, with a hard stop and a fallback (diagram and timeline with
  polling only) if the live log was not green in time. It was.

**Where the AI was wrong and nobody had asked**

- The device view returned the ack token of every message, because the simulator copied the whole
  incoming message into its inbox. No reviewer and no test caught it. It showed up in the output of
  the first real demo run. The test now lists the exact fields.
- The request log printed the URL, and the URL of `GET /:code` is the code. One implementer caught
  that and hid it. Then two review rounds found three more ways around the same 10-line function
  (a trailing slash, a percent-encoded code, an absolute URL). The idea was right from the start,
  the edge cases were not.
- A guest contact longer than 100 characters got a `414` from the simulator on every try, so that
  guest would never be delivered. Found by the implementer of the other side.
- The device page was written by a model that never opened a browser, and it said so. The Playwright
  pass found the inbox table wider than its card, with the resend counter and the timeline link
  hidden.
- The review tool itself crashed once: one model used a category name the tool does not know, and
  nothing was posted. The findings were still in its cache. Two of them were real bugs.
- A QA script written by the AI had a quoting mistake that made the chaos scenario pass by luck in
  one run and fail in the next. The server was right both times.
- The live log of the console showed a guest's email address the first time it ran for real: it
  was inside the URL of the "device is online" call. The same line had been in the request log
  since that route was added. Three AI reviews had read the route and passed it. The console made
  it visible. Both are fixed by the same redaction function.
- The browser pass on the console made two false claims next to its three real findings, in its
  report to the orchestrator: that the backoff grows to 2 minutes, and that a resend of a delivered
  message answers `200`. (Its evidence file words them more softly: "the backoff grew far above the
  5 s stated", and no `409` text on the page.) Both were checked against the running server with
  `curl` before any code was changed. That output was not kept. What is on disk is the browser log
  of the next pass: every wait in it is under the 5 second cap of that run, and the resend answers
  `409`. An AI tester can be wrong in the same confident voice as when it is right.
- The Postgres store was written by a session that could not reach a database, so none of its SQL
  had ever run. The SQL was right. The one bug was in plain TypeScript: the update callback got a
  copy of the delivery that still shared the `history` array with the original. The store contract
  test caught it on the first real run.
- The documents were written by the AI too, and they claimed more than the code does. A last
  read-only review of `v1.2`, with four AI reviewers and a check of each of their findings, found
  about 20 such places out of about 150 claims: "never two sends open for one message" (not
  guaranteed), "seven methods" (there are eight), two different counts of the console's browser
  passes in one README, and my own defense notes still describing `v1.0`. It also found the one
  real hole: with the default secrets anyone who knows a reservation id could send a valid ack. I
  ran that against a real server before believing it: a booking was marked delivered with no send
  at all. The server now refuses to start with those secrets.

**What I do not trust it with**

"All tests pass." The implementer sessions run in a sandbox that cannot open a port, so they could
not run their own end to end tests, and they said so. Every check was run again outside the sandbox
before a commit, and the QA scenarios run against real processes with curl.
