# Specifications

| Date       | Slug                                                                | Status | Summary                                                                                              |
| ---------- | ------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------- |
| 2026-12-22 | [loops-to-great](2026-12-22-loops-to-great/spec.md)                 | Done   | Rotate Loop verification across projects and reassess queued recoveries against current PR findings. |
| 2026-12-23 | [resilient-releases](2026-12-23-resilient-releases/spec.md)         | Done   | Configure publishing per project and recover verified release work without duplicating it.           |
| 2026-12-23 | [deployment-status](2026-12-23-deployment-status/spec.md)           | Done   | Show production deployment modes and results alongside releases.                                     |
| 2026-12-23 | [Release PC CI](2026-12-23-release-pc-ci/spec.md)                   | Done   | Verify private Asaichi release PRs and post-merge checks after billing refusals.                     |
| 2026-12-23 | [Managed PRs](2026-12-23-managed-prs/spec.md)                       | Done   | Retry approved sources once after timeout while holding siblings with confirmed defects.             |
| 2026-12-23 | [Dependabot maintenance](2026-12-23-dependabot-maintenance/spec.md) | Done   | Review dependency changes and merge verified updates on develop.                                     |
| 2026-12-23 | [Managed CI](2026-12-23-managed-ci/spec.md)                         | Done   | Group compatible Bookmark Save PRs and choose the runner for direct CI per project.                  |
| 2026-12-24 | [Custom CI](2026-12-24-custom-ci/spec.md)                           | Done   | Measure job timings, size CI guests and retry confirmed thermal test timeouts.                       |
| 2026-12-24 | [Dashboard overview](2026-12-24-dashboard-overview/spec.md)         | Done   | Separate running work, waits, project capacity and logs. Show settings, CI, reviews and help.        |
| 2026-12-24 | [Independent dashboard](2026-12-24-independent-dashboard/spec.md)   | Done   | Automate verified dashboard-only releases with rollback and keep the worker manual.                  |
| 2026-12-24 | [Bounded repo sync](2026-12-24-bounded-concurrent-sync/spec.md)     | Done   | Bound CLI repository sync concurrency with failure isolation and in-memory write ordering.           |
| 2026-12-25 | [Batch planner](2026-12-25-batch-planner/spec.md)                   | Done   | Inspect PRs in order and let unrelated work advance during confirmed PR-only waits.                  |
