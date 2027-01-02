# Implementation plan

1. For criteria 1 and 4, add bounded goal and activity counts to the existing Loops capacity read. Keep the full Loop inventory on its own tab. Use the dashboard snapshot's project totals, current turns, release attempts and validated direct deployment records. Preserve access and cache boundaries.
2. For criteria 1–3, organize Resumen in src/page.ts and src/ui/panel.js around a project table with direct links to queues and details. Use the existing processing states, batch stage and release logic. Keep actions on the filtered list. Explain read-only integrations and waits. Reuse the global limits dialog and current map, Loops, PR and release controls.
3. For criteria 3–4, adapt panel.css for a narrow stacked layout, visible text for states, keyboard focus and stale data. Check refreshing and switching projects. Include representative samples in preview.ts.
4. For criteria 1–5, test counts, scoped navigation, failure states and off-page batches in the existing Bun harness. Exercise the fixture in Chromium at desktop and phone widths. Run the repository checks. Update README, in-app help and the Chōwa records.

5. For criteria 6–7, poll branch heads and Actions in the worker. Match verification refs to their source merge, parent and original run attempts. Project only safe job fields, cache results per project, include changes in the private ETag and tolerate older workers.
6. Add a responsive Post-merge column and an accessible job dialog. Exercise real runner shapes, missing data, retries, refresh, keyboard use and narrow layouts. Update preview, operator guidance and tests.

7. For criteria 8–9, hide `#publication` outside `#releases` and keep `#batch-capacity` and `#turns` hidden on Resumen in `src/ui/panel.js`. Extract `nextScheduledRelease(repos)` shared with `showReleases(repos)` to drive `#overview-schedule` below `#summary` in `src/page.ts` and `src/ui/panel.js`, including the `En pausa` and `Sin horario` fallbacks and the `#releases` link.
8. Add `#wait-summary` below `.toolbar` in `src/page.ts` and `renderWaitSummary(groups)` in `src/ui/processing.js` (registered in `biome.json`), styling both slim strips in `src/ui/panel.css` and `src/ui/processing.css` for desktop and narrow viewports. Update in-app help, `README.md`, and `src/dashboard.test.ts` to cover Resumen/empty-hash visibility, paused and empty states, `#releases` continuity, and Dokploy card placement.

Keep SQL in BatchStore, use shared schema predicates and let PlanningNotes own note keys. Derive the page contract from Dashboard.snapshot and compare script reads with a fixture.

9. For criteria 10–11, separate local Git limits in `src/conflict-merge.ts` from test equivalence. Verify tree sizes and bounded blob reads, retain clean merges, trim surrounding context only when needed, and bound replacements and final files. Exercise both PR shapes and rejection paths in `src/conflict-merge.test.ts`. Update the operator guide and dashboard help.

10. For 12–14 extend ReviewControls and the dashboard snapshot and mutation. Filter PR pickup in pc-queue. Add a project form and scoped shortcuts to the existing accessible service dialog. Verify real preview saves and stale revisions, small viewports and legacy data.

11. For criterion 15, extend the project menu with an explicit all-project choice and an independent reviewer-only action. Compare the listed targets against current Loop membership and routine availability. Test stale forms, persistence, isolation and preview interactions. Check the PR, merge to develop, verify both images and release worker before UI.

## Loop providers by role

Extend project policy validation, snapshot and editor with backward compatible fields. Test mixed updates, stale revisions, the bulk editor and project detail.

## Recovery from stalled reviews

Reuse the protected recovery route and the worker queue, serializing with pollers. Add a confirmation in the batch footer, show the potential subscription cost and keep unrelated recovery guards. Provide a separate Loop verification action and display the current stage.

## Loops URL filter persistence

12. For criteria 16–17, add `serializeUrl(next)` and `hydrateUrl(urlParams)` to `createLoopPanel()` in `src/ui/loops.js`, track `tabExplicit` (preserving explicit `pending` and post-start `active` selections while omitting automatic tab fallback), declare `syncUrl` in `biome.json`, and delegate `#loops` serialization/hydration in `src/ui/panel.js`. Invoke `syncUrl()` inside `display()` after stale-loop validation and page clamping. Cover serialization, hydration, invalid/cross-tab cleanup, stale-loop fallback, page clamping, explicit `tab=pending`, and repo/section clearing in `src/dashboard.test.ts`, and update `README.md`, `src/page.ts` help copy, and Chōwa records.

## Settings validation recovery and modal navigation

13. For criteria 13–14 and 18, classify HTTP 400 as `validation_error` in `sendMutation` when `400` is not in `staleStatuses`, narrow `submitMutation` `staleStatuses` to `[409]` only for Configuración forms (`kind === "worker"`) while preserving `[400, 409]` for `recover`, `release`, and `release-settings`, route non-stale errors to `modalMutation.setError(message, { recoverable: true })`, and release guarded form controls in `finally`. Update `projectControls` `leave()` to block only while `form.dataset.busy === "1"`, keep the `Seguir editando` / `Descartar cambios` confirmation when dirty, and rebuild the form's hidden `revision`, project options, and displayed settings from the returned snapshot before unlocking (`setIdle()`, restoring `defaultSubmit.disabled = false`) once navigation proceeds (`beforeTab`, `repoSelect.onchange`, `Selector de modelos`). Add `parseNonNegativeInt` in `src/quota.ts` and leading-zero normalization in `src/dashboard.ts`, `src/loops.ts`, and `src/ui/panel.js` (`onblur` and pre-submit) while keeping existing min/max/integer bounds and CSRF/revision checks. Cover HTTP 400 recovery, non-Configuración HTTP 400 stale conflict preservation, HTTP 409 navigation escape with snapshot rebuild, busy-state blocking, and leading-zero normalization in `src/dashboard.test.ts` and `src/dashboard-ui.test.ts`, and update `README.md`, `src/page.ts` help copy, and Chōwa records.

## Searchable contextual help modal

14. For criteria 19–20, restructure `#help` in `src/page.ts` with a sticky `.help-header` (`#help-search`, `#help-clear`, `#help-status`), a four-topic tablist (`.help-tabs` with `data-topic="resumen|loops|lotes|metricas"`), four `[data-help-panel]` sections containing plain-language `es-AR` cards and collapsed `Detalles técnicos` `<details class="help-details" data-help-item>` disclosures, `#help-empty`, and `data-help-topic` on all `[data-help]` triggers. Implement `openHelp(topic)`, `resolveHelpTopic`/`inferHelpTopic`, `selectHelpTopic`, `filterHelp`, `syncHelpTabs`, `collapseSearchOpenedDetails`, and keyboard tablist navigation in `src/ui/panel.js` (also adding `data-help-topic="lotes"` to the dynamic empty-state help button). Widen `#help` to `min(760px, 100% - 28px)` in `src/ui/panel.css` with a two-column desktop rail (`>= 720px`) and wrap-safe horizontal pills below `720px`. Cover static copy/disclosure guardrails, contextual topic routing, active-view inference, accent-insensitive cross-topic search, `<details>` auto-expand/collapse, empty state, and ARIA tab/panel role synchronization during search in `src/dashboard.test.ts`, and update the Chōwa records.

## List query rollback and detail modal warning banners

15. For criteria 21–22, add `applyListState(state)` in `src/ui/panel.js` to roll back all list state fields and filter selects to `committedListState` on failed `fetchListPage` when `keepRows` is true, calling `display(undefined, true)` when `repo` changed to restore repository-dependent UI without issuing an extra list request, and re-running `updatePressed()` and `syncListToolbar(...)`; bind the error notice's **Reintentar** callback to reapply `attemptedState` (calling `display()` when `repo` changed, else `displayList()`). Add `detailWarningCallout(message, onRetry)` in `src/ui/panel.js` and layout styles (`.detail-warning`, `.detail-warning-body`, `.detail-retry`) in `src/ui/panel.css`, passing `options.warning` to `renderBatchDetail` and `renderPRDetail` for cached fallbacks and rendering the callout in non-cached error states. Cover list rollback, repository rollback, `Reintentar` restoration, and `batchDetail` / `prDetail` warning banners in `src/dashboard.test.ts`, and update `README.md`, `src/page.ts` help copy, and Chōwa records.

## Loop batches in the map

After worker scheduling and status calculations, project linked PRs and confirmed Loop receipts into read-only summaries. Verify group membership against the ordered revisions, base and authenticated integration records. Match reviews and PC checks by current commit. Join the existing list, search and detail indexes before pagination. Reuse the map with a Loop label, links to the sources, checks and verified merge commit. Test missing data, stale revisions, grouped and individual flows, UI rendering, correct totals and query counts. Verify production separately after the signed worker and UI releases.

## Live worker activity

Track concurrent operations on the worker and combine them with current job state at authenticated GET `/dashboard/activity`. Use the worker’s reservation order and exclude projects already shown in active batches or PC waits. Poll every five seconds in visible tabs. Render text only and retain 100 in-memory events without exception payloads.

## CI and review diagnostics

Keep the first CI failure detail alongside the queued retry. Use the structured check and per-PR review metadata for compact and expanded explanations. Match Loop PC and confirmation requests to the reviewed head and base within their three-minute lifetime, independently of the worker's admission decisions.

## Project progress in live activity

Compute project reasons alongside the cached global map. Match current ownership and exact planning notes before applying filters or pagination. Combine the result with the five-second activity feed. Use a single scrolling list per view, an expansion control and text-only event descriptions. Check mobile and desktop layouts, stale polling, full inventory and release compatibility.

Deduplicate worker admission notes and the global PR list by project and PR. Show admission waits alongside candidates still being evaluated, even when no batch owns the project.

Drive the live list and worker activity attribution from the same project inventory as Resumen. Index turns, processing counts and integrations as activity details. Retain the five-second worker feed, existing map refresh, server-side controls and real shared capacity. Exercise mixed projects, duplicate appearances, a newly registered project, pauses and narrow screens.

## Current projects on the batch map

For 25–26, use the complete dashboard inventory before pagination. Match native turn IDs, actual Loop integrations and running reviews to their latest rows. Select one batch per project, then limit the default map to four. Reuse the dashboard query for the snapshot, project selection and bulk actions. Add **Actuales** and **Historial** in the existing mode switch. Offset map navigation by the live panel height. Keep the previous list for older workers and for explicit history queries. Test a crowded Loop history, priority, pauses, empty results, filters, navigation and refresh.
For 27, remove project queue rows and queued reservations from the current map. Keep the aggregate wait explanation and separate history. Verify zero through four distinct working projects, including eight pending PRs with four free slots.

## Shared project turns

Use the same execution snapshot for project totals, available capacity and current map. Render a task without a PR directly and keep waits outside the map.

## One live project overview

For 30–31, group the existing live snapshot in src/ui/activity.js, project it into expandable rows in panel.js and put scoped PR counts, global limits and release timing alongside the board. Replace the sticky tabs in page.ts and the associated styles in panel.css and processing.css. Keep the map and metrics as secondary controls and route direct searches into the correct view.

For 32, exercise the activity projection and navigation in the Bun dashboard harness and check actual polling, disconnected readings, resizing, disclosure and focus in the local Chromium preview. Update help, README and the index, then run the repository gates.

## Batch results and stable live updates

For 33, combine the tabs from prototype A with the compact successful rows from B. Use the planner projection above separately paginated results. Partition the latest attempts before pagination and reuse the existing query for filters and bulk selection. Preserve the old worker response and URL paths. Verify transitions, scopes and error recovery with Bun and the local preview.

For 34, reserve space for project summaries, timing and capacity. Keep variable-length operation lists inside bounded disclosures and the existing worker log. Simulate short, long, simultaneous and missing readings in Chromium and measure row and map positions. Update in-app help, operator instructions and verification notes.

## Full PR history

For 35–36, extend computeCharts in src/dashboard-query.ts with a bounded full-history series per project and for all projects. Reuse the classified snapshot and existing category predicates. Keep the recent series for older clients. In page.ts and ui/panel.js, restore the visible cards, label the period and scale each curve to fit. Verify dates, counts, filters, compatibility and responsive layouts. Update the guide and help.

## Project cards and integrated PRs

For 37, use the existing activity feed and inventory in panel.js and activity.js. Replace the board and sidebar layout in page.ts, panel.css and processing.css with a responsive card grid and compact controls. For 38, store GitHub merges separately during metrics sync, backfill existing installations in bounded pages and serve a private, paginated query. Render the project, PR, author, branch and merge time. For 39, move the old processing map to a technical route linked from help. Test the dashboard harness, mixed merges, old links, live refresh and responsive layouts. Update help and README, then run the local gates.

For 40, separate the project buttons from their controlled regions in panel.js. Place those regions below the card container in normal document flow. Keep the active project by repository name when rendering updated data. Test the first, middle and last positions, switching, closing, keyboard focus, refresh and the phone strip.

For 41, use the planner's PR inventory for the dashboard quota, current map, global settings and live meter. Keep other activity on the cards and support the previous worker's combined task and review rows. Check initial, refreshed and disconnected readings and update the operator guide and help.

## Collapsible live activity and stable polling

For 42, add `#live-toggle` (`Ocultar detalle` / `Mostrar detalle`), `#live-summary`, and `#live-body` in `src/page.ts` (removing `role="status"` from `#live-status`), and wire `localStorage` persistence (`stitch-live-collapsed`) with a `<= 690px` collapsed default in `src/ui/activity.js`. Replace unconditional `replaceChildren()` calls during 5-second polls with `reconcileKeyed()` and `updateActivityLine()`, route worker state transitions through `#notice-status`, enrich `#live-brief` with waiting counts and turn usage, and add the sticky `#live-log-paused` banner with `#live-log-resume` (**Ir al inicio**) in **Registro del worker**. Style collapsed state, sticky pause banner, and mobile `>= 44px` touch targets in `src/ui/panel.css` and `src/ui/processing.css`. Cover all behaviors in `src/dashboard-assets.test.ts` and update `README.md`, dashboard help in `src/page.ts`, and Chōwa records.

## Task view for side-by-side evaluation

For 43, add a section in `src/page.ts` and render it from `src/ui/panel.js` with the existing PR list, activity and rollout data. Map worker reasons to a lane, step and timing in one table with a literal fallback. Poll every ten seconds only while the route is open and redraw only on visible changes. Expose `tasksPanel.reload()` to bypass the 5-second display throttle, await any in-flight `load()` for the same repo, retry `activityBoard.poll()` (deduplicated in `src/ui/activity.js`) whenever the activity feed is offline, and reset the 10-second polling timer; wire `refresh()` to await `tasksPanel.reload()` on manual refresh and `visibilitychange` (while holding `aria-busy` even on `304` `/dashboard/data` responses) without duplicating 60-second auto-refresh. Add a **Reintentar** button (`disabled` while retrying) to the feed-failure alert and a **Ver menos** collapse toggle reusing the same focus key on expanded PR groups. Keep the diff inside the files the automatic interface release accepts, with styles in `src/ui/panel.css` and tests in `src/dashboard-ui.test.ts` and `src/dashboard-assets.test.ts`. No worker or API changes.

## Idle polling and worker history (45–48)

Use the shared service scheduler in both roles. Derive the next delay from local scan results, with bounded discovery for idle repositories. Separate in-flight activity from retained events. Track outcomes at the source, including changes to a stored Dependabot blocking reason, and exclude timestamps and bookkeeping writes. Check project availability after each page of discovery and each reconciliation wave. Keep user actions and error handling independent of background history. Test idle, active, failure and concurrent paths, then run the local gates and check the guide and dashboard help.

For 47–48, aggregate retry signals from bounded Dependabot reads, compare post-merge jobs by identity and use job evidence to select the interval. Record manual Loop outcomes and operation errors at the point of acceptance or failure. Track board read errors separately. Compare release wait reasons and messages without exposing arbitrary text. Cover the cases with fixture tests, including conflicting and concurrent signals, and check both help surfaces.

For the task view grouping in 43, key a group by the active batch from the activity snapshot when the PR belongs to one, and by the wait reason otherwise. Render the second kind without the merge lines or the step path. Add the tab to the shared navigation markup, which already marks the current section. Cover both kinds of row and a single PR in `src/dashboard-ui.test.ts`.

## Loop history across planning passes

Capture the remote work signature at read time. Preserve it on failure and exercise the full Loop cycle with repeated fresh copies of a board.

Keep task rows separate by owner and step. Include batch reasons in the render signature, retain each source’s explanation and test toggling short and long lists plus standalone Loop tasks (43).

## PC backup, billing window, and Bookmark Save batching visibility (50–51)

For criteria 50–51, add `billingVariableAPI` in `src/github.ts`, `parseBillingVariable` / `BillingRouteCache` / `pcQueueStatus` / `bookmarkGroupStatus` in `src/pc-status.ts`, scheduled `onTick` polling in `src/metrics.ts` and `src/service.ts`, distinct `ProjectBatch.description(pr)` copy in `src/project-batch.ts`, and `pcStatus` snapshot + ETag integration in `src/dashboard.ts`. Render **Respaldo en PC y lotes** in `healthDetail` and the inline billing callout in `projectControls` in `src/ui/panel.js`, adding an in-dialog `pcStatusTimer` (`nextPcStatusTickMs` / `schedulePcStatusRefresh` / `clearPcStatusTimer`) that updates queue age, the 5-minute warning transition, billing expiry, and batching/solo countdowns while the dialog stays open and cleans up on close or `showDetail` replacement. Cover unit, snapshot, and live-timer regression tests in `src/project-batch.test.ts`, `src/pc-status.test.ts`, and `src/dashboard.test.ts`, and update `README.md`, `tools/pc-ci/README.md`, `src/page.ts` dashboard help, and Chōwa specs.

## Dashboard redesign for local review (52–55)

- Build the shared shell in page.ts and the versioned classic UI bundle. Reuse the local Inter font, SVG symbols and a theme-aware canvas landscape. Preserve CSP and HTML size limits.
- Use the existing activity and paginated PR readers for both queue views. Normalize recorded timestamps before grouping and sorting. Retain the existing detail, recovery, review, release and project forms.
- Add scoped overview panels and shortcuts to the real settings, Loop filters and diagnostics. Adapt the reference where the worker exposes different data or permissions.
- Update the guide, task and asset assertions and touch audit. Verify with the isolated preview, strict CI checks and local container smoke tests.
