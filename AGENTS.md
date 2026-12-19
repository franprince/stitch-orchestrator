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
bun test             # Run the full Bun test suite
```

## Guardrails

- **Classic browser scripts in `src/ui/`**: `src/ui/batch-map.js`, `src/ui/loops.js`, `src/ui/selector.js`, `src/ui/processing.js`, `src/ui/resolution.js`, `src/ui/conflicts.js`, `src/ui/unblock.js`, and `src/ui/panel.js` are concatenated directly into an inline `<script>` tag by `src/page.ts`. Keep them as classic browser scripts (do not refactor them into ES modules with `import`/`export`). Shared globals between them and the server-injected `data` snapshot are configured in `biome.json`.
- **Production image isolation**: Keep `@biomejs/biome` and other development tooling strictly in `devDependencies`. `Dockerfile` installs production dependencies with `bun install --frozen-lockfile --production --ignore-scripts`, which excludes devDependencies and skips `prepare`.
- **Strict checks**: Do not bypass hooks or silence Biome diagnostics with rule-disabling comments. Fix the underlying lint or formatting issue.
