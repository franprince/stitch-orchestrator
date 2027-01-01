# Loops to Great

- [x] Reproduce pickup failures and inspect Google and GitHub contracts.
- [x] Confirm the revised acceptance criteria and review the implementation plan.
- [x] Implement automatic admission, fair scheduling and shared rolling credits.
- [x] Implement the v2alpha operations and durable per-goal reconciliation.
- [x] Integrate review, repair, discard and verified merge paths.
- [x] Expose goal progress, prerequisites, model spending, provider limits and remaining quota.
- [x] Verify lifecycle simulations, restarts and repository checks. Document rollout boundaries.

## Subscription reviews

- [x] Trace the 28 waiting PRs and reproduce the counter mismatch offline.
- [x] Separate Claude trigger calls from paid inference and enforce API limits.
- [x] Verify durable claims, review reuse, refusals, changed evidence and independent gates.
- [x] Update the routine protocol, dashboard guidance and operator instructions.
- [x] Run the repository checks before publishing the worker PR.
- [x] Verify remote checks and merge the reviewed change before the manual rollout.
- [x] Verify the two new routines and four extended routines, update the Stitch models, and verify the saved Dokploy settings.
- [x] Verify worker health and real progress after deployment. The first release confirmed a repair request and a scope handoff with no direct model calls.
- [x] Prove older GitHub PR snapshots are ancestors before using live develop for assessment. Verify a dry run against current PR metadata and diffs for the affected imported app.
- [x] Confirm live dispatch after the follow-up release. Bookmark Save #52 returned a verified repair and Stitch acknowledged the request.
- [x] Reuse verified holds after unrelated target changes without carrying approvals across bases.
- [x] Verify an approved repair and isolate the denied GitHub REST reads for the private import.
- [x] Test and implement equivalent negative checks using the existing GitHub PR reader, then run repository verification.
- [x] Align criteria 4 and 15 with the [integration gate](../2026-12-23-managed-ci/spec.md#integration-gate) for configured checks and direct Loop merges.

## Autonomous PR decisions

- [x] Compare the live prompt, Claude behavior controls, worker verdicts and PR holds.
- [x] Implement restricted decisions, a one-time transition for old waits and autonomous handling of idle reviews.
- [x] Verify the decision matrix and repository gates and synchronize the production routine prompts.
- [x] Show active Stitch work and failed tasks awaiting a routine without admitting unfinished PRs for integration.

## Parallel reviews

- [x] Diagnose the slow project and compare the worker with Claude's trigger limits.
- [x] Test and implement independent session recovery, capacity accounting and queue progress.
- [x] Verify the full suite and prepare the provenance, deployment and live session checks.

## Subscription task selection

- [x] Confirm the budget gates, repository bindings, and provider protocol.
- [x] Extend the selection dispatcher, native cycle and dashboard with durable routine decisions.
- [x] Test selection outcomes, limit enforcement, revalidation and restart recovery.
- [x] Verify six prompts, run release checks and prepare the manual deployment and production checks.

## Codex subscription fallback

- [x] Inspect provider support, login, shared receipts and available private transport.
- [x] Route only confirmed limits to Codex and bind decisions to one claim.
- [x] Test the queue, eligibility checks, dashboard, signed-in CLI and offline paths.
- [x] Verify release gates and prepare the service, deployment and live checks.

## Repeat reviews and timeouts

- [x] 29. Verify base-only refresh scheduling, restart behavior and material changes in `src/loop-cycle.test.ts`.
- [x] 30. Verify that a second timeout waits for evidence and a failed replacement preserves the CI retry in `src/loop-cycle.test.ts` and `src/worker.test.ts`.

- [x] 31. Reproduce a busy goal starving independent suggestions, verify the guarded assessment path, and run the repository checks.

- [x] 32. Verify a blocked original retry does not monopolize unrelated work or lose its reservation.
- [x] 33. Verify queued recovery admission, protected actions and project checks.
- [x] 34. Reproduce an already replaced sibling, check supersession of the queued PR and recheck the full parent.
- [x] 35. Reproduce #105, exercise new and legacy regression records and run repository checks.
  - Local verification on top of #258 passed strict checks, typecheck, lint, formatting, 1,033 Bun tests and 55 PC CI tests. With the saved baseline from bookmark-save #105, replay identified tests/test_archive.py only on the repaired revision.
  - Production verification requires a separate worker and dashboard rollout after merge.
- [x] 36. Test independent recovery after a shared timeout, restart and stale reservations.
- [x] 37. Verify screened source recovery, no disclosure, concurrent changes and changed PRs.
- [x] 38. Test orphaned source admission, supersession, human review and drift.
- [x] 39. Verify fresh group reviews, overlap and size limits, active batches and restarts.
- [x] 40. Verify no-PR follow-up once, restart safety, task changes, shared suggestions and Great.
  - Local checks on d10eec1 passed the frozen install, strict Biome checks, typecheck, 1,039 Bun tests and 55 dispatcher tests. Production verification follows the checked worker rollout. The separate UI rollout is independent.

## Agent decisions for pending suggestions

- [x] 41. Verify the agent sees the cited PR and the dashboard distinguishes its status from a block.
- [x] 42. Verify subscription decisions under saturation, rotation, restart and the final capacity check. Run local quality gates.

Local verification for 41–42 on b2cd60a passed with Bun 1.4.5, frozen install, Biome, typecheck, 1,043 Bun tests and 55 PC CI tests. The browser tests required a local listener outside the sandbox. Verify both images after the checked release and confirm new selection receipts in production.

- [x] 43. Verify exact no-change follow-up, lost delivery, stale snapshots, unrelated updates, protected scope and no additional approval.

Local verification for 43 on c80f5e1 passed with Bun 1.4.5, frozen install, Biome, typecheck, 1,044 Bun tests and 55 PC CI tests. Check the separate follow-up receipt after deploying the verified worker.

- [x] 44. Verify recovery for capped target comparisons and omitted concurrent patches, including malformed trees, changed paths, corrupt blobs, unexpected totals and screened text.

Local verification for 44 on e955ead passed with Bun 1.4.5, frozen install, Biome, typecheck, 1,046 Bun tests and 55 PC CI tests. Read-only comparison checks passed on a 300-file target and on an omitted 1,289-addition, 150-deletion test patch. Check live reviews after deployment.

- [x] 45. Verify current project membership and exclusive pickup with a concurrent import removal.
- [x] 46. Verify CLI timeouts, worker shutdown, pending reviews and refreshes, and run the repository gates.

Local verification for 45–46 passed on Bun 1.4.5 with a frozen install, Biome, typecheck, 1,058 Bun tests and 55 PC CI tests. A clean worker exited successfully on each signal and both temporary databases passed integrity checks. Verify the published image, replica and first tick separately in production.

- [x] 47. Test removal and restoration of the batch list with an already bound selector.

- [x] 48. Verify shared subscription waits, per-trigger backoff, safe recovery and dashboard guidance. Run repository checks.

Local verification for 48 passed with Bun 1.4.5, frozen install, Biome, typecheck, 1,070 Bun tests and 55 PC CI tests. A temporary copy including PR #274 at 5b80b7e also passed typecheck and 321 focused tests. The provider responses were simulated. No live trigger or deployment was performed.

- [x] 49. Verify Stitch integration hardening fixes (read-only policy guard, polling halt on shared cooldown, `Retry-After` persistence in `loop_effect_retries` and `loop_dismissals`, response-time cooldown anchors, terminal `refused` messages across `LoopCycle` and `LoopReview`, real `LoopCycle.advance()` approval persistence, specs, and dashboard help). Run repository checks.

Local verification for 49 passed with Bun 1.4.5, Biome (`247` files clean), `tsc --noEmit`, `1,106` Bun tests across `65` files, and `56` PC CI Python tests. Provider responses were simulated; no live trigger or deployment was performed.

- [x] 49 follow-up. Exercise concurrent errors, preflight and pagination cooldowns, changed import branches, malformed responses and dismissal controls. Verify operator guidance and run repository checks.

Local verification for the follow-up passed with Bun 1.4.5, frozen install, Biome, typecheck, 1,113 Bun tests and 56 PC CI tests. The full Bun suite ran in an isolated checkout. Stitch requests used simulated responses. No production rollout.

## Project review preferences

- [x] Route review and scope through the saved preference without replay.
- [x] Apply and verify the rolling local limit and usage counts.
- [x] Document behavior and local validation.

Verified locally with Bun 1.4.5, frozen dependencies, Biome, TypeScript, 1,140 Bun tests and 56 offline PC tests. Chromium preview covered project selection, section navigation, save and reload, switching back from the batch model selector, unsaved edits and widths from 320 to 1350 px. Provider calls were simulated. No deployment or production setting change.

## Loop providers by role

- [x] Implement and test provider controls.
- [x] Verify documentation and local gates. Track rollout separately in the PR delivery.

Local checks covered 1,146 Bun tests and 56 PC CI tests. A Chromium preview verified switching all six projects, keeping one role unchanged, reloading and individual settings at widths from 320 to 1350 px. Production activation requires updating the PC service between jobs before selecting the new roles.

## Recovery from stalled reviews

- [x] Verified timeout consent, late results, restart safety, Codex handoff, CI expiry, linked PR actions and dashboard states. Local checks passed with 1,150 Bun tests, 56 PC CI tests, Biome and TypeScript.

Production rollout is separate. Deploy worker and dashboard after CI and verify the existing batch without requesting a retry.

## Interactive preemption of background Loops inference

- [x] Preempt in-flight direct API inference (`loopOpinion()`) on **Actualizar loops** (`requestSync()`) and accepted manual Loops mutations (`queued`, `saved`, `retried`, `cancelled`) while preserving single-writer serialization and Stitch sync coalescing.
- [x] Roll back uncommitted `loop_decisions` (`result IS NULL`) and `loop_effects` (`unknown`) claims on cooperative abort while preserving `loop_model_calls` budget accounting, keeping real timeouts unconfirmed, and letting already-sent Claude routine triggers finish within their 30-second timeout.
- [x] Update the Loops spec, implementation plan, spec index, README operator guide, and dashboard help (`#help`) to document preemption behavior, `loop_model_calls` accounting, and in-flight routine completion.

Local verification passed with Bun 1.4.5, Biome (`250` files clean), TypeScript (`tsc --noEmit`), `1,167` Bun tests (`18,072` assertions across `66` files), and `56` PC CI Python tests. Provider responses were simulated; production worker and dashboard rollout is separate.

## Automatic progress across projects

- [x] Verify four independent project checks, a lower configured limit and one wake per fresh admission after release.
- [x] Verify rotation under simultaneous direct and subscription budgets.
- [x] Reproduce the blocked recovery cycle and test admission with current evidence.
- [x] Check the displayed waits, operator documentation and repository gates.

Verified locally with Bun 1.4.5, frozen dependencies, Biome, TypeScript, 1,325 Bun tests and 73 offline PC CI tests. The tests simulated provider responses. Production rollout and verification remain separate.

- [x] Reproduce a suppressed repair, test same-head deduplication across restarts, saturated capacity and automatic start resumption.
- [x] Limit the one-batch rule in criterion 33 and its plan to legacy writers without the shared planner.

## Shared repository turn

- [x] Serialize project work across timers, including PC pickup and scope evaluation. Verify batch grouping, sequential Loop approvals and independent projects locally. Worker deployment remains separate.

## Review of withdrawn test edits

- [x] Exercise distinct assertions, missing historical evidence, current edits, renames and unchanged tests. Verify evidence remains advisory, with no change to review, repair or CI authorization.

## Parameterized interaction tests

- [x] Verify rejected cases, new inputs, repeated and reordered values, missing historical evidence, disabled tests and incomplete callbacks.
- [x] Verify a confirmed reminder can reach fresh review only for previously missed evidence on the matching component.

- [x] Verify pytest literal messages, old baselines, a change of quoting, duplicate checks, missing comparisons, incomplete guards and removal of message validation.

## Shared project turns

- [x] Verify that manual and automatic task starts still use Loop capacity while another project occupies the only PR turn (20).

- [x] Pin each verified workspace, including the renamed repository, at migration. Revalidate imports on restart, preserve removals and refuse stale membership during pickup.

## Independent task selection

- [x] Verify an independent start with two parked sources and no start during active CI, a pending retry or an unresolved dispatch.

## Pending regression evidence on a completed task

- [x] Reproduce and cover the missed reminder on a reviewed revision, with single delivery and no CI, merge or task changes on insufficient evidence.

- [x] Exercise a saved wait after a delayed publication window on both the original and a new base. Check one delivery, no session replay and no reminder with missing proof.

## Independent PR review and evidence renewal

- [x] Exercise exact expiry, renewal, no duplicate inference, read-only dispatch and withdrawn edits with and without functional tests.

Local verification passed on Bun 1.4.5 with the frozen install, strict Biome checks, typechecking, 1,452 Bun tests and 105 PC CI tests. Production rollout is verified separately.

## Consistent project imports

- [x] Verify identical capabilities for migrated, new and reimported projects across restarts.
- [x] Verify safe removal and recovery for paused or conflicting registrations.
- [x] Exercise consistent project selection, CI and runner policy across the worker, panel and PC.
- [x] Update operator guidance and run the offline checks.

Verified locally on develop `f7311e8e` with Bun 1.4.5, frozen dependencies, strict Biome, TypeScript, 1,470 Bun tests and 107 offline PC tests. The import scenarios use simulated Stitch and GitHub responses. Deploy the worker, dashboard, PC agent and routing timer together during a separate rollout.

## Shared project and review workflow

- [x] Verify import, removal, reimport and restart, a fresh PC review without remote credentials, and switching providers during an outstanding review.

## Review module boundary

- [x] Check the source boundary, public settings, private snapshot scope, dashboard asset bundle and offline PC dispatcher. Verified locally with Bun and the offline Python suite. Deployment is verified separately after merge.

## Repository picker

- [x] Verify mixed selections, stale edits, authorization loss and restart against the public catalog and dashboard.
- [x] Verify search, visible-only selection, hidden edits, disabled rows and confirmation in the browser harness. Check the local preview in Chromium at 375 and 1250 pixels.
- [x] Update panel help, README and the architecture index. Render the Mermaid diagram locally.

Local verification uses simulated workspace and GitHub data. Live verification reads membership without saving a new selection.

## Read-only inspection and base-branch advice

- [x] 50. Verify `baseBranch` preservation, read-only write blocking when `baseBranch !== "develop"` or registration denies writes, base-branch PR matching, and backward-compatible API verdicts (`suggest` for clean read-only alternatives; only `suggest`/`review`/`reject`/`stale` emitted) in `src/loop-apps.test.ts` and `src/loops.test.ts`.
- [x] 51. Verify read-only `Solo lectura` derivation from API `suggest` (display, ordering, search, and filters), `Ver detalle` / `Detalle de solución` modal, sidebar/capacity/consolidated alert UI, `advisorHelp()` copy, and `README.md` / spec alignment in `src/dashboard-loops-readonly.test.ts`.
