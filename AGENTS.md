# Agent Guidelines

## Local Verification

Run these commands locally before pushing or opening a pull request to maintain parity with CI (`.github/workflows/ci.yml`):

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

## TypeScript and Packaging Constraints

- Keep `strict: true` and `noEmit: true` in `tsconfig.json`. Do not silence compiler errors with `@ts-ignore`, `@ts-nocheck`, or loose `any` casts.
- Keep `typescript` in `dependencies` (not `devDependencies`). `Dockerfile` installs production dependencies with `bun install --frozen-lockfile --production --ignore-scripts`, and `src/equivalence.ts` imports `typescript` at runtime.
- Keep `@types/bun` in `devDependencies` so production Docker images remain minimal.
- `tsconfig.json` is scoped to `src/**/*.ts` and `preview.ts`; browser JavaScript files (`src/ui/batch-map.js` and `src/ui/panel.js`) are intentionally excluded.
