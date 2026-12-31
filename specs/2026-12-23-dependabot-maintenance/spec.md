# Dependabot maintenance

Status — Done

Fran authorized automatic review, correction, closure and CI-gated integration in registered projects, including future imports. Only verified same-repository Dependabot updates to develop are in scope. Keep publication, deployment, ordinary human PRs and unregistered projects separate.

## Acceptance

Use one subscription assessment per distinct update. Respect pauses, current reviews and the live target. Attempt bounded repairs. Close only demonstrably invalid or redundant updates. Merge only the reviewed head with fresh successful jobs. Missing, skipped or stale evidence is insufficient. Allow the private Asaichi fallback only after proven billing refusal, with a trusted workflow and disposable run-specific runners.

## Spec refinement

declined

## Bun lockfile repair

The first live review found a Bun update dropping glibc and musl metadata on unchanged native packages. A repair decision for a root bun.lock permits restoring those fields from the pinned target only where the entire package record otherwise matches. Preserve every resolution and integrity hash. Use a single expected-head commit, review the changed evidence and run fresh CI. Never execute package scripts in the worker.

## Diagnosing failed checks

Fran authorized subscription-based diagnosis, repair or closure and checked integration without manual approval. A failed job must actually have run against the reviewed PR, branch, base, head and current attempt. A billing refusal stays on the private runner path. Bind each diagnosis to the screened change and failed checks. Never forward raw job logs, write arbitrary model text, weaken CI, retry an ambiguous write or use an API-key model.

Codex may select a constrained package correction supported by the failing build, request manifest regeneration, or reject a proven incompatible update. The worker must recheck evidence and branch identity before acting, screen and review a changed diff, and require fresh successful CI before merge. A missing or inconclusive signal cannot authorize destructive action.

## Recovering inconclusive CI failures

Retry verified transient CI failures automatically with bounded backoff. When Codex cannot decide, use one independent, repository-scoped Claude routine. Retain subscription and quota boundaries. Equivalent attempts and restarts must never repeat a review. Require current evidence, the existing narrow action policy and fresh CI throughout. Exhausted or unverifiable work must release the queue and must never count as a successful check.

## Operator status and batch holds

Read project membership from the [shared import registry](../2026-12-22-loops-to-great/spec.md#one-import-registry). Reserve the same [project turn](../2026-12-25-batch-planner/spec.md#one-pr-or-batch-at-a-time) as other work. A live Loop selection defers new Dependabot reviews, including pickup of a previous PC offer. After 15 minutes of confirmed Loop inactivity this restriction lifts unless a batch is integrating. When Loop resumes, collect any dispatched result without starting another review or acting on the result until the project is available. Surface active Dependabot updates across all imports alongside all current `blocked` and `unresolved` updates (with closed-vocabulary failure reasons formatted in Spanish) and the last ten other recent outcomes in **Estado del servicio** under **Mantenimiento de Dependabot**. Auto-expand **Mantenimiento de Dependabot** whenever active, blocked, or unresolved updates exist. When a project has an active update deferring new batches (**Difiere lotes**) or blocked/unresolved PRs, show the clickable **Dependabot activo** / alert indicator across **Mapa de lotes**, **Sin lote**, and `#prs` so operators can open **Estado del servicio** with **Mantenimiento de Dependabot** expanded. Expire the batch-hold flag and **Dependabot activo** indicator automatically after three minutes without updates on the active record. Removing an imported app from Loops hides it from the dashboard view while preserving its `dependency_prs` history.
