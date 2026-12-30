# Deferred worker rollout

- [x] 1. Test exclusive ownership, migration and compatibility.
- [x] 2. Verify history, push evidence, checksum and image selection.
- [x] 3. Guard admission, idle reservation, restart and PC claims.
- [x] 4. Exercise authenticated controls and update operator help.
- [x] 5. Simulate deployment, failed health, rollback and interrupted requests.
- [x] Run local checks and compare the implementation with the docs.

## Local verification

Bun 1.4.5 passed the frozen install, Biome, typecheck, 1,615 Bun tests and 122 PC tests. Both production Dockerfiles built locally. The offline worker smoke test exercised a busy PC claim, container replacement, reservation continuity and resumed work. The dashboard smoke test kept a live batch through a failed UI replacement and rollback. The worker rollback and remote history checks used simulated Dokploy responses.

## Rollout

- [ ] After approval, finish active orchestrator work, split the installations and verify both registries and volumes.
- [ ] Verify the initial pinned image, dry run the controller and test a deferred release with real traffic before leaving the timer enabled.
