# Specifications

**Status** tracks implementation. **Done** records completed implementation and local verification. Check the rollout record separately for installation and live verification.

| Date       | Slug                                                                | Status | Summary                                                                                    |
| ---------- | ------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------ |
| 2026-12-22 | [loops-to-great](2026-12-22-loops-to-great/spec.md)                 | Done   | Import every project through one verified registry and share it across all workflows.      |
| 2026-12-23 | [resilient-releases](2026-12-23-resilient-releases/spec.md)         | Done   | Configure publishing per project and recover verified release work without duplicating it. |
| 2026-12-23 | [deployment-status](2026-12-23-deployment-status/spec.md)           | Done   | Show production deployment modes and results alongside releases.                           |
| 2026-12-23 | [Release PC CI](2026-12-23-release-pc-ci/spec.md)                   | Done   | Verify private Asaichi release PRs and post-merge checks after billing refusals.           |
| 2026-12-23 | [Managed PRs](2026-12-23-managed-prs/spec.md)                       | Done   | Retry approved sources once after timeout while holding siblings with confirmed defects.   |
| 2026-12-23 | [Dependabot maintenance](2026-12-23-dependabot-maintenance/spec.md) | Done   | Use the shared import registry and project turns for dependency updates.                   |
| 2026-12-23 | [Managed CI](2026-12-23-managed-ci/spec.md)                         | Done   | Select grouped or individual CI by policy and verified capability for every import.        |
| 2026-12-24 | [Custom CI](2026-12-24-custom-ci/spec.md)                           | Done   | Measure job timings, size CI guests and retry confirmed thermal test timeouts.             |
| 2026-12-24 | [Dashboard overview](2026-12-24-dashboard-overview/spec.md)         | Done   | Show PR turns separately from Loop tasks alongside project cards and GitHub merges.        |
| 2026-12-24 | [Independent dashboard](2026-12-24-independent-dashboard/spec.md)   | Done   | Automate verified dashboard-only releases with rollback and keep the worker manual.        |
| 2026-12-24 | [Bounded repo sync](2026-12-24-bounded-concurrent-sync/spec.md)     | Done   | Bound CLI repository sync concurrency with failure isolation and in-memory write ordering. |
| 2026-12-25 | [Batch planner](2026-12-25-batch-planner/spec.md)                   | Done   | Prioritize verified CI and reviews. Finish one PR or batch per project in parallel.        |
| 2026-12-30 | [Deferred worker](2026-12-30-deferred-worker/spec.md)               | Done   | Isolate orchestrator PRs and replace an idle worker after verification.                    |

## Outstanding rollout checks

| Feature                                                    | Rollout                    | Evidence needed to close the task                                                             |
| ---------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| [Release PC CI](2026-12-23-release-pc-ci/tasks.md#rollout) | Pending verification       | Confirm the dispatcher installation, five post-merge job results and matching release record. |
| [Custom CI](2026-12-24-custom-ci/tasks.md#rollout)         | Pending next image refresh | Build and smoke-test a separate runner image before switching.                                |
| [Worker](2026-12-30-deferred-worker/tasks.md#rollout)      | Pending installation       | Verify separate registries, initial images, deferred deployment and recovery.                 |

Record live evidence in the linked checklist before updating the rollout status here and in the feature spec. An unlisted feature has no rollout claim in this table.

## Architecture

The [operator guide and diagram](../README.md#arquitectura) show the flow from selection to merge. These contracts govern new work and supersede earlier rollout examples that refer to specific repositories or reviewers. An example records the installation that exposed a problem. Only verified capabilities, explicit permissions and current evidence can change the decision.

| Boundary                                                                                 | Contract                                                                                                          | Regression coverage                                                                                                      |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| [Selection and membership](2026-12-22-loops-to-great/spec.md#repository-picker)          | A verified selection commits once to SQLite. Consumers read the same membership after a restart.                  | [Catalog](../src/loop-apps.test.ts), [imports](../src/project-imports.test.ts) and [dashboard](../src/dashboard.test.ts) |
| [Project scheduling](2026-12-25-batch-planner/spec.md#project-identity-and-capabilities) | One PR or batch per project from selection through merge. PR work and independent Loop tasks use separate limits. | [Planner](../src/project-planner.test.ts) and [batches](../src/project-batch.test.ts)                                    |
| [Review and recovery](2026-12-23-managed-prs/spec.md#review-adapters-and-receipts)       | Resolve roles at dispatch. Keep receipts bound to the original request, including after a settings change.        | [Manual requests](../src/review/manual.test.ts) and [module boundary](../src/review/boundary.test.ts)                    |
| [Integration CI](2026-12-23-managed-ci/spec.md#integration-gate)                         | The gate evaluates current evidence. The worker owns transitions and protected writes.                            | [Gate](../src/integration-ci.test.ts), [profiles](../src/project-profiles.test.ts) and [PC](../src/pc-ci.test.ts)        |
| [Deployment observation](2026-12-23-deployment-status/spec.md#configured-targets)        | The host collects status for configured applications. Only the release process can authorize deployment.          | [Collector](../tools/deployments/collect.sh) and [operator checks](2026-12-23-deployment-status/tasks.md)                |

To extend the system, start at the boundary that owns the decision. Keep the membership registry, installation profiles and review settings independent. A profile does not enroll a project. Enrollment cannot grant branch preparation, a PC fallback or release rights on its own.
