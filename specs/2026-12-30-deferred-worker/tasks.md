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

## Local verification

After the rebase onto develop, Bun 1.4.5 passed the frozen install, Biome, lint, formatting, typecheck and 1,662 tests. All 133 PC tests passed. Regression cases cover a completed and a pending PC job during drain, the five-minute boundary, a nightly with a 15-minute timeout after a 20-minute wait, failed downloads, mixed workflow outcomes, replica replacement and lost SSH access.

Both production Dockerfiles built locally. The offline worker smoke test exercised a busy PC claim, container replacement, reservation continuity and resumed work while the maintainer stayed up. The dashboard smoke test kept a live batch through a failed UI replacement and rollback. A unit test covers the release history trigger after a reserved start. Dokploy requests, health failures and remote history used simulated responses. Production activation remains pending.

## Rollout

- [ ] After approval, finish active orchestrator work, split the installations and verify both registries and volumes.
- [ ] Verify the initial pinned image, dry run the controller and test a deferred release with real traffic before leaving the timer enabled.
