# Agent & Local Verification Guide

## Keep documentation and specifications current

Use `chowa-skill` for feature work and non-trivial behavior changes in this repository. [The spec index](specs/INDEX.md) enables Chōwa for the project.

- Start by reading the relevant spec and the operator guide in [README.md](README.md). Resume the existing feature directory for follow-ups. For new work, keep `spec.md`, `implementation_plan.md` and `tasks.md` together under `specs/YYYY-MM-DD-slug/` and link the spec from the index.
- Update acceptance criteria and the plan when behavior changes. Check off tasks as you verify them. Keep the feature status and index row in sync. Record outstanding dependencies in [the backlog](specs/BACKLOG.md) for work that spans PRs.
- In the same change, update the affected operator instructions, setup guides under `docs/` or `tools/`, and dashboard help. Use the labels, defaults and failure behavior the code actually exposes. Small fixes can update existing documentation directly.
- Before finishing, compare the diff with the affected docs and specs. Check links, verify examples against the code or local preview, and record what was tested and any remaining gaps. Keep local verification distinct from production rollout.

## Runtime

- **Bun**: `1.4.5` (pinned to match `Dockerfile` and `.github/workflows/ci.yml`).
- Confirm your local runtime before running tests:

```sh
bun --version
```

- **Git**: `2.45` or later. `tools/git-diff.ts` passes `--no-lazy-fetch` to isolate reviewed repositories, and older releases reject it, which also fails two tests in `tools/review-local.test.ts`.
- **Python 3**: `python3` with the standard-library `venv` module and the pinned dependencies in `tools/pc-ci/requirements.txt` (`PyYAML`). Required by `bun run test:pc-ci`.

> Older Bun releases (for example `1.2.x`) do not include `Bun.YAML.parse`, which is required by `src/onboard.test.ts`.

## Scratch space and memory on the development PC

`/tmp` is RAM-backed (`tmpfs`) on the development PC, so every clone, worktree and `node_modules` placed there uses memory until it is deleted or the PC reboots.

- Put scratch clones, worktrees and dependency installs on disk, for example under `/var/tmp` or `${XDG_CACHE_HOME:-$HOME/.cache}`. Keep `/tmp` for small logs and screenshots.
- Remove scratch directories when the task ends. Use `git worktree remove <path>` for worktrees, then `git worktree prune`.
- Cap the memory of builds and test suites from managed projects (for example `next build`, Playwright or a full unit suite). A runaway process then fails on its own instead of exhausting the PC:

```sh
systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -- bun run test:unit
```

This repository's own checks need no cap. The full suite runs in about ten seconds.

## Local Checks (CI Parity)

Run the exact commands executed by the `Verify` job in `.github/workflows/ci.yml`:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run --parallel --no-exit-on-error typecheck test test:pc-ci
```

- `bun install --frozen-lockfile --ignore-scripts` verifies that `bun.lock` is in sync with `package.json` and installs locked dependencies (including `typescript` required by `src/equivalence.ts`) without executing lifecycle scripts.
- `bun run check` runs strict Biome linting, formatting, and assist checks (`biome check --error-on-warnings .`) and exits non-zero on any error or warning.
- The parallel step waits for all three scripts and fails if any script fails. TypeScript uses `noEmit`, so tests can read the same checkout.
- `bun run test` runs the full test suite (`bun --no-env-file test`) and must exit with status `0`. It does not load `.env`.
- `tools/test-guard.ts` is preloaded in every run started from the repository root or a directory that holds tests, including plain `bun test <file>`. It removes credentials from the environment and fails any test that calls `fetch` for a host other than the local machine, even if the code under test catches the error. Inject a fake `request` and an explicit `env` instead.
  - Bun reads only the `bunfig.toml` of the current directory. A new directory with tests needs its own copy, and `tools/test-guard.test.ts` fails without it. Do not start tests from any other directory, because the guard does not load there.
  - Use the global `fetch`. The guard cannot wrap `Bun.fetch` or `fetch` imported from `bun`, so every run first checks the repository's JavaScript and TypeScript files and refuses to start if any uses either. Commands a test spawns inherit the environment without those credentials unless the call passes its own `env`, but the guard does not cover the requests they make.
- `bun run test:pc-ci` runs `python3 -B -m unittest discover -s tools/pc-ci -v` offline to verify the `tools/pc-ci` fallback dispatcher unit tests. If `PyYAML` is not already available in `python3` (or on PEP 668 systems), provision `tools/pc-ci/requirements.txt` in a temporary virtual environment without modifying the repository tree: `PC_CI_VENV="$(mktemp -d)" && python3 -m venv "$PC_CI_VENV" && "$PC_CI_VENV/bin/python" -m pip install -r tools/pc-ci/requirements.txt && PATH="$PC_CI_VENV/bin:$PATH" bun run test:pc-ci && rm -rf "$PC_CI_VENV"`.

## CI & Deployment Boundaries

- `.github/workflows/ci.yml` runs the `Verify` job on every `pull_request` targeting `develop` and every `push` to `develop`.
- Keep CI free of auto-merge and deployment credentials. The separately installed dashboard timer handles verified UI-only merges from `develop`. With [split workers and deferred updates](docs/deferred-worker.md), the optional PC controller may deploy verified backend-only changes to the idle projects worker. Mixed releases and the maintainer require manual deployment.

## TypeScript and Packaging Constraints

- Keep `strict: true` and `noEmit: true` in `tsconfig.json`. Do not silence compiler errors with `@ts-ignore`, `@ts-nocheck`, or loose `any` casts.
- `tsconfig.json` enables `incremental` and stores its build info in `node_modules/.cache/tsc/tsconfig.tsbuildinfo`, which Git ignores along with the rest of `node_modules`. A repeated `bun run typecheck` reuses it and rechecks only the files affected by your edits. A fresh install or a CI runner has no cache and runs the full check. Delete that file if you ever suspect a stale result.
- Keep `typescript` in `dependencies` (not `devDependencies`). `Dockerfile` installs production dependencies with `bun install --frozen-lockfile --production --ignore-scripts`, and `src/equivalence.ts` imports `typescript` at runtime.
- Keep `@types/bun` in `devDependencies` so production Docker images remain minimal.
- `tsconfig.json` is scoped to `src/**/*.ts`, `preview.ts`, and `tools/**/*.ts`; browser JavaScript files (`src/ui/batch-map.js` and `src/ui/panel.js`) are intentionally excluded.

## Biome and Git hooks

Install dependencies (including devDependencies such as `@biomejs/biome`):

```sh
bun install --frozen-lockfile
```

The local `prepare` script activates the tracked `.githooks` directory only if the repository has no custom hooks path. To activate hooks manually at any time:

```sh
bun run prepare
```

The tracked `.githooks/pre-commit` hook runs Biome in strict mode against staged files and blocks commits when lint or formatting checks fail.

## Local Verification Commands

Run these commands from the repository root before pushing or opening a pull request:

```sh
bun run check        # Unified strict lint, format, and assist check (exits non-zero on any error or warning)
bun run lint         # Strict lint check across TypeScript, JavaScript, and CSS files
bun run format:check # Strict formatting check without modifying files
bun run format       # Apply Biome formatting in place
bun run test         # Run the full Bun test suite without loading .env
bun run test:pc-ci   # Run the offline tools/pc-ci Python unittest suite
```

## Guardrails

- **Classic browser scripts in `src/ui/`**: `src/ui/batch-map.js`, `src/ui/loops.js`, `src/ui/selector.js`, `src/ui/processing.js`, `src/ui/resolution.js`, `src/ui/conflicts.js`, `src/ui/unblock.js`, and `src/ui/panel.js` are bundled at startup by `src/ui/frame.ts`. The page loads the versioned script with a per-response nonce and passes the private snapshot through the `dashboard-data` JSON element. Keep them as classic browser scripts (do not refactor them into ES modules with `import`/`export`). Shared globals between them and the server-injected `data` snapshot are configured in `biome.json`.
- **Production image isolation**: Keep `@biomejs/biome` and other development tooling strictly in `devDependencies`. `Dockerfile` installs production dependencies with `bun install --frozen-lockfile --production --ignore-scripts`, which excludes devDependencies and skips `prepare`.
- **Strict checks**: Do not bypass hooks or silence Biome diagnostics with rule-disabling comments. Fix the underlying lint or formatting issue.

## Container packaging

- Entrypoint: `src/service.ts serve` on port `3180`, SQLite database stored at `${DATA_DIR}/queue.sqlite` (default `/var/lib/stitch` in Docker).
- Packaging: `.dockerignore` uses a deny-all `*` rule with an explicit allowlist. Keep `.env`, local SQLite files, and `src/*.test.ts` excluded, and verify that any new runtime assets (templates, CSS, JS, images, fonts) are allowlisted and exercised by the container smoke check.
- On pull requests, `.github/workflows/ci.yml` runs unit tests in `Verify`. The `verify` job in `.github/workflows/container-release.yml` builds the container with Buildx caching and runs the secret-free runtime smoke check, the offline worker role and rollout smoke check (`tools/smoke-worker.sh`), and the dashboard smoke check (`tools/smoke-dashboard.sh`).
- On pushes to `develop`, the container workflow also runs unit tests before building the image. Its `publish` job requires `verify` to pass before pushing to GHCR, attesting SLSA build provenance and recording the checksum. Only these pushes populate the Buildx cache.

### Local container build and smoke check

Build the production image locally and verify it boots cleanly with a temporary `DATA_DIR` and **no production secrets** (`GITHUB_TOKEN`, `STITCH_ACCESS_TOKEN`, OAuth credentials must not be passed):

```sh
docker build -t stitch-orchestrator:smoke .

SMOKE_DATA_DIR="$(mktemp -d)"
chmod 0777 "$SMOKE_DATA_DIR"
docker run -d --name stitch-orchestrator-smoke \
  -p 127.0.0.1:3180:3180 \
  -v "$SMOKE_DATA_DIR:/tmp/stitch-smoke" \
  -e DATA_DIR=/tmp/stitch-smoke \
  stitch-orchestrator:smoke

# Confirm unconfigured startup without missing-file errors (src/release-template.md, src/ui/*)
docker logs stitch-orchestrator-smoke

# /health must return HTTP 503 with {"healthy":false,"state":"unconfigured","updated":null} without credentials
curl -i http://127.0.0.1:3180/health

# Public status page and UI assets must return HTTP 200
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/assets/observatory.png
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/assets/inter.woff2

# Clean up
docker rm -f stitch-orchestrator-smoke
rm -rf "$SMOKE_DATA_DIR"

# Run the offline worker role isolation, rollout lock, and restart continuity smoke check
bash tools/smoke-worker.sh
```

The publish job loads the image archive from the successful smoke test, checks its image ID, and attests the pushed commit digest before tagging it as `develop`.

## Independent dashboard deployment

Follow [the two-service Dokploy guide](docs/dokploy-dashboard.md). For UI-only changes, verify the attested UI digest (`ui-<SHA>`) and update only the separate `stitch-ui` Compose service. Leave the running worker and its volume untouched. Build the UI with `docker build -f Dockerfile.ui -t stitch-ui:smoke .` and run `bash tools/smoke-dashboard.sh` with both smoke images to check active batch continuity.

## Dokploy GHCR worker deployment procedure (manual)

Worker deployments are **manual by default**. Use this procedure for initial setup, mixed releases and the maintainer. The optional projects worker timer requires explicit installation and verification as described in [deferred updates](docs/deferred-worker.md). Keep native Dokploy auto deploy disabled for both services. Never modify production from CI.

Identify the idle target and its configuration before making a change.

| Target                                 | SQLite volume               | HTTPS check                           |
| -------------------------------------- | --------------------------- | ------------------------------------- |
| `stitch-worker` (combined or projects) | `stitch-orchestrator-state` | `https://stitch.franprince.dev`       |
| `stitch-maintainer`                    | `stitch-maintainer-state`   | Its own configured `DASHBOARD_ORIGIN` |

For a manual update of the projects worker, pause both installed deployment timers, wait for their services to finish and reconcile outstanding requests before changing the target. Keep the maintainer independent.

1. After a commit is merged to `develop`, wait for the `Container release` workflow (`verify` and `publish`) to succeed and copy the published `ghcr.io/franprince/stitch-orchestrator@sha256:...` digest from the workflow summary or checksum artifact.
2. Verify the image's SLSA build provenance locally before deploying:

   ```sh
   gh attestation verify "oci://ghcr.io/franprince/stitch-orchestrator@sha256:<DIGEST>" --owner franprince
   ```
3. _(One-time administrative setup in Dokploy, if not already configured)_: Configure the selected Dokploy service to pull from the Docker registry `ghcr.io/franprince/stitch-orchestrator` (using a read-only `read:packages` token if the GHCR package is private).
4. Update only the selected service in Dokploy to the verified immutable `@sha256:<DIGEST>` reference and trigger a manual deploy with `auto deploy` kept **off**.
5. Preserve all existing Dokploy settings during every update:
   - Existing environment variables (never copy secrets into git, Docker images, or logs).
   - Single replica (`replicas: 1`).
   - Internal port `3180` and persistent `/var/lib/stitch` SQLite volume.
6. After manual deployment, confirm single-replica status, passing Docker/Dokploy `HEALTHCHECK` (`GET /health` returns HTTP `200` after the first completed tick), `Worker tick complete` logs, and HTTPS availability at the selected target's origin. Check that exactly one running container uses the selected volume. Resume any timers paused for this change after verification.
