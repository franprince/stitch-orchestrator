# Bounded concurrent repository sync

Status — Done

## Problem and scope

The CLI polling flow (`bun run sync` and `bun run inspect` in `src/main.ts`) previously refreshed tracked repositories sequentially, causing end-to-end poll latency to scale linearly with the number of repositories and allowing a slow or stalled repository to delay all subsequent ones.

This feature introduces a bounded concurrent repository sync coordinator (`src/sync.ts`) with in-memory per-repository write ordering. It applies only to the CLI (`src/main.ts`) and leaves the shared SQLite queue (`src/queue.ts` and `src/queue.test.ts`), the worker (`src/service.ts` / `src/worker.ts`), manual review dispatch (`review --fire|--done`), the global single-session review lock, and sequential per-repository PR pagination (`collect()` in `src/queue.ts`) unchanged.

## Acceptance

1. **Concurrency bound**: `createSyncer` in `src/sync.ts` refreshes tracked repositories concurrently using a single coordinator-level `createLimiter` from `src/concurrency.ts` shared across `refresh()` and individual `sync()` calls, with `DEFAULT_SYNC_CONCURRENCY = 4` by default. `SYNC_CONCURRENCY` configures the limit in `src/main.ts` via `parseSyncConcurrency`: positive numbers `>= 1` are floored to an integer (`1` restores sequential polling), while missing, empty, or invalid values (`< 1` or non-numeric) fall back to `4`. Per-repository pull request pagination remains sequential via `collect()`.
2. **Failure and timeout isolation**: Each repository refresh runs inside per-repository error isolation so a failure or timeout (including the 30-second default timeout on fallback `githubCli` requests) never cancels or blocks the remaining repositories. Prior snapshots for the failing repository remain intact, while `refresh()` returns `ok: false` so `/health` reports unhealthy (`503`) and `bun run sync` exits with status `1`.
3. **Serialized commits and in-memory write ordering**:
   - In-process snapshot commits are serialized with `createLimiter(1)`.
   - `createSyncer` tracks per-repository monotonic sequence numbers in memory at sync start and rejects stale responses when a newer sync for the same repository has already committed (`committed: false` without calling `Queue.replace()`), preventing stale overwrites within the same coordinator even within the same millisecond or across wall-clock rollbacks. A failed newer sync does not block an older in-flight sync from committing.
   - `src/queue.ts` remains unchanged: no extra SQLite tables are added and `Queue.replace(repo, rows)` preserves its original schema and write path used by the worker.
4. **Verification and documentation**: Deterministic simulated-latency and concurrency tests in `src/sync.test.ts` cover concurrent speedup, shared concurrency bounds, failure/timeout isolation, sequential pagination, serialized commits, in-memory stale-overwrite prevention (same-millisecond, out-of-order, normal-order, clock rollback, and failed newer sync), multi-connection SQLite commit safety without `SQLITE_BUSY`, unchanged `Queue` schema/write count, `README.md` (`## Operación`) parity, and `specs/INDEX.md` parity. All original tests in `src/queue.test.ts` pass without modification.
