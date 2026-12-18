# AGENTS.md

Instructions for contributors and coding agents working in `stitch-orchestrator`.

## Setup

Install dependencies (including devDependencies such as `@biomejs/biome`):

```sh
bun install --frozen-lockfile
```

Installing locally runs the `prepare` script, which configures Git to use the tracked `.githooks` directory (`core.hooksPath = .githooks`). To activate hooks manually at any time:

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
