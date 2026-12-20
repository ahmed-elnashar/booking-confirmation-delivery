# Time log

Times come from `date` on the machine (Cairo time, EET), never from memory. The work is split over
several sessions inside the 48-hour window. Every minute of work is counted. Breaks between the
blocks are not.

## Sessions

| Part | Session | Start | End | Minutes |
|---|---|---|---|---|
| Build to `v1.2` | Before 1 (reading the brief) | | | about 5 |
| Build to `v1.2` | 1 | 2026-12-20 19:04 | 21:02 | 116 |
| Build to `v1.2` | 1, merge and tag `v1.0` | 2026-12-20 21:02 | 21:05 | 3 |
| Build to `v1.2` | 2 | 2026-12-20 21:10 | 22:38 | 88 |
| Build to `v1.2` | Sum | | | 212 |
| After `v1.2` | Demo video | 2026-12-20 22:41 | 22:57 | 16 |
| After `v1.2` | Final review and reading its findings | 2026-12-20 22:57 | 23:08 | 11 |
| After `v1.2` | Fixes from the review | 2026-12-20 23:08 | 23:31 | 23 |
| After `v1.2` | README polish and render check | 2026-12-20 23:31 | 23:48 | 17 |
| After `v1.2` | Last pull request, merge, tag `v1.3`, fresh clone, cleanup | 2026-12-20 23:48 | 23:56 | 8 |
| After `v1.2` | Sum | | | 75 |
| Total | | | | 287 |

## Phases inside the sessions

| Session | Phase | Start | End | Minutes |
|---|---|---|---|---|
| 1 | Setup: repo, tooling, shared types, protocol document | 2026-12-20 19:04 | 19:11 | 7 |
| 1 | Lane A (bookings API, store) and Lane B (guest simulator), in parallel, plus review of both | 2026-12-20 19:11 | 19:21 | 10 |
| 1 | Checkpoint: Ahmed reads the core diff and decides on 7 design points | 2026-12-20 19:21 | 19:39 | 18 |
| 1 | Fixes from Ahmed's review, PR 1 opened, debate review started | 2026-12-20 19:39 | 19:41 | 2 |
| 1 | Lane C (delivery engine) runs; meanwhile checkpoint fixes, review rounds 1 and 2 on PR 1, merge of PR 1 | 2026-12-20 19:41 | 19:55 | 14 |
| 1 | Review of Lane C, rebase onto main | 2026-12-20 19:55 | 19:57 | 2 |
| 1 | Checkpoint: Ahmed reads the delivery engine and decides on 7 design points | 2026-12-20 19:57 | 20:11 | 14 |
| 1 | PR 2 opened, debate review round 1; Lane C2 (three checkpoint changes), Lane D (health, metrics, demo, Docker) and Lane E (guest UI) run in parallel; QA scripts written meanwhile | 2026-12-20 20:11 | 20:18 | 7 |
| 1 | Review of Lanes C2, D, E; review fix; rebase; review round 2 on PR 2; backend QA dry run; UI evidence with Playwright (two passes) and page fixes; Docker run; README and design page drafted | 2026-12-20 20:18 | 20:37 | 19 |
| 1 | Waiting for Ahmed's decisions on PR 2 and PR 3 (no work done) | 2026-12-20 20:37 | 20:39 | waiting |
| 1 | PR 2 merged, PR 3 opened with two review rounds and one fix, CI green; final backend QA run (QA script fix); README, design page, QA page, defense notes; one new concurrency test | 2026-12-20 20:39 | 20:49 | 10 |
| 1 | Checkpoint: Ahmed reads PR 3 and the README; meanwhile a fresh clone test of HOW TO RUN | 2026-12-20 20:49 | 20:52 | 3 |
| 1 | PR 3 merged, PR 4 (docs) opened, review (no findings), CI green | 2026-12-20 20:52 | 20:55 | 3 |
| 1 | Checkpoint: Ahmed reads the README, the design page, the QA page and the defense notes; meanwhile a fresh clone from GitHub runs HOW TO RUN | 2026-12-20 20:55 | 21:02 | 7 |
| 1, tag | Merge of PR 4, check on a fresh clone from GitHub, tag `v1.0` (merge 21:03:35, tag 21:04:43) | 2026-12-20 21:02 | 21:05 | 3 |
| 2 | Extras round: contract for ops routes, lookup limit, chaos and reconcile scripts; three briefs; three worktrees | 2026-12-20 21:10 | 21:13 | 3 |
| 2 | Lanes F (ops routes), G (lookup limit), H (chaos, reconcile) run in parallel; meanwhile two new QA scenarios (S12, S13), review of each diff, three fixes, three real chaos runs, all 13 scenarios | 2026-12-20 21:13 | 21:27 | 14 |
| 2 | Documents: README, design page, QA page with the chaos numbers, logs, defense notes | 2026-12-20 21:27 | 21:28 | 1 |
| 2 | Ahmed's checks on PR 5 (Docker with OPS_TOKEN, S13 settings), all 13 scenarios again, PR 5 opened, reviewed and merged, TIME SPENT as a session table, tag v1.1. In parallel: contract and three briefs for the next extras | 2026-12-20 21:28 | 21:40 | 12 |
| 2 | Second extras round: lanes I (metrics), J (gap fix), K (Postgres) in parallel; review of each diff; first real run of the Postgres store and one fix; scenarios S14 and S15; chaos on both stores; all 15 scenarios; Docker on both stores; CI guard; documents | 2026-12-20 21:40 | 22:01 | 21 |
| 2 | PR 6 opened, CI with Postgres (none skipped), review round 1 and its fix. The ops console: brief, lane L, first real run and the leak fix, three browser passes with fixes between them, all 15 scenarios again, documents | 2026-12-20 22:01 | 22:24 | 23 |
| 2 | Review round 2 on PR 6 and its fix (Connect pressed twice), browser pass 4, all 15 scenarios on the final code, final documents | 2026-12-20 22:24 | 22:34 | 10 |
| 2 | Merge of PR 6, check on a fresh clone from GitHub, tag `v1.2` (the first minute was the wait for CI) | 2026-12-20 22:34 | 22:38 | 4 |

| After | Demo video of `v1.2`: new recording (headless), cut, captions, contact sheet | 2026-12-20 22:41 | 22:57 | 16 |
| After | Read-only review of `v1.2`: own pass on correctness and security, four AI reviewers, a debate review, the test suite six times; then Ahmed reads the findings and decides | 2026-12-20 22:57 | 23:08 | 11 |
| After | Fixes: one session for the code (secrets fail closed, Docker, `pg` optional, CI), the orchestrator for the documents and the defense notes, two sessions for new diagram files; then gates, chaos on both stores, 15 scenarios, Docker check | 2026-12-20 23:08 | 23:31 | 23 |

| After | README polish: three sentences, the system diagram with six steps, the video, a results table, then the five headings in a short form; the long lists moved to `docs/`; pushed to the branch and looked at on github.com in light and dark (SVG, GIF, both Mermaid diagrams); Ahmed reads the screenshots and decides; the state diagram moved to `docs/diagrams.md`; final commit and pull request 7 opened (23:48:25) | 2026-12-20 23:31 | 23:48 | 17 |
| After | Pull request 7: CI on both jobs, one debate review round (0 findings), merge (23:53:50), tag `v1.3`, check on a fresh clone of the tag (done 23:55:01), cleanup of the worktrees and the test container (done 23:55:40) | 2026-12-20 23:48 | 23:56 | 8 |

The tag `v1.3` carries 291 minutes: its last row was an estimate of 10, written before the work, and
the row before it was written as ending 23:50. Measured afterwards they are 17 and 8, so the total
is 287. Corrected on `main` after the tag, without a new tag. The minutes of that correction are
not counted.

Before session 1: an AI session drafted the plan before Ahmed started. He read the brief and the
plan in about 5 minutes (his number, not from `date`). `v1.0` was tagged at 5 + 116 + 3 = 124
minutes.

The 2-minute wait (20:37 to 20:39) is not in the 116 minutes. The breaks 21:05 to 21:10 and 22:38
to 22:41 are not counted. The last row of session 2 (22:34 to 22:38) includes about one minute of
waiting for CI, which is counted.
