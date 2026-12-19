# Agent & Local Verification Guide

## Runtime

- **Bun**: `1.4.5` (pinned to match `Dockerfile` and `.github/workflows/ci.yml`).
- Confirm your local runtime before running tests:

```sh
bun --version
```

> Older Bun releases (for example `1.2.x`) do not include `Bun.YAML.parse`, which is required by `src/onboard.test.ts`.

## Local Checks (CI Parity)

Run the exact commands executed by the `Verify` job in `.github/workflows/ci.yml`:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
```

- `bun install --frozen-lockfile --ignore-scripts` verifies that `bun.lock` is in sync with `package.json` and installs locked dependencies (including `typescript` required by `src/equivalence.ts`) without executing lifecycle scripts.
- `bun test` runs the full test suite (`package.json` `"test"` script) and must exit with status `0`.

## CI & Deployment Boundaries

- `.github/workflows/ci.yml` runs the `Verify` job on every `pull_request` targeting `develop` and every `push` to `develop`.
- Deployment to Dokploy from `develop` is manual; do not add auto-merge or automatic deployment steps to CI.

## TypeScript and Packaging Constraints

- Keep `strict: true` and `noEmit: true` in `tsconfig.json`. Do not silence compiler errors with `@ts-ignore`, `@ts-nocheck`, or loose `any` casts.
- Keep `typescript` in `dependencies` (not `devDependencies`). `Dockerfile` installs production dependencies with `bun install --frozen-lockfile --production --ignore-scripts`, and `src/equivalence.ts` imports `typescript` at runtime.
- Keep `@types/bun` in `devDependencies` so production Docker images remain minimal.
- `tsconfig.json` is scoped to `src/**/*.ts` and `preview.ts`; browser JavaScript files (`src/ui/batch-map.js` and `src/ui/panel.js`) are intentionally excluded.
