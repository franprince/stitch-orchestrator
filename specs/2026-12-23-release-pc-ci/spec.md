# Private release CI fallback for Asaichi Coffee

Status — Done

Rollout — [Pending verification](tasks.md#rollout)

Fran approved extending the existing PC fallback to Asaichi release PRs after four hosted checks on #353 received billing refusals before any job started. This extends Stitch release recovery and Asaichi's platform and operations spec.

## Acceptance

1. Run hosted CI first. For the private owner repository only, accept a single retry after the PC confirms every failed required job was refused for billing with no steps and no runner.
2. Verify the recorded release, open PR, release branch, current main, develop and head commits, workflow and attempt. No forks, unrelated branches, paused projects, stale inputs or duplicate dispatches.
3. Run Verify, Security audit, Integration tests and Container image in disposable VMs. Require fresh successful evidence from the exact PR, base, head and run. Real failures and missing checks remain blocking.
4. Preserve develop routing and the production backup, deployment and smoke checks. Test on #353 in refresh-only mode. No merge to main or automatic re-review.
5. For the matched private Asaichi release PR fallback, mark the release failed as soon as a required job is verified to have run and finished with a failure. Allow develop batches to resume even with other jobs queued. Do not cancel jobs, retry or merge. Incomplete CI without a confirmed failure retains the configured timeout.

## Spec refinement

declined

## Post-merge extension · December 24

Fran authorized the same billing fallback after the merge, including verification of nightly-2026-12-23 (#353). Limit it to the latest failed Asaichi production check, with a current main tip and exact private merged release PR and parents. Verify the two complete main push attempts and their billing annotations. Reject actual failures, skipped jobs, ambiguity, paused projects, stale releases and gated deployment.

Use an isolated verification ref based on the immutable merge. Preserve the four store jobs and run the production readiness and smoke steps last. Pin every checkout to the merge and migration comparison to the original base. Never publish, trigger a backup, roll back or change main. Reserve one ref per pair of source attempts. Before recording success, check the exact run, workflow, jobs, steps and release again. Keep the original failures visible in GitHub and retain the successful evidence in Stitch.

## December 29 · Runner disconnects

Fran authorized automatic recovery of the failed nightly release. A failed CI result still frees develop immediately. During the original release window the owner PC can investigate the latest scheduled Asaichi release if its fallback failed. Require the exact billing proof and a GitHub runner-loss annotation for every failed job, with no failed step. A separate cancelled job in the same attempt may accompany the disconnect only with the exact GitHub timeout annotation for that job, executed steps and no step failure. Never retry a standalone timeout or manual cancellation. Finish outstanding jobs on the original attempt before deciding. Real failures, ambiguous evidence, paused projects and stale PRs cannot trigger recovery.

Allow one automatic full rerun of that exact PC workflow. Record the reservation in Stitch and the dispatch on the PC before sending it. After a restart or uncertain response, wait for evidence. Never combine attempts. All four required jobs must run successfully on the new attempt before the normal release checks can publish. A changed develop must pass the normal refresh and CI process.

## Resume production verification

On a user-controlled resume the PC must rediscover the current eligible release, reuse the saved verification run, finish missing jobs and report the five verified results. A pause or replacement clears the old poll timer. Temporary capacity or transport failures must be checked again on a normal poll. Keep the longer delay for invalid evidence. Never issue a resume command, manually move PRs or repeat a ref creation to recover a result.

## One approved production recheck

Fran authorized a single full recheck of the existing production run for Asaichi #536 after a failed frontend assertion during a thermal stop. Scope authorization to the released merge and run ID. Keep the default blocking behavior for other releases. The first attempt must show a failure only in the Verify command, three passing store jobs and unexecuted smoke. The dispatcher must reserve a single full rerun, respect live controls and recover its receipt across restarts. An ambiguous response cannot cause another write.

Only five complete, fresh successes on attempt two, including smoke, can finish that retry. The worker must independently verify the first failure, pinned workflow, jobs, current merge, authorization and controls before saving success. Preserve the original evidence. Do not alter a PR, publish again, change a pause or combine jobs across attempts.

If Verify fails while a parallel store job is still queued on that authorized second attempt, let the remaining independent jobs finish. Never supply a runner for dependent smoke after a failure. A failed attempt remains failed and cannot create another retry.
