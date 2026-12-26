# Specifications

| Date       | Slug                                                                | Status | Summary                                                                                              |
| ---------- | ------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
| 2026-12-22 | [loops-to-great](2026-12-22-loops-to-great/spec.md)                 | Done   | Run Loops with role preferences, usage controls, stalled-review recovery and interactive preemption. |
| 2026-12-23 | [resilient-releases](2026-12-23-resilient-releases/spec.md)         | Done   | Configure publishing per project and recover verified release work without duplicating it.           |
| 2026-12-23 | [deployment-status](2026-12-23-deployment-status/spec.md)           | Done   | Show production deployment modes and results alongside releases.                                     |
| 2026-12-23 | [Release PC CI](2026-12-23-release-pc-ci/spec.md)                   | Done   | Verify private Asaichi release PRs and post-merge checks after billing refusals.                     |
| 2026-12-23 | [Managed PRs](2026-12-23-managed-prs/spec.md)                       | Done   | Maintain PRs and recover routine reviews and interrupted CI on approved candidates.                  |
| 2026-12-23 | [Dependabot maintenance](2026-12-23-dependabot-maintenance/spec.md) | Done   | Review dependency changes and merge verified updates on develop.                                     |
| 2026-12-23 | [Managed CI](2026-12-23-managed-ci/spec.md)                         | Done   | Automatically check managed projects and recover verified billing failures.                          |
| 2026-12-24 | [Custom CI](2026-12-24-custom-ci/spec.md)                           | Done   | Recover billing refusals for private PRs and post-merge checks across managed projects.              |
| 2026-12-24 | [Dashboard overview](2026-12-24-dashboard-overview/spec.md)         | Done   | Show project settings, CI, Loop verification and confirmed batch retries.                            |
| 2026-12-24 | [Independent dashboard](2026-12-24-independent-dashboard/spec.md)   | Done   | Automate verified dashboard-only releases with rollback and keep the worker manual.                  |
| 2026-12-24 | [Bounded repo sync](2026-12-24-bounded-concurrent-sync/spec.md)     | Done   | Bound CLI repository sync concurrency with failure isolation and in-memory write ordering.           |
| 2026-12-25 | [Batch planner](2026-12-25-batch-planner/spec.md)                   | Done   | Inspect batch candidates concurrently with ordered consumption, early exit and pull reuse.           |
