# Batch planner tasks

- [x] 1. Share `validPullIdentity` and `isCandidatePull` between `src/queue.ts` and `src/candidate.ts`.
- [x] 2. Add `runOrderedWithConcurrency` in `src/concurrency.ts` with sliding-window concurrency, ordered consumption, `AbortSignal` early exit, drain deadlock prevention, and `shouldSkip` re-evaluation before propagating speculative errors.
- [x] 3. Add per-run `PullCache` and `AbortSignal` support to `inspectSource` in `src/candidate.ts`.
- [x] 4. Refactor `Worker.nextPlan`, `Worker.inspectIndividualCandidate`, `Worker.fillPlan`, and `Worker.repairPlan` in `src/worker.ts` for bounded concurrency, separated commit-time side effects, pull reuse, and single `mergeable === null` re-reads.
- [x] 5. Add unit and planner regression tests in `src/concurrency.test.ts` and `src/worker-concurrency.test.ts`.
- [x] 6. Record Chōwa specification artifacts and update `specs/INDEX.md`.

## Local verification

- Verified locally with Bun `1.4.5` on `develop` merge `a2553f7`:
  - `bun run check` — passed with 0 errors and 0 warnings.
  - `bun run typecheck` — passed (`tsc --noEmit`, 0 errors).
  - `bun test` — passed (`1055 pass, 0 fail, 17007 expect() calls` across 58 files), including `src/concurrency.test.ts` (sliding-window execution, deterministic out-of-order consumption, early-stop aborting, same-tick drain deadlock regression, and `shouldSkip` error suppression) and `src/worker-concurrency.test.ts` (15-candidate `nextPlan` and `fillPlan` within `<= 14` waves and `< 80ms` at 5ms RTT, `maxInFlight <= inspectConcurrency`, single-candidate early-exit without lower-priority mutation, at most one `GET pulls/{num}` per `(repo, pr, sha)` when `mergeable` is resolved, single targeted re-read when `mergeable === null`, and deterministic priority/FIFO ordering under inverted delays).
  - `bun run test:pc-ci` — passed (`55 tests`, OK).
- Local verification is distinct from production worker rollout, which remains manual after merge to `develop`.

- [x] Reproduced a speculative scope check for PR 101 ahead of PR 100 in a one-item batch. Moved admission and repair selection to ordered consumption. The regression verifies both read-only inspections can run but only the selected PR reaches scope review.

- [x] Verify project ownership across waits, retries, restarts and completion with other projects progressing. Worker deployment remains manual.

- [x] Reproduce the empty-turn failure. Test automatic observation, changed revisions, base refresh, provider cooldown, split repair, restarts and negative cases for manual holds, unresolved sessions and integration attempts.
- [x] Reproduce the three queued recoveries in production. Test an approved older revision, an unapproved peer, branch drift, pending CI, an uncertain owner and the preferred owner's restored admission.

## Maximum simultaneous project progress

- [x] Reproduce delayed refill on completion and behind a slow plan. Verify independent release and maximum occupancy within limits, including the next cycle when all projects were busy.
- [x] Verify locally with Bun 1.4.5, frozen install, Biome, typecheck, lint, formatting, 1,428 Bun tests and 105 PC tests. Verify both runtime images and the first worker cycle separately during manual deployment.

## Shared project turns

- [x] Admit work from the complete registry through a single SQLite transaction shared by worker and PC. Rotate on dispatch and refill from waiting projects. Count execution separately from reservations.

## Independent task selection

- [x] Verify an independent start with two parked sources and no start during active CI, a pending retry or an unresolved dispatch.

## Independent PR review and evidence renewal

- [x] Verify independent pickup across all modes, full capacity, task changes, pause, restart and claims racing with timers.

Local verification passed on Bun 1.4.5 with the frozen install, strict Biome checks, typechecking, 1,452 Bun tests and 105 PC CI tests. Production rollout is verified separately.

## Shared project and review workflow

- [x] Verify migration twice, workspace reuse, equal turns, stale evidence rejection, interrupted collection, actual batch display and publication without a second model session.

## Independent integration checks

- [x] Verify the same gate on two arbitrary project names, invalid modes, mandatory checks and both exact runner selectors. Verified locally with Bun and the offline Python suite. Deployment is verified separately after merge.

## Project identity and capabilities

- [x] Verify turn allocation, restart, removal and equivalent scheduling for unrelated imports.
- [x] Check that a profile alone grants neither a project turn nor release authority.

## Unpublished selections and turn refill

- [x] Reproduce held selections and a missed fourth turn with real registry claims.
- [x] Test guarded recovery, restart, stale base, lost replies and fresh admission.
- [x] Verify refill without exceeding the cap and run the repository checks.

Local verification covered the worker and planner with Bun, type checking, Biome and the offline PC suite. After deployment, verify recovery of the old selections, release progress and project usage against the configured limit.

## Automatic progress after review

- [x] Test manual decisions alongside independent work while preserving outstanding operations.
- [x] Recover a revised original after failed CI and both obsolete backend holds.
- [x] Verify path classification, backend inspection limits and the exact CI matrix.
- [x] Run all local checks and update operator help. Verify deployed recovery separately.

## PR capacity

- [x] Separate task ownership from PR turns in the planner and transactional claims (11, 14).
- [x] Verify dispatch with simulated providers, concurrent claims and independent review limits locally.

On Bun 1.4.5 the frozen install, Biome, typecheck, 1,536 Bun tests and 110 offline PC tests passed. Four projects started PR work while two others ran Loop tasks. The PC could take an independent review with one turn available and refused it when another PR used the last turn during preflight. No production rollout.

## Oldest actionable PR in each project

- [x] Verify ordering with reversed updates, a new SHA, restarts, competing approvals and bounded visits (17).
- [x] Verify a protected handoff and a passive wait yield while active work keeps its turn (18).
- [x] Check independent automatic task limits and dashboard reporting (19).
- [x] Specify how holds behave after a new commit and how the task threshold interacts with group size and Loop capacity (18–19).
- [x] Run local checks, document operator behavior and keep production rollout separate.

Verified locally with Bun 1.4.5, frozen dependencies, strict Biome, TypeScript, 1,546 Bun tests and 110 offline PC tests. Tests used simulated GitHub and Stitch responses and in-memory SQLite. Covered a protected revision across restart, a new head, a blocked PR returning while its successor collects a batch, running and skipped checks, and the oldest PR in the project detail. No production rollout.

## Finishing approved PRs

- [x] Verify oldest-first approval and CI resumption with multiple imports and stale evidence (20).
- [x] Test passive synchronization, active updates and exact retry deadlines across restart (21).
- [x] Test individual handoff and group fairness, update operator help and run local checks (22).

Verified locally against develop at 4ab7a876 with Bun 1.4.5, strict Biome, TypeScript, 1,562 Bun tests and 110 PC tests. The local run included HTTP listeners and headless Chrome. Production verification requires the released worker and actual GitHub merge events.

- [x] Reproduce the edited summary outside the ten most recent comments. Test pagination, changed heads, duplicate summaries, truncation and scoped GitHub reads (23).

Verified with 1,564 Bun tests and 110 PC tests, strict Biome and TypeScript. A read-only GitHub comparison on 2026-12-30 found the clean bot summary for #156 at 5bab7eb among 59 comments. The last ten comments omitted it. The same check did not find a current summary for #169 at 25d1633.

- [x] Verify optional rollup denial, error isolation and complete inventory retry in tests (24).

Verified strict Biome, TypeScript, 1,565 Bun tests and 110 PC tests. Isolated in-memory reads against production GitHub confirmed that only statusCheckRollup was forbidden for Asaichi and Bookmark Save. The query without that hint succeeded in both projects. Check the full inventory again after the new worker starts.

## Individual review and grouped line limits

- [x] Exercise a complete 2534-line source through inspection, patch routing and result validation. Test malformed evidence, protected paths, backend inspection and grouped boundaries (25).
- [x] Verify isolation in both orders, approved Loop selection, dashboard reasons and retirement of size-only recovery. Update help and run local CI checks (26).

Verified locally on d00130d8 with Bun 1.4.5. Biome, TypeScript, 1,579 Bun tests and 111 PC tests passed, including both dashboard servers. The worker and UI still require a separate rollout.

## Protected paths and change risk

- [x] Exercise critical paths, benign changes, execution risks and credentials on both sides of a diff (27).
- [x] Verify inventory, source inspection, review, integration and dashboard behavior. Update help and run local CI checks (28).

Verified locally on 2b1ed2b3 with Bun 1.4.5. Strict Biome, TypeScript, 1,593 Bun tests and 111 PC tests passed. The checks covered the dashboard, local Git, simulated GitHub and reviewer responses, Loop and both integration paths. Verified the new links and shared routine length. No live reviews, routine updates or deployments were performed.

## Finishing after develop advances

- [x] Observe develop and revisit unchanged heads and superseded offers once per tip (29).
- [x] Give new completion reviews precedence over repairs while allowing other PRs to advance (30).
- [x] Verify behavior and update operator help, then run the repository checks (29, 30).

Verified on e516fdd9 with Bun 1.4.5. Strict Biome, TypeScript, 1,601 Bun tests and 112 PC tests passed. The simulated GitHub and PC flow covered two base changes, approval while another task ran, missing CI, reselection and eventual merge. Production rollout and observed merges are separate checks.

## Loop discovery and project turns

- [x] Reproduce three spurious reservations beside a running CI (31).
- [x] Separate scans from dispatch. Exercise queued offers, conflicting claims, four projects, reduced limits and reuse after release.
- [x] Run the complete local checks and verify the operator guide and dashboard help.

Verified locally on the change rebased onto f3805594 with Bun 1.4.5. Biome, TypeScript, 1,605 Bun tests and 112 PC tests passed. The regression failed on e516fdd9 with three reserved projects. The tests use simulated GitHub and reviewer responses. Production rollout is separate.

- [x] Verify one-shot priority after the PC offer deadline, including unchanged and unavailable develop metadata (32).

Verified on 283b1991. Reproduced an expired offer falling behind untouched PRs. The regression passes for three project configurations. Strict Biome, TypeScript, 1,606 Bun tests and 112 PC tests passed before rollout.

## PC pickup after a worker rollout

- [x] Reproduce the five-minute pause after failed pickup and verify recovery after 15 seconds (33).
- [x] Preserve the delay for sign-in and result failures. Verify overlapping reviews and update the operator guide.
- [x] Run the complete local checks and verify the standalone installation separately from deployment.

Verified locally on 3499e58a with Bun 1.4.5. Both regression cases returned 300 seconds before the change. Simulated zero and two workers both blocked pickup and scheduled the next attempt in 15 seconds. Biome, TypeScript, 1,608 Bun tests including the standalone import and 112 PC tests passed. Live installation is separate.

## Completed reviews without a verdict

- [x] Reproduce a completed review holding the selection and verify passive release without approval (34).
- [x] Cover live and cached active reviews, invalid commits and incomplete flags. Update operator and dashboard guidance.
- [x] Verify the full local suite separately from the rollout.

Verified locally on 2fa32971 with Bun 1.4.5. The completed case retained the selection before the fix. All five cases passed after the fix. Biome checks, TypeScript, 1,609 Bun tests and 112 PC tests passed. Production verification is separate.

## One PR or batch at a time

- [x] Verify that GitHub approval carries over only after a real sync with an identical change. Cover changed files, modes, shared files, incomplete trees, pending reviews, new feedback at the final check and CI (35).
- [x] Specify selection before review and independent progress across projects.
- [x] Verify that the worker and PC review only the selected members, including after restart or a queued recheck.
- [x] Verify that the external writer queues unrelated manual requests, preserves the selected heads and waits for all members. Confirm that a pending human approval can release the project while live reviews remain protected.
- [x] Verify that a clean GitHub review lets an unclaimed PC offer expire and that a running check still holds the project. Cover Dependabot dispatch and pickup while another PR is selected.
- [x] Trace one PR and a multi-PR batch through approval, required CI and confirmed merge. Check that the next selection uses the new base while a second project advances independently.
- [x] Verify that direct, routine and background reviews wait for an outdated orchestrator branch to sync without granting admission (37).
- [x] Verify that a project Loop cannot advance for 15 minutes frees the batch writer and Dependabot, and that Loop's selection counts again once it can advance. A missing record, a recent one and an integrating batch keep the selection (36).
- [x] Verify through a full Loop poll that only projects Loop cannot advance start the count and that a Stitch backoff changes nothing (36).
- [x] Verify that an unconfirmed protected write releases the project after 15 minutes and stays manual, including a hold saved without a deadline (36).

Local review of [PR #435](https://github.com/franprince/stitch-orchestrator/pull/435) at `5a5ab734` reproduced 13 failures. All 13 regression cases now pass. A restarted worker retained a PR through 46 minutes of pending CI while another project merged. The next review used the new base. The batch tests verified that a withdrawn member forces a new selection and that a complete batch holds its turn through combined CI and confirmed merge.

Verified locally with Bun 1.4.5 and Git 2.98. Strict Biome, TypeScript, 1,788 Bun tests and 177 offline PC tests passed. The tests used SQLite and simulated GitHub, Stitch and reviewer responses. Production rollout is separate.

Re-review at `1ef30fce` found two gaps. Six regression tests failed on their assertions with the old behaviour restored and pass with the fix. One existing assertion changed: PC pickup makes one more constant table probe. Verified locally with Bun 1.4.5 and Git 2.98: strict Biome, TypeScript, 1,794 Bun tests and 177 offline PC tests. Simulated GitHub and Stitch only. Production rollout is separate.

## Follow-up to the review of 0925b09b

- [x] Verify protected actions, direct GitHub review requests, uncertain receipts and queue reasons (35–36).
- [x] Verify review capacity and live checks on original sources and split batches (36).
- [x] Verify slow successful polls and collection after Loop resumes (36).

The ten new regression cases failed on `0925b09b` and passed after the changes. A previously answered GitHub command also allowed a verified approval to carry forward. One restart test now covers both sides of the 15-minute deadline. Local checks passed with Bun 1.4.5, Biome, TypeScript, 1,804 Bun tests and 177 PC tests. External services were simulated. No production rollout.

- [x] Verify that withdrawal leaves an outstanding source check reserved, even after its approval expires, and never publishes a subset.
- [x] Verify that the dashboard explains a selected head change, an external command alone does not report a running bot, and the exact local command remains eligible for a second opinion.

The follow-up passed strict Biome, TypeScript, 1,807 Bun tests and 177 PC tests locally with simulated services.

## Follow-up to the review of 5026b3c2

- [x] Verify direct command timeout, independent commands and receipt races.
- [x] Verify expiry and renewal of each pending operation across polls and restarts.
- [x] Check the manual merge explanation, specs and local CI.

The command timeout and two marker expiry tests reproduced the stalls on `5026b3c2`. They passed after the changes. The receipt race and manual merge dialog tests passed. Local verification passed with Bun 1.4.5, Git 2.98.0, strict Biome, TypeScript, 1,811 Bun tests and 177 PC CI tests. External services were simulated. No production rollout.

- [x] Verify that a fresh command before the first summary or during preflight prevents a duplicate POST, then permits one request after expiry.

The duplicate POST regression failed on `966194c7` and passed after the fix. Strict Biome, TypeScript, 1,812 Bun tests and 177 PC CI tests passed locally.

- [x] Verify that an answered review request no longer waits when both an older and a current summary exist.

The multiple-summary regression failed on `8626df67` and passed after the fix. Strict Biome, TypeScript, 1,813 Bun tests and 177 PC CI tests passed locally.

## Prefer finished checks and approvals

- [x] Verify next-turn ranking, ties, changed commits and bases, passive rotation, and existing selections.
- [x] Verify compatible batch membership and immediate selection of one ready PR.
- [x] Align the operator guide and panel with the selection rule and run the repository checks.

The first three scheduling regressions failed on `e19e4a52`. All four new regressions and the dashboard wording test passed after implementation. Local verification passed with Bun 1.4.5, Git 2.98.0, strict Biome, TypeScript, 1,817 Bun tests and 177 PC CI tests. External services were simulated. No production rollout.

## Priority follow-up for #436

- [x] Preserve collection deadlines across interruptions and verify head/base changes.
- [x] Test stale votes, legacy snapshots, renewed offers and CI recovery between inspections.
- [x] Cover failed non-PC reviews, share approval logic and align operator guidance.
- [x] Run the local checks against the updated planner and review its diff against develop.

The five reported regressions reproduced on `1c390710`. Also checked that a saved deadline does not block individual CI. Strict Biome, TypeScript, 1,823 Bun tests and 177 PC CI tests passed locally with simulated external services. No deployment.

- [x] Verify identical priority and individual turns on both workers, plus passive rotation when a remote result is absent.

The missing-result regression failed on `7a142076`. Local verification passed with strict Biome, TypeScript, 1,825 Bun tests and 177 PC CI tests. Split-worker tests use separate in-memory databases. No deployment.

- [x] Order undated approvals by PR number before applying the pre-sync limit. Check the grouping exception in the rendered dashboard help.

The reverse receipt order regression failed on `b0648067`. Strict Biome, TypeScript, 1,826 Bun tests and 177 PC CI tests passed locally.

## Priority evidence after #436

- [x] Preserve Claude review bases through dispatch, confirmation and exact replay. Verify priority for both workers and batches (20).
- [x] Recover CI hints from Actions on rollup denial and cooldown. Test inventory refresh, exact revisions, required jobs and failure isolation (24).
- [x] Update operator and dashboard guidance and run local quality gates (20, 24).

Local verification passed with strict Biome, TypeScript, 1,840 Bun tests and 177 PC CI tests. After deployment, check the next Claude receipt and compare the Actions hint to the required jobs in a project without rollup access.

## Review follow-up for #460

- [x] Reject unknown job requirements, including successful lint alongside skipped or absent tests and a gate or workflow with only default jobs (24).
- [x] Rotate Actions lookups after the project deadline and test project isolation and reordered inputs (20, 24).
- [x] Inject test configuration and check the suite under conflicting shell overrides (24).
- [x] Share Claude receipt matching and retain the separate timeout and replay guards (20).

Local checks passed with strict Biome, TypeScript, 1,843 Bun tests and 177 offline PC CI tests. All 38 metrics and Actions tests also passed with conflicting workflow and job overrides. The partial configuration test failed on `569aeea6` before the job list correction.

## Skipped checks and selection priority

- [x] Reject skipped and missing required jobs in both workers. Preserve successful checks alongside optional skips and test same-head refresh, cached hints and denied access (20, 24).
- [x] Verify selection against approved work and run the repository checks.

Strict Biome and TypeScript checks, 1,846 Bun tests and 177 offline PC CI tests passed. A local replay of GitHub responses rejected CI priority for spoty-stats #615 and nihongo-renshuu #416 and retained it for stitch-orchestrator #252 and #445. Production verification remains pending deployment.

- [x] Verify workflow identity, matching optional skips across APIs, denied state fallback and positive and negative selection controls for both roles (20, 24).

The follow-up passed strict Biome, TypeScript, 1,848 Bun tests and 177 offline PC CI tests. Replayed the four GitHub responses with pull request events and workflow paths. Both workers still require a production deployment.

## Idle recovery and live selection

- [x] Let a recovery that only has reviews to queue yield the project to a live selection of other PRs, in the planner and the dashboard reservation (Independent task selection).
- [x] Cover the idle owner, pending CI and an owner inside the selection, and run the repository checks.

Strict Biome and TypeScript checks, 1,852 Bun tests and the offline PC CI tests passed. The new scheduling test failed on `eca776fb` before the change. A local replay of a production snapshot with writes blocked showed asaichi-coffee and nihongo-renshuu no longer held by batches `8c35eb46` and `5f75a98b`, and asaichi-coffee started a review of #509. The replay could not renew Loop approvals, so the selected groups #547 to #549 and #416 were not observed starting. Production verification remains pending deployment.

## Scope retries after routine errors

- [x] Test failed scope reads, restart, expiry, changed inputs and preserved decisions.

## Recover project capacity

- [x] Protect live selections and release incomplete inspections on both roles.
- [x] Reconcile failed integrations and verify that their originals return individually.
- [x] Verify the parallel scheduler, operator help and CI suite.
- [x] Revalidate green retries and confirmed failures against live PRs and exact jobs, including across restarts.
- [x] Verify operator holds on source PRs and real pinned runner labels for green and failed replacement jobs.
