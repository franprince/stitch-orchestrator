# Bounded concurrent repository sync

Status — Done

## Problem and scope

The CLI polling flow (`bun run sync` and `bun run inspect` in `src/main.ts`) previously refreshed tracked repositories sequentially, causing end-to-end poll latency to scale linearly with the number of repositories and allowing a slow or stalled repository to delay all subsequent ones.

This feature introduces a bounded concurrent repository sync coordinator (`src/sync.ts`) and persistent per-repository write ordering in SQLite (`src/queue.ts`). It applies only to the CLI (`src/main.ts`) and leaves the worker (`src/service.ts` / `src/worker.ts`), manual review dispatch (`review --fire|--done`), the global single-session review lock, and sequential per-repository PR pagination (`collect()` in `src/queue.ts`) unchanged.

## Acceptance

1. **Concurrency bound**: `createSyncer` in `src/sync.ts` refreshes tracked repositories concurrently using a single coordinator-level `createLimiter` from `src/concurrency.ts` shared across `refresh()` and individual `sync()` calls, with `DEFAULT_SYNC_CONCURRENCY = 4` by default. `SYNC_CONCURRENCY` configures the limit in `src/main.ts` via `parseSyncConcurrency`: positive numbers `>= 1` are floored to an integer (`1` restores sequential polling), while missing, empty, or invalid values (`< 1` or non-numeric) fall back to `4`. Per-repository pull request pagination remains sequential via `collect()`.
2. **Failure and timeout isolation**: Each repository refresh runs inside per-repository error isolation so a failure or timeout (including the 30-second default timeout on fallback `githubCli` requests) never cancels or blocks the remaining repositories. Prior snapshots for the failing repository remain intact, while `refresh()` returns `ok: false` so `/health` reports unhealthy (`503`) and `bun run sync` exits with status `1`.
3. **Serialized commits and persistent write ordering**:
   - In-process snapshot commits are serialized with `createLimiter(1)`.
   - `Queue.replace()` executes inside a `BEGIN IMMEDIATE` transaction (`.immediate()`) so concurrent SQLite connections respect `PRAGMA busy_timeout=5000` without failing with `SQLITE_BUSY`.
   - `Queue` creates and maintains a persistent `sync_order(repo TEXT PRIMARY KEY, next_seq INTEGER NOT NULL DEFAULT 0, committed_seq INTEGER NOT NULL DEFAULT 0)` table while keeping the `jobs` and `syncs` schemas unchanged.
   - `Queue.beginSync(repo)` atomically allocates a monotonic per-repository sequence token inside `BEGIN IMMEDIATE` at sync start. `Queue.replace(repo, rows, startedAt?, seq?)` rejects stale writes when `committed_seq >= seq` (returning `false` without overwriting), preventing stale overwrites across overlapping in-process or cross-connection refreshes even within the same millisecond or across wall-clock rollbacks. A failed newer sync does not block an older in-flight sync from committing.
   - Unsequenced direct `Queue.replace(repo, rows)` calls atomically reserve and commit the next sequence number inside the same `BEGIN IMMEDIATE` transaction so earlier in-flight syncs cannot overwrite them.
4. **Verification and documentation**: Deterministic simulated-latency and concurrency tests in `src/sync.test.ts` cover concurrent speedup, concurrency bounds, failure/timeout isolation, sequential pagination, serialized commits, cross-connection same-millisecond and clock-rollback ordering, unsequenced write reservation, `README.md` (`## Operación`) parity, and `specs/INDEX.md` parity.
