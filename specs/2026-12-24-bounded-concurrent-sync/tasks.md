# Bounded concurrent sync tasks

- [x] 1. Add `sync_order`, `Queue.beginSync`, and `BEGIN IMMEDIATE` sequence-guarded `Queue.replace` in `src/queue.ts`.
- [x] 2. Implement `createSyncer`, `DEFAULT_SYNC_CONCURRENCY`, and `parseSyncConcurrency` in `src/sync.ts` with bounded concurrency, failure isolation, and serialized commits.
- [x] 3. Wire `src/main.ts` to `createSyncer` and `SYNC_CONCURRENCY` while preserving CLI health, queue, and manual review dispatch behavior.
- [x] 4. Add deterministic latency, concurrency, isolation, persistent-ordering, README-parity, and spec-parity tests in `src/sync.test.ts`, and update `README.md` and `specs/INDEX.md`.

## Local verification

- Verified `bun test src/sync.test.ts src/queue.test.ts src/github.test.ts src/concurrency.test.ts src/sqlite-queries.test.ts` and `tools/pc-ci` unit tests (`20 tests OK`).
- Confirmed `README.md` (`## Operación`), `specs/INDEX.md`, and `specs/2026-12-24-bounded-concurrent-sync/` match `DEFAULT_SYNC_CONCURRENCY = 4`, `SYNC_CONCURRENCY` CLI-only scope, and the `sync_order` table.
- Full CI gates (`bun install --frozen-lockfile --ignore-scripts`, `bun run check`, `bun run typecheck`, `bun test`, `bun run test:pc-ci` on Bun 1.4.5) run in GitHub Actions `Verify`. Production rollout remains a separate manual step after PR checks pass and the change is merged to `develop`.
