# Dashboard overview tasks

- [x] Confirm the project-first scope and document ongoing Chōwa maintenance.
- [x] 1. Expose and verify compact Loop progress without changing scheduling.
- [x] 2. Connect the project overview, queue shortcuts, global limits and item details to the snapshot from step 1.
- [x] 3. Check responsive layouts, freshness, keyboard use and action boundaries after step 2.
- [x] 4. Verify behavior in tests and the browser, run the repository gates and synchronize docs and spec status.
- [x] Use matching reviewer icons in both maps and PR labels. Verified Codex, Claude, OpenAI and mixed batches in Chromium at 375 and 1300 px and added a dashboard regression test.

## Local verification

- Chromium with the sample preview at 16 widths from 320 to 1440 px. Checked project selection, keyboard access to the map, preserved focus after refresh, paging and search, the limits dialog, PC CI, Loops, release and direct deployment navigation. Verified the filtered action list survives reload and worker integrations are read-only. No writes were sent.
- After updating to `develop` at `63c1262`, Bun 1.4.5 passed the frozen install, strict Biome checks, type check and 947 tests. The offline PC CI suite passed 20 tests. Regression coverage includes overlapping counts, scoped queues, off-page checks, release retries, stale data and paused or missing projects.
- The production image booted in isolation without credentials. The unconfigured health endpoint returned 503 and the public page, image and font returned 200.
- Checked links in the operator guide, repository instructions and specs. Verified the index and task lists agree. Production rollout is a separate manual step after the PR checks pass and the change lands on `develop`.

## Post-merge visibility

- [x] Check branch and job identity, attribution and fallback attempts.
- [x] Verify private snapshot refresh, scoped UI, responsive layout and documentation.
- [x] Run repository gates and record results separately from deployment.

Validated hosted jobs in four projects and PC jobs in Asaichi and Bookmark Save with read-only Actions queries. Checked the preview at 11 widths from 320 to 1440 px, including keyboard focus after closing the detail dialog. The two-image Docker smoke test preserved the worker session and finished a batch once across UI replacement. Local gates cover Biome, TypeScript, Bun tests and offline agent tests. Production rollout requires updating the worker before the separate UI.
