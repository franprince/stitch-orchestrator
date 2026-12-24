# Dependabot maintenance

Fran authorized automatic review, correction, closure and CI-gated integration in registered projects, including future imports. Only verified same-repository Dependabot updates to develop are in scope. Keep publication, deployment, ordinary human PRs and unregistered projects separate.

## Acceptance

Use one subscription assessment per distinct update. Respect pauses, current reviews and the live target. Attempt bounded repairs. Close only demonstrably invalid or redundant updates. Merge only the reviewed head with fresh successful jobs. Missing, skipped or stale evidence is insufficient. Allow the private Asaichi fallback only after proven billing refusal, with a trusted workflow and disposable run-specific runners.

## Spec refinement

declined

## Bun lockfile repair

The first live review found a Bun update dropping glibc and musl metadata on unchanged native packages. A repair decision for a root bun.lock permits restoring those fields from the pinned target only where the entire package record otherwise matches. Preserve every resolution and integrity hash. Use a single expected-head commit, review the changed evidence and run fresh CI. Never execute package scripts in the worker.
