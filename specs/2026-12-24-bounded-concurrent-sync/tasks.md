# Bounded concurrent sync tasks

- [x] 1. Implement `createSyncer`, `DEFAULT_SYNC_CONCURRENCY`, and `parseSyncConcurrency` in `src/sync.ts` with a shared concurrency limiter, failure isolation, serialized commits, and in-memory per-repository write ordering without modifying `src/queue.ts`.
- [x] 2. Wire `src/main.ts` to `createSyncer` and `SYNC_CONCURRENCY` while preserving CLI health, queue, and manual review dispatch behavior.
- [x] 3. Add deterministic latency, concurrency, isolation, in-memory ordering, queue-integrity, README-parity, and spec-parity tests in `src/sync.test.ts`, and update `README.md` and `specs/INDEX.md`.

## Local verification

- Verified `bun test src/sync.test.ts src/queue.test.ts src/github.test.ts src/concurrency.test.ts src/sqlite-queries.test.ts` and worker tests (`src/worker.test.ts`, `src/worker-concurrency.test.ts`, `src/worker-cli.test.ts`) with `src/queue.ts` and `src/queue.test.ts` untouched relative to `develop`.
- Confirmed `README.md` (`## Operación`), `specs/INDEX.md`, and `specs/2026-12-24-bounded-concurrent-sync/` match `DEFAULT_SYNC_CONCURRENCY = 4`, `SYNC_CONCURRENCY` CLI-only scope, and in-memory write ordering without extra SQLite tables.
- Full CI gates (`bun install --frozen-lockfile --ignore-scripts`, `bun run check`, `bun run typecheck`, `bun test`, `bun run test:pc-ci` on Bun 1.4.5) run in GitHub Actions `Verify`. Production rollout remains a separate manual step after PR checks pass and the change is merged to `develop`.
