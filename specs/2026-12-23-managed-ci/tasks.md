- [x] Verify the Bookmark Save PR workflow and both billing paths.
- [x] Verify enrollment, dispatch, current check requirements and rejection cases.
- [x] Document the dispatcher installation and prepare the rollout checks.
- [x] Verify conditional build tool installation for Go, Rust and Make on minimal runners.
- [x] Verify same-head recovery and preservation of repair holds.
- [x] Verify the managed PC confirmation and fresh CI after base changes.
- [x] Check slow runner pickup, stale acknowledgements, queue order and dispatch expiry.
- [x] Verify stale PR recovery with fresh approval and a pinned, non-forced branch update.
- [x] Cover unsaved refusals on repaired heads, mismatched PRs and bases, and jobs with executed steps.
- [x] Reproduce the missing workflow with and without an unstarted job. Test the update, exclusions and duplicate protection. Verify locally and document deployment status.
- [x] Verify failed-task recovery, mandatory PC confirmation, no repeated requests and completed-task admission.

Local verification on 2026-12-25 against develop at 527a45b passed the frozen install, Biome checks, typecheck, 1,023 Bun tests and 55 PC dispatcher tests. The worker change requires a separate manual rollout. The live Bookmark Save branch refresh was an operator action.

## Bookmark Save billing routing

- [x] Test direct admission, refusal, recovery and migration with the worker and PC agent.
- [x] Document installation and rollout checks separately from local verification.

The local tests simulate GitHub billing annotations, a queued job without an assigned runner, exact job confirmation, test failure, policy changes and expiration. Production verification separately requires a signed worker build, the pinned workflow on develop, an active user timer and a live direct job in the same run as the original request.

- [x] Simulate combined CI dispatch, restart, failed and stale checks, parent mismatches, source isolation, review holds and a successful merge. Verify live routing separately.
- [x] Verify an independent group can finish during an individual billing wait and that the original task resumes separately.

- [x] Verify that PC queue time does not consume the combined job budget.

## Pending direct runs

- [x] Reproduce pending workflow with queued job in both components and check that an assigned job cannot extend the pending wait.

## Keep an individual turn after a branch update

- [x] Verify review priority across branch synchronization, restart, rejected updates, expiry and a second push.
- [x] Check the order of existing individual work after a split and run the repository gates.

## Recover stalled Bookmark Save tasks

- [x] Compare the 23 outstanding PRs with task states, review decisions and actual job failures.
- [x] Reproduce and correct oversized, unchanged and missing evidence holds.
- [x] Verify offline checks, restart safety and the operator documentation. Biome and TypeScript passed with 1,373 Bun tests and 100 PC agent tests. Production rollout is tracked separately.

## Inline lint evidence after a reminder

- [x] Verify the eligibility of inline import restrictions against historical patches and reject false positives. Compared the original and current test in a read-only check on Bookmark Save.
- [x] Exercise fresh review, no replay and fail-closed recovery after a reminder. Updated operator docs and help. Biome, TypeScript, 1,376 Bun tests and 101 PC tests passed locally. Production verification remains separate.

## Keep independent reviews moving during CI

- [x] Verified a saturated review queue, invalid empty replies, eventual authenticated results and fair rotation. A malformed commit never grants approval.
- [x] Reproduced the active task transition after successful CI, expiry and revision changes. Operator guides and help updated. Biome, TypeScript, 1,385 Bun tests and 101 PC tests passed locally. The deployment is verified separately.

## Per-project runner override

- [x] Tested per-project choices, rejected unsupported modes, pauses, stale writes, manual routing and automatic expiry.
- [x] Verified Biome, typecheck, 1,389 Bun tests and 105 dispatcher tests. Documented timer installation and rollback. Production verification follows the merged release.

## Rebuild selections with stale test merges

- [x] Reproduced the stale first parent on compatible approved branches. No stale tree can be published, even when just one source is stale.
- [x] Exercised divergent ancestry, update gating, interruption, missing responses and fresh selection. Checked guides, Biome, TypeScript, 1,391 Bun tests and 105 PC tests locally. Production verification is separate.

## Completed PC review results in the Bookmark Save queue

- [x] Reproduce a saturated queue missing completed Codex decisions, then exercise head mismatches, incomplete and failed claims, two cycles of rotation and no automatic approval from ordering alone.
- [x] Keep the existing admission and CI checks intact. Update operator and PC documentation and panel help.

- [x] Verify exclusive group progress across polls, queued repairs and resumed selection.

- [x] Replay inherited tasks, restart, and PC offer admission after the last task completes.

- [x] Verify the scheduler hands fresh compatible offers to selection before unrelated work, still admits up to four members and lets repairs proceed when no group can form.

- [x] Exercise an approved individual followed by another repair, missing and unrelated approvals, workspace isolation, expiry and feedback admission through a restart.

## Shared project turns

- [x] Use the registry to select CI candidates and preserve verified workflow and runner restrictions. Resolve active groups by workspace.

## Group selection after an interruption

- [x] Reproduce a lost collection window and an unrelated repair taking a ready turn. Check recovery across a restart, changed inputs, stale waits, eligible individual checks and compatible alternatives.

## Independent PR review and evidence renewal

- [x] Verify queue availability and exclusion with actual task and review claims.

Local verification passed on Bun 1.4.5 with the frozen install, strict Biome checks, typechecking, 1,452 Bun tests and 105 PC CI tests. Production rollout is verified separately.

## Integration gate

- [x] Verify equivalent profiles under unrelated names, skipped jobs, stale inputs and replacement gate decisions.
- [x] Run offline PC dispatcher and worker tests. Exercise installation profiles independently of repository membership.
- [x] Document the default worker gate and the separate direct Loop exception for newly imported projects.

- [x] Verify that an old line exclusion cannot trigger a reduction request and that a large PR missing evidence can still receive one scoped reminder.

## Managed refresh and configured Loop batches

- [x] Test stale base refresh, changed inputs, five and fifteen members, capacity and individual selection.

## Hosted confirmation

- [x] Reproduce restricted hosted CI and bind its confirmation to the exact job.
- [x] Check complete independent results on the PC without dispatching work.
- [x] Verify expiry, negative evidence and operator instructions.
- [x] Reject contradictory states and verify that a pending read-only request allows rotation.

## Dashboard visibility for Bookmark Save batching and billing routing

- [x] Verify read-only `STITCH_PC_BILLING` polling (`auto` only, ETag, 404/expiry clearing, rate-limit respect), `loop_pc` `firstSeen` wait tracking, `bookmark_groups` / `reviewUntil` status descriptions, live in-dialog timer refresh, and zero changes to `tools/pc-ci/`.
- [x] Update operator guides (`README.md`, `tools/pc-ci/README.md`) and dashboard `#help` (`src/page.ts`) with exact labels, 5-minute warning behavior, refresh cadence, and lack of host telemetry. Production rollout remains separate from local verification.
