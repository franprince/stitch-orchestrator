# Deferred worker rollout

- [x] 1. Test exclusive ownership, migration and compatibility.
- [x] 2. Verify history, push evidence, checksum and image selection.
- [x] 3. Guard admission, idle reservation, restart and PC claims.
- [x] 4. Exercise authenticated controls and update operator help.
- [x] 5. Simulate deployment, failed health, rollback and interrupted requests.
- [x] 6. Fix the review findings: journal order, cancelled push checks, independent PC queues, reviews and nightly queueing while draining, the drain limit and the release history after a reserved start.
- [x] 7. Exercise pending PC batches, admission deadlines and delayed nightly timeouts.
- [x] 8. Verify packaged inputs, mixed push outcomes, failed downloads, independent queue reads and replica recovery.
- [x] 9. Check help, backup and recovery instructions against the socket and controller.
- [x] Run local checks and compare the implementation with the docs.
- [x] 10. Reject managed work during reservations, stop new batches and dependency PRs during drain, and alternate CI pickups.
- [x] 11. Recover missed nightly windows after a reserved restart.
- [x] 12. Cover late replica changes, lost rollback acknowledgements and cache eviction. Verify the updated documentation and run local checks.
- [x] 13. Recheck Loop starts, CI waits, dependency activity and Codex acknowledgements.
- [x] 14. Verify volume ownership, final target, timer interleaving, journals and manual changes.
- [x] 15. Revalidate cancelled checks and document the operator procedure. Run local verification before publishing.
- [x] 16. Roll back a replica that never starts, keep the timeout of held releases and renew the candidate while newer checks are pending. Test each case and update the guide.
- [x] 17. Fix the fifth review: accepted Loop orders, retries during a drain, held time behind a refused turn, and the failed-start marker after a Dokploy error or a forged journal.
- [x] 18. Verify late runner recovery, held releases, removed workspaces, cached heartbeats, both journals and manual recovery instructions.
- [x] 19. Check the receipt and reservation after a late Loop reply, clear old workspace markers and verify the manual retry error in the API response and the visible modal before reopening.
- [x] 20. Unify degraded rollout alert severity (`reverted` and `offline`) across `#worker`, `Worker → Estado` and `#tareas`, add regression tests, and update operator docs, dashboard help and specs.

## Local verification

On develop with #228, Bun 1.4.5 passed the frozen install, Biome, lint, formatting, typecheck and 1,678 tests. All 163 PC tests passed. Regression cases cover a completed and a pending PC job during drain, the five-minute boundary, a nightly with a 15-minute timeout after a 20-minute wait, failed downloads, mixed workflow outcomes, replica replacement and lost SSH access.

The new tests cover a reservation acquired during GitHub reads, late Loop receipts, continuous demand on both CI queues, drain during batch planning and a second dependency PR in the same scan. They verify one snapshot per volume, filtering of foreign requests, and fallback to separate reads for older workers. Simulated restarts cover missed nightly windows, including manual-only and weekly schedules. Controller tests exercise a missing cached image, replacement and token loss after selection, and a lost reply after rollback without a second deployment.

Seven more Bun tests cover both Loop submission paths, CI waits during a catalog outage, late Codex answers, expired group claims, dependency expiry and manual replacement. Nine more PC tests cover failed jobs in cancelled runs, reruns during download or selection, interrupted timers in both orders, volume ownership, malformed journals, target drift before dispatch and during recovery, and removal of stale notices.

For the fourth review, Bun 1.4.5 passed the frozen install, Biome, typecheck and 1,686 tests, and all 167 PC tests passed. Three Bun tests cover manual and maintenance releases held for 20 minutes with a 15-minute timeout, queued before and during the drain, a release queued just before a reservation, and eight heartbeats that keep the candidate, its deadline and the 60-minute limit. Four PC tests cover a replica that is missing or starting across two windows, failed starts interleaved with lost SSH, the verdict for each mix of Docker reports and outages, and six timer runs with pending checks. The socket test sends the heartbeat through the control server. The container builds and smoke tests were not repeated for this change.

For the fifth review, the same checks passed with 1,687 Bun tests and 167 PC tests. The held-release test now refuses the release turn during the drain, as the service does. New cases cover a manual retry and a runner recovery during a drain, an accepted Loop order before the reservation, a Dokploy failure between two failed-start windows and five forged marker values.

For the follow-up review, Bun 1.4.5 passed the frozen install, Biome, lint, formatting, typecheck and 1,687 tests on the branch. A temporary integration with develop at `45b99cb6` passed 1,699 Bun tests. Both runs passed 169 PC tests. Regression cases cover a drain or expiry during GitHub reads, first hold, workspace removal and reimport before and after the Stitch reply, the retry message during drain, uncertain sends, failed cache checks and invalid journals in either timer. Valid abbreviated UI receipts and legacy worker records remain readable. Both Docker smoke tests passed locally with isolated containers.

Both production Dockerfiles built locally. The offline worker smoke test exercised a busy PC claim, container replacement, reservation continuity and resumed work while the maintainer stayed up. The dashboard smoke test kept a live batch through a failed UI replacement and rollback. A unit test covers the release history trigger after a reserved start. Dokploy requests, health failures and remote history used simulated responses. Production activation remains pending.

For PR #450 (unified degraded rollout alert severity across `#worker`, `Worker → Estado` and `#tareas`, plus operator docs, dashboard help and spec updates), Bun 1.4.5 passed `bun run check`, `bun run typecheck`, the full Bun test suite (`src/dashboard-ui.test.ts`, `src/dashboard-rollout-alerts.test.ts`, `src/dashboard-assets.test.ts` and all other suites) and `bun run test:pc-ci` (178 PC tests). Desktop and mobile screenshots in headless Chrome verified `reverted` and `offline` states across `#tareas` and the `Estado` modal. Production rollout remains tracked separately below.

## Rollout

- [ ] After approval, finish active orchestrator work, split the installations and verify both registries and volumes.
- [ ] Verify the initial pinned image, dry run the controller and test a deferred release with real traffic before leaving the timer enabled.
