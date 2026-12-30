# Stitch tasks

- [x] Pin eligible release evidence and require fresh results.
- [x] Expose only verified requests and extend the PC dispatcher.
- [x] Exercise failure, identity and retry cases and run the full gates.
- [x] Prepare deployment and refresh-only verification instructions.
- [x] Verify billing, pin the merge, generate the workflow and dispatch once.
- [x] Check evidence, pause and concurrent changes on completion. Test offline.
- [x] Verify that an executed fallback job failure frees develop while other jobs are queued, with no cancellation, retry or merge. Check the timeout path without a confirmed failure. Local checks passed with 1,326 Bun tests, 73 PC CI tests, TypeScript and Biome.

Local verification passed with Bun 1.4.5, including the worker gate and PC tests. The operational rollout requires the new worker command and matching PC agent. Verify the live release after both updates.

- [x] Verify runner-loss evidence, durable reservation, isolated full rerun, fresh jobs and safe rejection paths.

Local verification passed with 1,332 Bun tests, 85 PC CI tests, Biome and TypeScript. Production recovery is verified separately against GitHub and the running service.

- [x] Reproduce the mixed interruption and reject a standalone timeout, changed duration, withdrawn evidence and failed steps.

- [x] Verify automatic resumption of a partially completed production run and bounded scheduling after transient errors.

Local verification passed with 1,335 Bun tests, 97 PC CI tests, Biome and TypeScript. The offline replay used an existing receipt with one passing job, a pause, delayed smoke registration and a lost completion response. Verify the five live job results and the release record separately after the operator resumes Stitch.

- [x] Verify the merge-specific permit and preserve all existing pause and eligibility guards.
- [x] Exercise one full automatic rerun, uncertain dispatch, replay prevention and independent five-job completion on attempt two.

Local checks passed with 1,369 Bun tests, 100 PC tests, TypeScript and Biome. A read-only check matched the first attempt against both validators. The live rollout must separately confirm the second attempt and the saved release state.

- [x] Allow outstanding independent jobs to finish on the same authorized second attempt after a Verify failure. Preserve smoke dependencies and the release gate.

Local checks passed with 1,373 Bun tests, 101 PC tests, TypeScript and Biome. The read-only replay selected an independent runner on attempt two. The failed Verify result still prevents completion.

## Rollout

- [ ] Install the dispatcher and confirm the matching worker is active. Record the [post-merge verification](spec.md#resume-production-verification) run and attempt, all five results (four store jobs and smoke) and the matching saved release record. The four release PR jobs alone cannot establish post-merge success.
