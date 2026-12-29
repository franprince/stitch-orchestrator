# Stitch tasks

- [x] Pin eligible release evidence and require fresh results.
- [x] Expose only verified requests and extend the PC dispatcher.
- [x] Exercise failure, identity and retry cases and run the full gates.
- [x] Prepare deployment and refresh-only verification instructions.
- [x] Verify billing, pin the merge, generate the workflow and dispatch once.
- [x] Check evidence, pause and concurrent changes on completion. Test offline.
- [ ] Install the dispatcher and verify all five jobs and the release record.
- [x] Verify that an executed fallback job failure frees develop while other jobs are queued, with no cancellation, retry or merge. Check the timeout path without a confirmed failure. Local checks passed with 1,326 Bun tests, 73 PC CI tests, TypeScript and Biome.

Local verification passed with Bun 1.4.5, including the worker gate and PC tests. The operational rollout requires the new worker command and matching PC agent. Verify the live release after both updates.

- [x] Verify runner-loss evidence, durable reservation, isolated full rerun, fresh jobs and safe rejection paths.

Local verification passed with 1,332 Bun tests, 85 PC CI tests, Biome and TypeScript. Production recovery is verified separately against GitHub and the running service.

- [x] Reproduce the mixed interruption and reject a standalone timeout, changed duration, withdrawn evidence and failed steps.
