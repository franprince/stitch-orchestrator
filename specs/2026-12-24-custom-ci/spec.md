# PC fallback for existing PR workflows

Status — Done

Rollout — [Pending next image refresh](tasks.md#rollout)

Fran authorized implementation, merge, deployment and verification across the managed registry including new imports. Keep private billing recovery on the PC and preserve GitHub as the first runner. Use existing PR jobs and required checks. Preserve manual production publication and existing review and API budgets. No arbitrary account scans or execution of a checkout on the host.

1. Discover compatible Ubuntu workflows on develop, preserving names, steps, conditions, dependencies and deployment jobs. Adapt only the PR trigger and runner selection through a verified setup PR. Exclude privileged or ambiguous configurations.
2. Admit only approved same-repository work from the active registry. Bind each billing refusal and retry to the PR, workflow, commits, attempt and exact jobs. Reserve once for all workflows. Exclude forks, public execution, stale commits and altered workflow definitions.
3. Require actual fresh checks in every workflow. Keep real failures on the existing diagnosis path. Support new imports without additional configuration, keep the standard template and release routes, and document unsupported cases.

## Spec refinement

Declined as requested.

## Post-merge extension, December 24

Fran requested the post-merge PC fallback for the rest of the private Stitch registry. Keep Asaichi's release path separate. Discover current develop and main merges of owner-integrated, same-repository PRs in the active registry. Check privacy and pauses again before every external effect. Do not change a project branch, trigger publication, run code on the host or replace native checks with synthetic success.

Require real hosted evidence first. When a managed project only has PR checks, run the approved template against the merge on an isolated verification ref. For existing push checks, match the real workflow, branch, merge, attempt, jobs and billing annotations. Support compatible read-only checks, excluding privileged or ambiguous workflows. Provide disposable JIT runners only after billing refusal. Record the verified result on the actual merge with a link to Actions. Reject incomplete inventories, skipped tests, stale commits, changed definitions, duplicate writes and ambiguous responses. Verify the rollout on Bookmark Save without pushing to its deploy branch.

## Queue storage

Only a successful initialization of all core worker tables may mark schema version 1. A read-only PC poll returns eligible requests oldest first. Any newer batch for a shared source PR in the same repository supersedes the request, regardless of its state.

## PC temperature during CI

Fran requested continuous monitoring, merge and rollout on the runner PC.
The startup check alone cannot protect a running VM. On this Intel host, the optional
systemd override must sample the hottest coretemp package every two seconds, including
during blocking operations. At 80 °C or on unreadable telemetry, pause the dispatcher
and its VM together. Leave unrelated services running. Apply the adaptive recovery policy below. Require
fresh samples after a monitoring gap. Log transitions, preserve the same job and leave
GitHub timeouts, billing evidence, approvals and external results unchanged.

## Adaptive capacity

Fran requested sizing according to available resources and autonomous verification of
Bookmark Save #167. On monitored hosts keep the dispatcher responsive without requiring
space for a new guest to resume an existing one. Keep the 80 °C stop, sensor failure
handling and process isolation. With a sustained service quota of at most one CPU allow
recovery after three readings below 76 °C across four seconds. Otherwise require one
minute below 70 °C. Require 1 GiB available to resume. Re-evaluate host load, available
RAM and service limits for each new VM. Bound guests to 1–4 vCPUs and 2–6 GiB in
512 MiB steps, reserving at least half of available host memory. Defer without
registering a runner on insufficient capacity. Never bypass a required check.

## December 29 · Runner continuity

Throttle before the 80 °C cutoff to preserve CI connections during sustained load. Allow short recovery intervals for existing work with safe readings and memory while retaining the full cooldown for new guests. Keep the hard stop at 80 °C and on unavailable telemetry. Exercise a live process group and verify the runner between jobs.

## Thermal test timeouts

Fran requested automatic retry, merge and deployment after Bookmark Save #167. On
private managed Loop PRs, including combined groups, allow one full rerun of the
same Actions run when the local JIT runner had a measured thermal stop overlapping
the failed test step for at least the reported timeout. Require timeout-only Vitest
errors, current commits, a trusted workflow, active policy and a cool PC. Do not
retry mixed failures, throttling alone, missing evidence or an unrelated run.
Keep the 80 °C cutoff. Attempt two must pass all gates independently.

## Per-job timings, December 29

Measure JIT, guest lifetime, cleanup and overlapping throttle and pause windows per runner. Resolve Actions queue and steps on demand by exact runner. Preserve credentials, retry evidence, thermal limits and dispatch outcomes, including failures. Missing metadata stays unknown.

## Dashboard logs

Fran requested visible CI logs on the dashboard. Provide time-ordered supervisor and job events, outcomes, step durations and links to full Actions logs. Restrict the hosted report to signed-in sessions and allow only structured timing fields and known event formats. Show stale or missing data explicitly.

A short cool interval can resume the monitored dispatcher and a running guest. Starting any new monitored CI guest requires a full minute of continuous thermal headroom in addition to all existing capacity checks. Check before JIT registration and again before starting the VM. Preserve full stops, limits, running jobs, actual CI results and one-shot retry proof.

## Early end to a thermal inspection

For every managed Loop PR and group, keep ten minutes as a maximum. When the PC verifies the exact failed first attempt and rules out a thermal timeout, resume normal failure handling on the next cycle. Unavailable or incomplete evidence keeps the bounded wait. Never count a negative decision as a passed check, authorize a rerun from it or reuse it for another job, commit pair or project.

## CI runtime follow-up

Reduce time per check without weakening the release or PC verification gates. New PC images should provide the media tools used by managed CI before a job starts.
