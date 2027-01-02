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

## Slim Resumen strips

- [x] Hide `#publication` and `#batch-capacity` / `#turns` on `#resumen` (and empty hash `""`) while keeping `#publication` intact on `#releases`.
- [x] Add `#overview-schedule` (`Próxima ventana`) with earliest non-paused ART window, multi-repo summary, `En pausa` / `Sin horario` fallbacks, and `Ver releases` link to `#releases`.
- [x] Add `#wait-summary` in `Lotes` mode combining `turnExplanation(data.turns)` with global free-slot counts and hiding cleanly when empty, idle-only, or in `Sin lote` / `#prs`.
- [x] Synchronize in-app help copy, `README.md` (including Dokploy card placement under Releases), unit tests, and Chōwa specification records.

Verified locally with Bun 1.4.5: strict Biome checks (`bun run check`), TypeScript (`bun run typecheck`), and the full Bun test suite (`bun test`, 990 passing tests across 58 files, including unit coverage for `#resumen`/empty hash visibility, `#overview-schedule` scheduled/paused/unscheduled/hidden-outside-Resumen states, `#wait-summary` populated/empty/idle states, `#releases` continuity, and `README.md` Dokploy card placement). Checked the preview in headless Chromium at desktop (`1280x800`) and mobile (`390x844`) widths confirming zero horizontal overflow, hidden `#publication` and `#batch-capacity` on Resumen, visible slim strips, and `Ver releases` navigation to `#releases`. Local verification is distinct from production rollout, which remains a separate step after merge to `develop`.

- [x] Verify rollback, concurrent recovery, note keys and browser field access with the shared schema.

## Conflict proposals in Bloqueados

- [x] Reproduce the large clean merge and small conflict in large files with real Git.
- [x] Separate local and model budgets and verify rejection paths.
- [x] Replay #256 and #248 locally, check operator guidance and run the repository gates.

Replayed #256 (`da484c6`) and #248 (`9f74f28`) against `develop` at `aacf6ec` using local Git objects, simulated GitHub metadata and a stand-in model. Only `src/page.ts` (2,879 bytes of model input) and `src/worker.ts` (1,246 bytes) needed proposals, respectively. Clean merges of `src/dashboard.test.ts` and `src/queue.ts` matched `git merge-tree` byte for byte. No branch updates, paid requests or production deployment.

Bun 1.4.5 passed the frozen install, Biome, type checking and 1,118 tests, including 22 resolver tests. The full suite required local listener and browser access. The offline PC CI suite passed 56 tests.

## Project settings

- [x] Add scoped mutations, CI dispatch filtering and the private project summary.
- [x] Connect the overview, project form, limits and model selector.
- [x] Check the preview, regressions, docs and repository gates.

Verified locally with Bun 1.4.5, frozen dependencies, Biome, TypeScript, 1,140 Bun tests and 56 offline PC tests. Chromium preview covered project selection, section navigation, save and reload, switching back from the batch model selector, unsaved edits and widths from 320 to 1350 px. Provider calls were simulated. No deployment or production setting change.

## All Loop projects

- [x] Add the reviewer-only option and validate the full target set atomically.
- [x] Exercise the menu and regression suite and update instructions.

Validated 1,141 Bun tests, 56 PC tests, frozen install, type checking, Biome and the six-project preview in Chromium. Verified persistence after reload, unchanged CI and limits, reverting to Claude in tests and stale target rejection. Production rollout follows the verified merge.

## Loop providers by role

- [x] Implement and test provider controls.
- [x] Verify documentation and local gates. Track rollout separately in the PR delivery.

Local checks covered 1,146 Bun tests and 56 PC CI tests. A Chromium preview verified switching all six projects, keeping one role unchanged, reloading and individual settings at widths from 320 to 1350 px. Production activation requires updating the PC service between jobs before selecting the new roles.

## Recovery from stalled reviews

- [x] Verified timeout consent, late results, restart safety, Codex handoff, CI expiry, linked PR actions and dashboard states. Local checks passed with 1,150 Bun tests, 56 PC CI tests, Biome and TypeScript.

Production rollout is separate. Deploy worker and dashboard after CI and verify the existing batch without requesting a retry.

## Loops URL filter persistence

- [x] Add `serializeUrl` and `hydrateUrl` in `src/ui/loops.js` and wire `#loops` into `buildViewUrl` / `hydrateFromUrl` in `src/ui/panel.js` with `syncUrl` declared in `biome.json`.
- [x] Preserve explicit `tab=pending` and post-start `tab=active` selections while omitting automatic default tab selection, enforce cross-tab rules, clamp out-of-range `page`, and clean stale `loop` params after showing the notice.
- [x] Add automated regression tests in `src/dashboard.test.ts` and update `README.md`, `src/page.ts` dashboard help, and Chōwa specs.
- [x] Run local CI parity gates (`bun run check`, `bun run typecheck`, `bun test`, `bun run test:pc-ci`) and record final results (production rollout remains separate).

Verified locally with Bun 1.4.5: strict Biome checks (`bun run check`), TypeScript (`bun run typecheck`), 1,216 Bun tests across 68 files (including explicit `tab=pending` and post-start `tab=active` reload persistence, cross-tab/invalid param cleanup, stale `loop` fallback notice, page clamping, and repo/section clearing), and 63 offline PC CI Python tests (`bun run test:pc-ci`). Production rollout remains a separate step after CI and merge to `develop`.

## Settings validation recovery and modal navigation

- [x] Classify HTTP 400 as `validation_error` in `sendMutation` (when `400` is not in `staleStatuses`), narrow `submitMutation` `staleStatuses` to `[409]`, and keep submit controls visible and enabled on recoverable validation errors across `Proyectos`, `Límites globales`, and `Pausa`.
- [x] Unblock non-busy navigation away from stale `Proyectos` forms (`Estado`, `Límites globales`, `Pausa`, project selector, and `Selector de modelos`), preserving unsaved-changes confirmation (`Seguir editando` / `Descartar cambios`) when dirty and rebuilding the form's hidden `revision`, project options, and displayed settings from the returned snapshot before unlocking submission once navigation proceeds.
- [x] Normalize leading-zero non-negative integers consistently on client inputs (`onblur` and pre-submit) and server validation (`parseNonNegativeInt` in `src/quota.ts`, `loopCredit` in `src/dashboard.ts`, and `validLoopLimit` in `src/loops.ts`) while preserving existing min/max/integer bounds and CSRF/revision checks.
- [x] Add automated unit and UI regression tests in `src/dashboard.test.ts` and `src/dashboard-ui.test.ts`, and update `README.md`, `src/page.ts` dashboard help, and Chōwa records.
- [x] Run local CI parity gates (`bun run check`, `bun run typecheck`, `bun test`, `bun run test:pc-ci`) and headless Chromium preview verification (production rollout remains separate).

Verified locally with Bun 1.4.5: strict Biome checks (`bun run check`), TypeScript (`bun run typecheck`), 1,235 Bun tests across 68 files (`bun test`, including HTTP 400 recovery across `Proyectos`, `Límites globales`, and `Pausa`, HTTP 409 stale-lock navigation escape and snapshot/revision rebuild, busy-state blocking, and leading-zero normalization), and 66 offline PC CI Python tests (`bun run test:pc-ci`). Headless Chromium against `preview.ts` confirmed leading-zero normalization (`05` -> `5`), inline HTTP 400 recovery keeping `Guardar proyecto` visible and enabled, and HTTP 409 stale lock showing `Actualizar panel` while tab navigation from `Proyectos` to `Límites globales` remained unblocked and reset cleanly. Production rollout remains a separate step after CI and merge to `develop`.

## Searchable contextual help modal

- [x] Restructure `#help` in `src/page.ts` into four workflow topic tabs (`Resumen y configuración`, `Loops`, `Lotes y PRs`, `Métricas y conteos`) with sticky live search (`#help-search`, `#help-clear`, `#help-status`, `#help-empty`), concise plain-language `es-AR` copy (`Reintentar consulta`), collapsed `Detalles técnicos` `<details>` disclosures, and `data-help-topic` attributes on all `[data-help]` triggers while preserving `<ol class="steps">`, `#batch-rule`, and both `<dl class="guide">` glossaries.
- [x] Implement contextual topic routing, active-view inference (`openHelp(topic)`), accent-insensitive cross-topic search (`filterHelp`), auto-expansion/collapse of search-opened `<details>`, keyboard tablist navigation, and ARIA tab/panel role synchronization (`syncHelpTabs`) in `src/ui/panel.js`.
- [x] Widen `#help` to `min(760px, 100% - 28px)` in `src/ui/panel.css` with a two-column desktop navigation rail (`>= 720px`) and horizontal wrap-safe pills on narrow screens (`< 720px`).
- [x] Add automated unit tests in `src/dashboard.test.ts` covering static copy/disclosure guardrails, contextual topic routing, active-view inference, accent-insensitive cross-topic search, `<details>` auto-expand/collapse, empty state, and ARIA tab/panel role synchronization, and update the Chōwa records.
- [x] Verify locally (`bun run check`, `bun run typecheck`, `bun test src/dashboard.test.ts`, and headless Chromium at `1280x800` and `390x844`) and confirm GitHub Actions CI (`Verify` and `Build and smoke test container`) passes (production rollout remains separate).

Verified locally with strict Biome checks (`bun run check`, 0 errors/warnings), TypeScript (`bun run typecheck`, 0 errors), and `bun test src/dashboard.test.ts` (227 passing tests, 0 failed), plus headless Chromium preview checks at `1280x800` and `390x844` confirming desktop rail layout, live search auto-expanding `Detalles técnicos`, `#batch-rule` population, wrap-safe mobile pills, and zero console errors or horizontal overflow. Full-suite CI verification (`Verify` on Bun 1.4.5 with `test:pc-ci` and `Build and smoke test container`) ran on GitHub Actions; the local sandbox had Bun 1.2.14 (lacking `Bun.YAML.parse` needed by unrelated suites) and no `PyYAML` installed. Production rollout remains a separate step after CI and merge to `develop`.

## List query rollback and detail modal warning banners

- [x] Roll back list controls, mode buttons, filter chips, pagination, `location.search`, and repository-dependent UI (`display(undefined, true)`) to `committedListState` when `fetchListPage` fails with preserved rows (`keepRows`), while binding the error notice's **Reintentar** action to reapply `attemptedState` and retry the rejected query.
- [x] Add `.callout.orange` warning banners (`role="alert"`) with inline **Reintentar** buttons to `batchDetail` and `prDetail` for both cached-fallback and non-cached error states, preserving `AbortError` and sequence guards (`listSeq` / `detailSeq`).
- [x] Add unit tests in `src/dashboard.test.ts` covering list rollback, repository-change rollback, `Reintentar` recovery across `#resumen` and `#prs`, and `batchDetail` / `prDetail` warning banners and abort safety.
- [x] Update `README.md`, `#help` in `src/page.ts`, and `specs/2026-12-24-dashboard-overview/` to document list rollback, the distinction between **Reintentar** and **Actualizar panel**, and detail modal cached-data warnings.
- [x] Run local CI parity gates (`bun run check`, `bun run typecheck`, `bun test`, `bun run test:pc-ci`) and record final verification results (production rollout remains separate).

Verified locally with Bun 1.4.5: strict Biome checks (`bun run check`, 260 files, 0 errors/warnings), TypeScript (`bun run typecheck`, 0 errors), 1,351 Bun tests across 70 files (`bun test`, 0 failures, covering list rollback, repository-change rollback, `Reintentar` recovery across `#resumen` and `#prs`, `batchDetail` / `prDetail` warning banners, and `#help` copy), and 93 offline PC CI Python tests (`bun run test:pc-ci`). Headless Chromium against `preview.ts` also verified the list rollback notice and cached batch/PR detail warning banners. Production rollout remains a separate step after CI and merge to `develop`.

## Loop batches in the map

- [x] Connect individual and grouped Loop work to dashboard rows without changing the worker queue or its checks.
- [x] Verify the compact row and read-only detail, current revisions, filters, membership, totals, absence of duplicate work and bounded queries locally.
- [x] Update the operator guide and panel help. Verify the deployed API and panel independently of the local fixtures.

## Live worker activity

- [x] Verify session protection, six concurrent operations, project reservation priority, log bounds and safe errors. Check sticky layout at 1280 and 390 px and retained jobs after a failed poll in the local preview. Production rollout remains manual.

## CI and review diagnostics

- [x] Verify failed check names, review-only verdicts, conflicting sources and fresh versus stale PC and confirmation requests in focused tests. Update the panel help and operator guide.

- [x] Check running and waiting counts, more than four tasks, project blockers, slot usage, current head notes, logs, expansion and retained data on disconnect. Exercise local preview at phone and desktop widths. Verify production separately after the manual rollout.

- [x] Check partial Loop waits, all pending, and a recovery ahead of the inventory in the project view.

- [x] Restored missing project rows in Lotes. Verified inventory order, live checks, worker attribution and slot totals with and without a shared turn. Checked the local preview at widths of 320, 360, 390, 1024 and 1460 px.

## Current projects on the batch map

- [x] Select current batches before pagination and verify project ownership, priority, deduplication, scope and the four-project limit.
- [x] Connect the default map, history, empty view, search, details and URL state. Update the operator guide and dashboard help.
- [x] Verify the local preview and repository checks separately from deployment.

Local verification used 12 newer Bookmark Save PRs alongside four active projects, a group integration, waiting and expired PC checks, and pauses. The preview showed four distinct projects. Checked **Ver mapa**, the history switch and detail at desktop width and the sticky activity offset at 360 px. Bun 1.4.5 passed the frozen install, Biome, typecheck, lint, formatting, 1,420 Bun tests and 105 offline PC tests. Production requires the updated worker snapshot and dashboard UI.

### Only work in progress

- [x] Verify the eight-candidate empty case, mixed work, reservations and four distinct projects. Update the operator guide and dashboard help.

Chromium confirmed zero current rows with six Loop waits and two other candidates at 320, 360, 390, 1024, 1101 and 1396 px. The waiting summary still reports four free worker slots.

## Shared project turns

- [x] Use the same execution snapshot for project totals, available capacity and current map. Render a task without a PR directly and keep waits outside the map.

## One live project overview

- [x] Combine current operations and waits by project and show timing and reasons (30).
- [x] Simplify controls and preserve routes, global capacity, events and scoped actions (31).
- [x] Cover mixed activity, disconnects, focus and narrow layouts. Update operator guidance and run local checks (32).

Verified locally with Bun 1.4.5, the frozen install, Biome, typecheck, 1,472 Bun tests and 107 offline PC tests. In Chromium, checked the demo at 16 widths from 320 to 1440 px. Verified project scope and actions, keyboard navigation, the worker log, map search and URL restoration, PR filters and disclosures. Simulated a failed activity poll and recovery with a row open and focused. Also verified that a parallel review occupies a second turn on the same project row. Production rollout is separate.

## Batch results and stable live updates

- [x] Compare tabs, checkboxes with compact results and a column layout in the dashboard preview (33).
- [x] Implement and test the result groups, navigation, pagination, details and action scope (33).
- [x] Stabilize the activity feed and measure layout changes on desktop and mobile (34).
- [x] Update help, operator instructions and run the repository checks (33–34).

Compared three layouts on the local preview (prototype/batch-map-outcomes, d686aff). Kept the separate Fallidos tab and compact success rows. Chromium showed no horizontal overflow in the map at 13 widths from 320 to 1400 px. At six widths, with a project open and closed, alternating long and short activity, global operations, reservations and a failed poll moved the project list and map by 0 px. In a simulated full refresh that moved a running batch to the success list, keyboard focus stayed on the same result and its position changed by 0.5 px at 390 and 1390 px.

Verified with Bun 1.4.5, frozen install, Biome check, lint, formatting, typecheck, 1,495 Bun tests and 110 offline PC tests. The grouped view needs the updated dashboard query on the worker and the dashboard UI. No production rollout.

## Full PR history

- [x] Test and compute full-history counts and shared date intervals within each project scope (35–36).
- [x] Restore visible cards on both PR lists and verify filters, fallback and responsive rendering (35–36).
- [x] Update the operator guide and help and run local checks (35–36).

Verified the frozen install, Biome, TypeScript, 1,500 Bun tests and 110 offline PC tests on Bun 1.4.5. The query tests cover 200 days of history, Buenos Aires midnight, undated PRs and project scope. In the local Chromium preview, checked 15 widths from 320 to 1440 px, five-digit totals, keyboard filtering, both lists and project selection after reload. The updated worker supplies the full curves. The new UI labels an older worker's 14-day curves separately. No production rollout.

## Project cards and integrated PRs

- [x] Make project activity compact and retain scoped actions and stable refresh (37).
- [x] Import all GitHub merges into one paginated, read-only PR list (38).
- [x] Separate technical details, test navigation and sync operator guidance (39).
- [x] Check layouts in Chromium and run repository gates.

Local verification used Bun 1.4.5, the frozen install, Biome, TypeScript, 1,527 Bun tests and 110 offline PC tests. GitHub fixtures covered new and existing repositories, managed PRs, independent branches, forks, bots, pauses, malformed pages, retries and private pagination. In Chromium, checked 19 widths from 320 to 1440 px and exercised project selection, offline activity, keyboard search and detail focus, filters, order, reload, pagination and the separate diagnostic route. The six example cards took 242 px at 1440 px wide. Verification used simulated data. No live repository import or production rollout.

## Project detail placement

- [x] Keep the cards in place and show one full-width detail below them (40).
- [x] Verify switching, closing, refresh and responsive layout, update help and run the local checks (40).

Verified locally with the frozen install, Biome, TypeScript, 1,533 Bun tests and 110 offline PC tests. In Chromium, checked the first, middle and last cards at seven widths from 320 to 1440 px. The detail stayed below the full card area with one visible project, including after switching projects in the horizontal strip. Confirmed keyboard and pointer closing, focus return, filtering and navigation with simulated data.

## PR turns and Loop tasks

- [x] Check the initial quota and live refresh with tasks alone and alongside confirmed PR work (41).
- [x] Keep task visibility, update help and verify the local dashboard tests (41).

Local dashboard fixtures reproduced 2/4 with tasks alone. Verified 0/4 for three tasks across two projects, 1/4 during PR checks and one turn for a review alongside a task. Covered the previous worker's activity format and disconnected polling. Production was unchanged.

## Collapsible live activity and stable polling

- [x] Add `#live-toggle` (`Ocultar detalle` / `Mostrar detalle`), `#live-summary`, and `#live-body` with `<= 690px` default collapsed state and `localStorage` (`stitch-live-collapsed`) persistence across visits and 5-second polls (42).
- [x] Reconcile live activity nodes in place by key (`reconcileKeyed` / `updateActivityLine`), route worker state transitions through `#notice-status` without `role="status"` on `#live-status`, enrich `#live-brief`, add the sticky `#live-log-paused` banner with **Ir al inicio**, and enforce mobile `>= 44px` touch targets (42).
- [x] Update `README.md`, dashboard help in `src/page.ts`, `specs/2026-12-24-dashboard-overview/`, and automated tests in `src/dashboard-assets.test.ts`, then run local checks (42).

Verified locally with strict Biome checks (`bun run check`), TypeScript (`bun run typecheck`), dashboard test suites (`bun test src/dashboard.test.ts src/dashboard-assets.test.ts`), and headless Chromium checks at mobile (`390x844`) and desktop (`1440x900`) widths confirming collapsed mobile default, `Mostrar detalle` / `Ocultar detalle` persistence across 5-second polls, 44px touch targets, text selection survival, and scrolled **Registro del worker** pause/resume flow. Production rollout remains separate.

## Task view for side-by-side evaluation

- [x] Add `#tareas` with the PR path, blocker, resolution and next attempt, leaving existing views unchanged (43).
- [x] Cover classification, a closed queue, pagination and polling, update the operator guide and run local checks (43).
- [x] Add immediate `#tareas` reload on manual refresh / tab refocus (awaiting in-flight loads while holding `aria-busy`), **Reintentar** recovery on feed-failure alerts (retrying both PR rows and offline activity via `activityBoard.poll`), and **Ver menos** collapse on expanded PR groups with unit tests and operator docs (43).
- [ ] Fran compares it with Resumen and decides whether it replaces it (43).

## Mobile touch targets

- [x] Define shared `--touch-min: 44px` under `@media (max-width: 760px), (pointer: coarse)` in `src/ui/panel.css` and consume it across `src/ui/panel.css`, `src/ui/processing.css`, and `src/ui/loops.css` (44).
- [x] Remove mobile shrink rules below `44px` and expand `.loop-row input` checkboxes to `44x44px` hit areas with an `18px` visible box while preserving `16px` mobile input font size and desktop density (44).
- [x] Add automated CSS contract checks in `src/dashboard-assets.test.ts` and a Playwright mobile viewport audit in `tools/check-mobile-touch-targets.py` covering Resumen, Pull requests, Releases, Loops, and Tareas at `390x844` and `360x844` (44).

## Idle polling and worker history (45–48)

- [x] Reduce idle polling while preserving active work, health and wakeups on both workers.
- [x] Limit periodic history to useful changes and failures without hiding live work or manual actions.
- [x] Verify transitions and regression tests, update Spanish help and the operator guide and run local checks.
- [x] Verify held dependency PRs, reason changes, interrupted pagination, concurrent reconciliation, job ordering and incomplete workflow evidence (47).
- [x] Verify Loop failures, accepted manual actions and release wait transitions. Align dashboard and operator guidance (48).

## Task view grouping and navigation (43)

- [x] Join only the PRs of an active batch into one path. List other PRs held by the same reason in one row without a shared path (43).
- [x] Verify separate owners, live reasons, unlinked tasks and expanding and collapsing PR lists (43).
- [x] Add the **Tareas** tab to the main navigation and the help entry (43).
- [x] Keep the header within the window with five tabs from 360 to 1440 px (43).

Strict Biome and TypeScript checks and the full Bun suite passed locally. In Chromium with the sample preview, an active batch of four PRs kept its joined path, nine groups of waiting PRs showed their count without lines or a path, and the **Tareas** tab was marked as current. The page had no horizontal overflow at 360, 760, 762, 768, 860, 861, 1024, 1181, 1320 and 1321 px. Not checked against production data or with a signed-in session.

## Loop history across planning passes

- [x] Verify the same remote board through planning, recovery and an actual task change on both roles.

## PC backup, billing window, and Bookmark Save batching visibility (50–51)

- [x] Add read-only `billingVariableAPI` (`src/github.ts`), `BillingRouteCache`, `pcQueueStatus`, and `bookmarkGroupStatus` (`src/pc-status.ts`), wire scheduled polling via `Metrics.poll` `onTick` (`src/metrics.ts`, `src/service.ts`), expose `pcStatus` in `Dashboard.snapshot()` and `/dashboard/data` ETag (`src/dashboard.ts`), and distinguish `waiting`, `active`, `reviewUntil`, and `separate` states in `ProjectBatch.description(pr)` (`src/project-batch.ts`) (50).
- [x] Render **Respaldo en PC y lotes** in **Estado del servicio** and the inline billing-window callout in **Configuración → Proyectos → CI de pull requests** (`src/ui/panel.js`), including an in-dialog timer (`schedulePcStatusRefresh` / `clearPcStatusTimer`) that updates queue age, the 5-minute warning transition, billing expiry, and batching/solo countdowns while the dialog stays open and cleans up on close or replacement (51).
- [x] Update `README.md`, `tools/pc-ci/README.md`, `src/page.ts` dashboard `#help`, and Chōwa specifications (`specs/2026-12-24-dashboard-overview/` and `specs/2026-12-23-managed-ci/`) while keeping `tools/pc-ci/` host scripts and systemd units untouched (50, 51).
- [x] Verify unit, snapshot, and live-timer regression tests, strict Biome and TypeScript checks, and local preview rendering (distinct from production rollout, which remains a separate manual step after CI and merge to `develop`).

## Dashboard redesign for local review (52–55)

- [x] Implement the shell, scoped navigation, settings and local themes.
- [x] Share one ordered queue and preserve actions, filters, logs and history.
- [x] Verify real controls, mobile targets, desktop and phone dialogs in both themes.
- [x] Update operator documentation and run regression and packaging checks.

Local verification used Bun 1.4.5, strict Biome, TypeScript, the complete Bun and offline PC CI suites and both container builds. The isolated worker and dashboard smoke checks passed. Chromium exercised the local preview in light and dark themes at 1440, 390 and 360 px, including Back, filters, polling focus, error recovery, proposal review and the separate apply step. The touch audit passed all six views at both phone widths. The preview omits repository import permission and merge-ready PRs. Those paths have automated fixture coverage. Production rollout remains separate.
