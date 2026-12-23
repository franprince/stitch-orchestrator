# Private release CI fallback for Asaichi Coffee

Status — Done

Fran approved extending the existing PC fallback to Asaichi release PRs after four hosted checks on #353 received billing refusals before any job started. This extends Stitch release recovery and Asaichi's platform and operations spec.

## Acceptance

1. Run hosted CI first. For the private owner repository only, accept a single retry after the PC confirms every failed required job was refused for billing with no steps and no runner.
2. Verify the recorded release, open PR, release branch, current main, develop and head commits, workflow and attempt. No forks, unrelated branches, paused projects, stale inputs or duplicate dispatches.
3. Run Verify, Security audit, Integration tests and Container image in disposable VMs. Require fresh successful evidence from the exact PR, base, head and run. Real failures and missing checks remain blocking.
4. Preserve develop routing and the production backup, deployment and smoke checks. Test on #353 in refresh-only mode. No merge to main or automatic re-review.

## Spec refinement

declined
