# Make the private dashboard explain current work

Status — Done

Fran requested the redesign and implementation, with ongoing documentation and spec maintenance through Chōwa.

## Problem and scope

The batch map mixes historical outcomes with work in progress. Review waits, open integration PRs, PC checks, Loop activity and deployments can require visits to several screens to interpret. An operator should be able to tell where work is progressing, where it is waiting and where an action is available.

Use the authenticated dashboard data, including project selection, processing counts, worker limits, current work, Loop and release state. Keep the Spanish interface and existing controls. Do not change automation, permissions, approval requirements, deployment policies or public status.

## Acceptance

1. Show each selected import once on Resumen, including projects with no open PRs. Cover Loops, open PRs, review and CI, and the latest release or direct deployment. Keep the detailed batch map and release history accessible below or through their existing links. Changing the map page or search must not change project totals.
2. Label Bloqueados, Manuales and PRs with available bulk actions separately. A blocked PR can be waiting for automation. A conflict may have an action even when eligible. Never add these counts together. Link to corresponding filtered queues or details and preserve the relevant project. Keep bulk operations scoped to the actual filtered list.
3. Explain automatic waits and manual decisions using current evidence. Identify integration PRs as read-only. Separate queued PC offers from running checks and retries from scheduled releases. Keep global limits explicitly labeled. Show a reason or a detail link when work stalls.
4. Handle empty, stale, paused and unavailable data without implying success. Keep existing filters, URLs, dialogs, refresh, keyboard navigation and narrow screens usable.
5. Exercise representative states with local fixtures and automated checks. Update the operator guide and keep related specs, tasks and index in sync. Make the maintenance convention discoverable to future contributors.

## Spec refinement

Status: completed

Round 1 — Fran chose project activity first, separate counts and full workflow coverage. The overview uses the latest synchronized data. Live orchestration changes, new permissions and production rollout are outside this redesign. Fran confirmed this revision for implementation.

## Post-merge visibility

6. Show the current post-merge Actions checks for each project in Resumen, tied to the published branch and commit. Identify GitHub and PC from executed jobs. Keep verification runs separate from PR checks and deployment state. Show the original attempt when a PC retry succeeds, with links and job outcomes in the detail dialog.
7. Missing runs, incomplete evidence, skipped jobs, pending work, failures and stale reads must be distinguishable. Keep reads scoped to the private dashboard, independent of browser refresh, without changing CI or release decisions.

## Slim Resumen strips

8. Keep Resumen (`#resumen` and empty hash `""`) focused on the project board (`#overview`) and active batch flow (`#workspace`) by hiding the duplicate publication section (`#publication`) and capacity accordion (`#batch-capacity` / `#turns`). Render `#publication` (`#next-release`, `#projects`, `#history` and Dokploy deployment cards) only on `#releases`. Replace them on Resumen with:
   - A slim `Próxima ventana` strip (`#overview-schedule`) below `#summary` showing the earliest non-paused ART release window, `es-AR` day label, target repository summary (`<repo>` or `<repo> y N más`), and a `Ver releases` link to `#releases`.
   - A slim single-line eligible-PR wait summary (`#wait-summary`) below `.toolbar` in `Lotes` mode combining `turnExplanation(data.turns)` with global free turns from the same planner snapshot as the map.
9. Handle empty, paused and non-`Lotes` states cleanly: hide `#overview-schedule` outside Resumen or when no projects are visible; show `En pausa` when publishable projects in scope are all paused and `Sin horario` when none have a scheduled window; keep `#wait-summary` visible when any project is running PC backup CI (`status === "pc"`) even with zero eligible PRs (showing the PC backup CI count and explanation alongside global free-slot counts), and hide `#wait-summary` when `data.turns` has neither waiting eligible entries nor active PC backup CI waits (empty or idle-only), in `Sin lote` mode, or outside Resumen (such as `#prs`). Keep both strips responsive without clipping or horizontal overflow at desktop and mobile widths.

Preserve atomic batch and job changes, conditional recovery and note expiry. Check top-level snapshot fields read by classic scripts, including legacy pagination fallbacks.

## Conflict proposals in Bloqueados

10. For single and bulk proposals, let Git combine verified text files changed on both branches, including large files such as those in #256 and #248. Keep clean edits in the candidate. Show only actual conflicts to the model and operator. Bound local reads and reconstructed files separately from model input.
11. Send complete conflict blocks with up to 12 surrounding lines per side and at most 300,000 serialized UTF-8 bytes overall. Shorten optional context first. Stop before inference if the conflicts alone exceed the budget. Keep proposal approval, revision checks, candidate verification and unrelated test equivalence limits intact.

## Project settings (Fran's follow-up)

12. Open Configuración from the project picker area or a specific overview row. Keep the repository selected across saves. Group its batch allowance, Claude activity and cap, Loop reviewer, CI policy, workflows and batch selector together. Distinguish shared limits and unavailable features. Preserve the existing worker controls and support older snapshots.
13. Save only the named project with server-side scope, availability, field and revision checks. The dashboard cannot disable [required GitHub checks](../2026-12-23-managed-ci/spec.md#integration-gate) or grant the direct Loop exception. Allow suppressing new PC fallback requests for PRs independently of release and post-merge work. Keep workflow and job definitions under server control. Return recoverable inline validation errors on HTTP 400 so operators can correct and resubmit without refreshing, and reserve stale revision locks (`Actualizar panel`) for HTTP 409 conflicts while keeping non-busy navigation away from `Proyectos` unblocked (with unsaved-changes confirmation when dirty).
14. Verify project isolation, validation/stale recovery, keyboard and phone layouts, documentation and local gates. No production changes.

## All Loop projects

**Gestionar apps** uses the [one import registry](../2026-12-22-loops-to-great/spec.md#one-import-registry). All six existing projects appear once under **Importadas** after migration. Remove the special **Configuradas en el servidor** category. Show each available, ambiguous or read-only association under the same rules for all repositories. Offer the same settings, pause, removal and reimport controls for every project, including the orchestrator. Explain unavailable actions using current permissions, configuration or missing evidence. A project that loses access stays visible with its reason until explicitly removed. Reconcile membership on import, removal and restart across Loops, PRs, the map, filters and worker activity. Keep historical records accessible.

15. Fran requested a menu to switch Loop PR reviews across all projects. Show current reviewers and unconfigured projects. Save the exact eligible set of imports in one transaction independently of the visible filter. Reject changed membership or revision. Preserve all project limits, CI, pauses and ongoing claims. Support reverting to Claude and later single-project changes. Deploy the verified merge to both services.

## Loop providers by role

Offer per-project and bulk controls for each Loop role and shortcuts for all three. Leave unselected roles and unrelated settings unchanged. Show saved values and support a manual switch back after quota reset.

## Recovery from stalled reviews

Support an explicit, confirmed retry in the detail for a timed-out integration session without a PR. Never retry an uncertain dispatch. Recheck for late results, moved or superseded sources and pauses before enqueue and dispatch. Preserve history, approvals, CI and quotas. Show an actionable status for stalled Loop PRs.

## Loops URL filter persistence

16. Extend the dashboard URL query-parameter router (`buildViewUrl`, `syncUrl`, `hydrateFromUrl`) to `#loops` using `repo`, `loop` (`<repo>/<goalId>`), `tab` (`pending`, `active`, `review`, `history`), `advice` (`suggest`, `review`, `stale`, `reject`, `waiting`, separate from PR `verdict`), `history` (`tasks`, `archived`, `dismissed`), `q` (trimmed `#loop-search`), and `page` (0-based integer). Update the URL in place via `history.replaceState` without triggering extra network fetches.
17. Omit default/automatic parameters so unfiltered `#loops` stays clean (`/dashboard#loops`), while preserving explicit tab selections — including explicit `tab=pending` when **Pendientes** is empty and `tab=active` after starting a task — and always pairing non-default `history` sub-views with `tab=history`. Enforce cross-tab rules (`advice` only on **Pendientes**, `history` only on **Historial**), safely ignore and strip invalid or cross-tab parameters, clamp out-of-range `page` values to the last available page, clear removed `loop` parameters (and `page`) after showing the existing stale-loop notice, and clear Loops-specific parameters on `#repo` or section switches. Keep `#resumen`, `#prs`, and `#releases` URL behavior unchanged.

## Settings validation recovery and modal navigation

18. Separate HTTP 400 validation errors from HTTP 409 stale revision conflicts across **Configuración** forms (`Proyectos`, `Límites globales`, and `Pausa`): keep submit buttons visible and enabled on HTTP 400 so operators can edit and resubmit inline, reserve the stale lock (`Actualizar panel`) for HTTP 409 conflicts, allow non-busy navigation away from stale `Proyectos` forms (`Estado`, `Límites globales`, `Pausa`, project selector, and `Selector de modelos`) with `Seguir editando` / `Descartar cambios` confirmation when dirty and lock reset on leave, and normalize leading-zero non-negative integers consistently on client inputs and server validation while enforcing all existing min/max/integer bounds and CSRF/revision checks.

## Searchable contextual help modal

19. Restructure the `#help` dialog (`Cómo funciona Stitch`, preserving `<dialog id="help" aria-labelledby="guide">`, `<h2 id="guide" tabindex="-1">`, `<ol class="steps">`, `#batch-rule`, and both `<dl class="guide">` glossaries) into four workflow tabs (`Resumen y configuración`, `Loops`, `Lotes y PRs`, and `Métricas y conteos`) rendered as a left navigation rail on desktop (`>= 720px`) and horizontal wrap-safe pills on narrow screens (`< 720px`) with keyboard tablist navigation (`ArrowLeft`, `ArrowRight`, `ArrowUp`, `ArrowDown`, `Home`, `End`). Annotate every `[data-help]` trigger (including the dynamic empty-state help button) with `data-help-topic` so `openHelp(topic)` activates the requested topic or infers it from the active dashboard view (`#loops` → `loops`, `#prs` → `metricas`, `#releases` → `lotes`, default → `resumen`), clears any prior search query, resets `scrollTop` on the dialog and `.dialog-body` to `0`, and focuses `#guide`.
20. Provide a pinned, accent-insensitive live search bar (`#help-search`, `#help-clear`, `#help-status`, `#help-empty`) that filters `[data-help-item]` entries across all four topics, automatically expands matching collapsed `Detalles técnicos` `<details>` disclosures, and collapses search-opened blocks when cleared. Synchronize tab `aria-selected`, roving `tabIndex`, and panel `role` during search (`tabpanel` with the sole matching tab selected on single-topic matches; `region` with `aria-selected="false"` across tabs on zero or multi-topic matches) and restore the active topic and `tabpanel` roles on clear. Keep default visible copy concise in plain `es-AR` operator language (correcting `"reintentar descartes"` to `"Reintentar consulta"`), move internal API/retry/URL/VM/`stitch-ci` mechanics into collapsed `Detalles técnicos` `<details>` blocks, and omit internal Python AST test heuristics (`EXPECTED_*`, `pytest.raises`).

## List query rollback and detail modal warning banners

21. When `fetchListPage` fails in `displayList` while preserving previously loaded rows in the same view (`keepRows === true`), roll back `page`, `loose`, `category`, `processingFilter`, `repo`, `search`, `order`, and every filter select to `committedListState`, re-render repository-dependent UI (`#repo-label`, `#new`, status, overview project board/schedule, and `#metrics`) without issuing another list request when `repo` changed, and re-run `updatePressed()` and `syncListToolbar(...)` so mode buttons, metric cards, filter chips, pagination, and `location.search` match the displayed rows. In the error notice («No se pudo actualizar la lista. Se muestran los últimos datos disponibles.» or «No se pudo cargar la lista.»), keep **Reintentar** bound to `attemptedState` so clicking it reapplies the rejected query (and repository-dependent UI when `repo` changed) and retries `displayList()`, distinct from **Actualizar panel**, which refreshes the currently displayed scope.
22. When `/dashboard/batch` or `/dashboard/pr` fails in `batchDetail` or `prDetail`, render a `.callout.orange` warning banner (`role="alert"`) with an inline **Reintentar** button: prepend it above cached summaries (explaining that live batch details and recovery links, or live PR details, scope decisions, and batch history, failed to load and the saved summary is shown) and show it in non-cached error states (preserving the GitHub link for PRs), while respecting `AbortError` and sequence guards (`listSeq` / `detailSeq`).

## Loop batches in the map

23. Include linked work from projects integrated by Loop in **Mapa de lotes**. Show a single row for a group or an individual PR, with the current wait and a link to the merge commit only after a confirmed worker receipt and synchronized merge. Preserve exact PR searches, filtering, details and totals. Keep unassigned PRs in **Sin lote**. Never create a second processing job, expose private review output or offer actions unsupported by the current stage and permissions.

## Live worker activity

Keep live worker activity pinned across views and filters, independent of batch capacity. Show all tracked operations, project work and waits with current stage, timing and a bounded event log. Distinguish an idle snapshot from failed polling. Report the current project reservation separately from occupied slots and omit older holds that no longer control dispatch.

## CI and review diagnostics

24. Show available failed check names on the first CI retry, affected PRs on review blocks and a clear fallback for verdict-only records. Reserve active Loop CI status for current requests. Do not treat an approval as running checks or a generic CI wait as a pause while the PC is validating that revision.

## Activity and available batch slots

Give running work, waits, global project turns and worker events separate views in the sticky panel. Count all current tasks, excluding queued, paused and stale work from the running count. Explain each project's capacity and blocking PR from the complete inventory. Differentiate waits that reserve only a PR. Keep the last reading visible on failed polls.

Explain a mixed queue with the specific PRs waiting for Loop and the remaining candidate count, including when a deferred recovery is newer than the project inventory.

The live Lotes view must list every dashboard project once, in the same order as the overview, including projects with no shared worker turn or current PR. Use the complete inventory for project attribution and counts, independent of filters and pagination. Show current integrations and checks alongside review, pause and idle states. Show the global project limit separately from the number of registered projects. Never grant a project dispatch permissions or consume a slot for displaying it.

## Current projects on the batch map

25. **Actuales** and **Lotes** use the same [global batch planner](../2026-12-25-batch-planner/spec.md#one-planner-for-all-projects) snapshot as **Actividad por proyecto**. Show one current row per executing project, including Stitch Orchestrator, Bookmark Save and future imports. Show the actual stage and link to the task, review, group or CI check. A project can be working before it has a PR. Never fabricate an integration batch or offer actions unsupported by the underlying workflow.
26. Preserve the full paginated **Historial**, searches, PR details, **Sin lote**, URL restoration and scoped bulk actions. **Con turno activo** matches confirmed planner turns across all workflows. Filters restrict the visible rows only. Always compute global totals before filtering and pagination.
27. The **Lotes** numerator counts distinct projects executing work, once each, across every path. The denominator is the configured project limit, four by default. **Tareas** counts Stitch tasks against their own limit. **Elegibles** and **En curso** count PRs. Review usage retains its 24-hour window. A running PC check counts once for its project. Queued offers, passive waits, unconfirmed sends, paused work, historical results and idle projects cannot fill the current map. Show any capacity reserved for an unconfirmed dispatch separately. Report the number of turns the planner can actually assign. If the limit drops below current use, show all existing active projects and zero free turns while they finish.
28. With 39 eligible PRs across six projects, two running tasks and one active PR all in Bookmark Save, show **Tareas 2/10** and **Lotes 1/4** if that is the only working project. A confirmed Stitch review adds a second project before integration begins. Three independent starts alongside Bookmark Save yield **Lotes 4/4** and four distinct rows. Verify updates on handoff, release, lost polling and restart. Keep the last known reading marked stale on failure.
29. For each idle project show the specific next step or blocker and the affected PR when known. Distinguish a queued review from a running review and a missing wait reason from confirmed readiness. The aggregate wait summary includes all project paths. With zero confirmed work, keep **Actuales** empty and show the reasons separately.

## One live project overview

Fran requested a simpler dashboard with a single explanation of what is happening. This revision replaces the four live tabs, the pinned list and the always-visible map in the earlier layout criteria. Use **Turnos de proyecto** for the former **Lotes** capacity reading and **Tareas de Loop** for **Tareas**. Keep the private Spanish interface, worker and permission boundaries.

30. Show one expandable row per project in inventory order. Combine the five-second reading and the synchronized project context. Show the actual step, PRs or task, timing when known and a specific reason for a wait. Preserve simultaneous operations and distinguish stale data, pauses, reservations and unconfirmed activity from execution.
31. Keep global worker capacity and the last 100 events available independently of the project filter. Display a parallel Codex review and a Stitch task on the same project row. Only the review uses a PR turn. Separate PR counts and actions by scope. Expose the full batch map, history and PR trends on demand. Preserve existing URLs, scoped actions, keyboard search and detail links.
32. Poll without collapsing open rows or disrupting keyboard focus. Keep the last good reading on disconnect. Verify mixed states and responsive layouts using the local preview. No rollout or change to scheduling.

## Batch results and stable live updates

Fran requested a combined map and a stable live overview. These requirements replace the separate Actuales and Historial controls in 25–29.

33. In **Lotes**, keep confirmed work above successful integrations on every page. **Fallidos** isolates failed checks, blocks and attempts requiring intervention. Keep passive waits and queued work discoverable without counting them as active or successful. Preserve **Sin lote**, project scope, advanced filters, historical searches, links, detail and bulk action scope.
34. Keep the five-second activity updates without pushing the project list or map up and down. Show the full text and simultaneous activities on demand. Preserve disclosure, keyboard focus and the last reading on disconnect. Check desktop and phone layouts with changing content.

## Full PR history

Fran wants the four cards visible again and confirmed that the scope includes every synchronized Stitch PR from the first record. This replaces the on-demand PR trends in criterion 31.

35. Show Abiertos, Revisados, Modificados and Rechazados below the Pull requests header on both lists. Keep the project selector, category filters and keyboard behavior. Scope the totals to source PRs across the full history, independent of list filters, pagination and Loop task linkage. Keep worker integrations separate.
36. Cover the entire available range in the four curves. Group current matches by last update in Buenos Aires from the earliest dated PR in scope through today. Describe this basis clearly. Preserve totals for undated PRs and handle short or empty histories. Keep existing clients and workers usable during upgrades.

## Project cards and integrated PRs

Fran requested compact project cards above a single list and then clarified that grouping is an implementation detail. These criteria replace the primary map layout in 30–34.

37. Keep the current activity, waits, counts, timing, alarms and project actions accessible from compact cards. Keep refresh, focus and stale readings stable. Show the list by default at desktop and phone sizes.
38. Fran confirmed that every GitHub merge across the selected repositories belongs in this list, including other branches, tools and forks. Show one row per merged GitHub PR with its actual merge time. Keep original PRs that were only closed out of this list. Apply scope, search and order before pagination. Keep the imported history read-only and separate from Stitch metrics, eligibility and actions. Indicate partial history during backfill.
39. Use PR terminology in daily workflows. Keep grouping, selection and troubleshooting in separate technical details. Preserve access to unresolved work, permissions, filters and existing links. No changes to dispatch or merge behavior.

40. Keep a single project detail below the full grid or horizontal strip. Switching or closing it must preserve the order and positions of all project cards. Keep the selected project, keyboard access, activity and scroll position across refreshes. Preserve automatic expansion for the project filter.

## PR turns and Loop tasks

41. This replaces the capacity examples in 27, 28 and 31. Count only confirmed PR work in **Turnos de proyecto** from first render through live refresh. Keep ongoing tasks in **Tareas de Loop** and on project cards, even when a task links to a PR. Three tasks in two projects use zero PR turns. An independent review or a running PR check adds one. Show pending PR reservations separately and keep filters global for capacity.

## Collapsible live activity and stable polling

42. Make the **Proyectos** live-activity card (`#live-work`) collapsible with **Ocultar detalle** / **Mostrar detalle** (`#live-toggle`, `aria-expanded`, `aria-controls="live-body"`). Default to collapsed on narrow screens (`<= 690px`) and expanded on desktop, persist the operator's choice in `localStorage` (`stitch-live-collapsed`) across visits and 5-second polls, and render an inline summary (`#live-summary`) when collapsed. Reconcile live activity rows in place by key so active text selection and scroll state survive 5-second polls. In **Registro del worker**, show a sticky **Pausado** banner with buffered new-event count and an **Ir al inicio** button whenever `.dialog-body` is scrolled (`scrollTop > 0`), auto-resuming when scrolled back to top. Remove `role="status"` from `#live-status` so only worker state transitions announce through `#notice-status`. Enrich `#live-brief` with waiting count and turn usage, and keep mobile (`<= 690px`) interactive controls in `#live-work`, `#live-compact`, and `#live-log-paused` at least `44x44px`. Update the operator guide and dashboard help to explain **Mostrar detalle** / **Ocultar detalle**, the persisted preference, and the paused log banner.

## Task view for side-by-side evaluation

43. Add a private `#tareas` route and leave Resumen, Loops, Pull requests and Releases as they are. Show every open Stitch PR, unlinked Loop task, Dependabot update and release under whoever holds the next step: working, Fran, the worker or a new commit. Each row shows the blocker, how it resolves and when it is next tried. Show the **Código → Revisión → CI → develop** path for individual PRs and active batches. Join into one path only the PRs of an active batch with the same owner and step. Keep distinct reasons visible and refresh them when they change. Count only PRs in PR groups and support expanding and collapsing the list. Other PRs of one project held by the same reason share a collapsible row that states their count and step, without joining lines or a common path. State a time only when the worker's schedule or a recorded limit supports it, otherwise say **Sin hora**. Show unknown reasons as written. When the worker closes its queue to update, explain it above the tasks with the latest reopening time and the existing postpone action. Manual **Actualizar panel** and tab refocus (`visibilitychange`) reload `#tareas` immediately without waiting for the 10-second poll (awaiting any in-flight task load and holding `aria-busy="true"` on `#refresh` even on `304 Not Modified` `/dashboard/data` responses), while 60-second background auto-refresh leaves `#tareas` polling un-duplicated. When PR rows or the shared activity feed fail to load, show the **Sin conexión** alert with a **Reintentar** button that disables while retrying, deduplicates concurrent clicks, and retries the shared activity poller as well when activity is offline. Fran compared both views on 2027-01-01 and asked for a **Tareas** tab in the main navigation, after Resumen.

## Mobile touch targets

44. Extend the `44x44px` mobile control floor in criterion 42 from live-activity sections to every visible interactive control across Resumen, Pull requests, Releases, Loops, and Tareas. Define a shared `--touch-min: 44px` CSS custom property inside `@media (max-width: 760px), (pointer: coarse)` in `src/ui/panel.css` and consume it across `src/ui/panel.css`, `src/ui/processing.css`, and `src/ui/loops.css`. Remove mobile shrink rules that drop controls below `44px`, keep mobile text inputs at `font-size: 16px`, expand `.loop-row input` checkboxes to a `44x44px` tap target while keeping the visible checkbox icon at `18px`–`20px`, maintain zero horizontal overflow at `390x844` and `360px`, and leave desktop density above `760px` unchanged.

## Idle polling and worker history

45. Fran requested quieter background polling and history on both the projects worker and maintainer. Keep running checks visible while they execute. Omit successful empty passes and repeated unchanged observations from the event history. Keep real transitions, operator actions, failures and the bounded, sanitized log. Independent overlapping tasks must not attribute an unrelated change to an idle pass.
46. Discover immediately at startup. After an empty scan, allow up to five minutes between Dependabot scans, two minutes between GitHub inventories with Loop and five minutes between settled post-merge checks. Restore normal frequency for pending work and failed reads. Preserve Loop's existing active and idle intervals, manual wakeups, scheduling controls, current selections, health and rollout readiness. Do not change merge gates or access.

47. An open Dependabot PR excluded by a human hold can settle. A failed read or another pending candidate still needs the short interval. Keep bounded reconciliation and stop scheduling reads when another flow takes the project. For post-merge checks, treat missing jobs on a successful workflow and unconfirmed or running jobs as pending. Reordering the same jobs must leave history unchanged.
48. Record accepted manual Loop requests once, including sync and cancellation. Exclude rejected, stale and throttled requests. Report failures at verification or submission without sensitive details. Distinguish board read recovery from task changes. Record changes to a release wait even within one phase. Keep the operator guide and dashboard in sync about the GitHub history requirement.

## Loop history across planning passes

49. Both worker roles compare successive remote boards before local planning annotates tasks. Identical reads with local progress or a transient read failure yield no task update. Retain real changes, failures, recoveries and manual events.

## PC backup, billing window, and Bookmark Save batching visibility

50. Expose server-side `pcStatus` (`billing`, `queue`, `bookmarkGroup`) in the private dashboard snapshot and ETag without modifying `tools/pc-ci/` scripts, systemd units, `src/managed-ci.ts`, or the `loop_pc` SQLite schema: read `STITCH_PC_BILLING` via a least-privilege read-only GitHub client with ETag revalidation only on scheduled sync ticks when `bookmark-save` is active, unpaused, in `auto` CI mode, and not rate-limited (clearing on HTTP 404 or expiry); query active `loop_pc` rows (`updated > now - 180_000`, excluding `inactive: true`) and track `firstSeen` wait age in the dashboard (`pcQueueSeen` across snapshots and scheduled sync ticks) so wait age survives worker `updated` refreshes without schema migrations; query `bookmark_groups` safely for `active`, `waiting`, and `separate` (distinguishing `reviewUntil` pending review from solo fallback windows); and report distinct `es-AR` batching/solo descriptions in Loops.
51. Render **Respaldo en PC y lotes** inside **Estado del servicio → Estado** (**Ruta por facturación**, **Cola en PC**, **Lote de bookmark-save**, **Respaldo individual**), highlighting queue waits at `>= 5 min` in orange with a suggestion to check PC temperature or memory while explicitly stating that host temperature and memory are not reported directly. Refresh all time-derived values (queue wait age and 5-minute warning transition, billing route expiry, and batching/solo countdowns) via an in-dialog timer while **Estado del servicio** stays open, with cleanup on dialog close or replacement. In **Configuración → Proyectos → CI de pull requests**, show an inline billing-window callout while `STITCH_PC_BILLING` is active and unexpired in `auto` mode and remove it automatically on expiry.

## Dashboard redesign for local review

Fran approved the Spanish desktop and mobile layout and a single time-ordered queue. This revision supersedes the earlier task lanes and project carousel.

52. Share project scope, search, theme, worker status and accessible navigation across Resumen, Tareas, Pull requests, Loops, Releases and Configuración. Retain the diagnostic routes, URL state, history, keyboard shortcuts, polling, retry and focus recovery.
53. Preview the five latest work groups in Resumen. Tareas shows the whole queue by most recent known activity, undated groups last. Keep manual decisions, Loop questions, pauses and dependency warnings in the relevant rows with reasons and links. Distinguish future retries from past activity.
54. Show only observed values. Keep global capacity, GitHub merges and integrated Stitch PRs distinct. Never infer totals from a page. Preserve server-side eligibility, confirmations, repository, PR, SHA and session checks. Leave automation, endpoints and permissions unchanged.
55. Use bundled assets, responsive controls and both color schemes throughout, including dialogs. Verify with offline fixtures at desktop, 390 and 360 pixels. No deployment.
