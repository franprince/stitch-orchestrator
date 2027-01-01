# Implementation plan

Fran approved the revised [spec](spec.md) and implementation after the Chōwa refinement.

| Acceptance | Work                                                                                                                                                                                                                                                                   | Verification                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1–3        | Use the live Loop registry in the service. Remove the secondary mode switch. Persist a shared model request ledger and rolling limit. Preflight task selection and rotate projects.                                                                                    | Import, restart, settings, stale alternatives, quota, rate limit and pause tests                             |
| 3, 5–6     | Extend the Google client with health, generation, assessment, messaging, resolution and archival. Reconcile durable operation receipts against fresh remote reads. Evaluate drain per goal.                                                                            | Offline v2alpha contract, ambiguous delivery, Great, regression, independent goals and synchronization tests |
| 4–5        | Review submitted Loop artifacts. Use a scoped PR client. Enforce the integration gate for worker candidates. Restrict proof of absent CI to eligible direct Loop merges under criterion 15. Check required jobs. Request targeted repairs and re-review new revisions. | Fixture PR lifecycle, altered head, obsolete work, conflicting reviews, missing and skipped CI tests         |
| 1–8        | Show progress, waits, provider quotas and usage in the private dashboard and document billing and rollout.                                                                                                                                                             | Dashboard tests, frozen install, strict Biome, TypeScript, Bun and Python CI tests                           |

Run all lifecycle simulations with isolated SQLite databases and stubbed transports. Never send a test to a live model, modify a production workspace or publish a deployment during verification.

## PR review follow-up

Fran approved this extension of the existing plan on 2026-12-23.

| Acceptance | Components and order                                                                                                                                                                               | Evidence                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 9–10       | Extend LoopReview and LoopCycle with durable, repository-specific routine dispatch and poll the existing empty-commit protocol. Bind admission and the orchestrator opinion to immutable evidence. | Offline restart, wrong session and base, pending work, changed evidence, missing CI and duplicate delivery tests |
| 11         | Enforce LoopBudget on inference, remove the selection override, support an unbounded daily batch setting and show the admission reason in Processing.                                              | Reproduce the 28 PR queue, test zero credit, mixed providers, unlimited sessions and pause precedence            |
| 12         | Update routine instructions, verify the deployment source, preserve existing configuration and follow the manual rollout.                                                                          | Local gates, GitHub checks, production health, tick and dispatch receipts                                        |

For acceptance 13 use the existing immutable GitHub compare read to verify ancestry in LoopReview. Exercise stale snapshots, concurrent edits, divergent history and movement during verification. Keep the orchestrator's own branch refresh and CI checks unchanged. Deliver the correction through the same reviewed deployment process.

For acceptance 14, keep a separate fingerprint of the inputs to a hold, excluding only the target SHA. A verified wait can persist when that SHA changes without any relevant change. Test a restart and an unrelated merge followed by changed evidence. All positive decisions still use the exact revision.

For acceptance 15 reproduce the two denied reads with a private import. Provide a fixed, read-only GitHub GraphQL query scoped to the selected PR in github.ts. Restrict its use in loop-ci.ts to explicit check permission failures with otherwise complete negative evidence. Test missing data, stale references, existing checks and workflow gates. Compare to the live PR summary before the checked rollout.

For 16 update the Claude contract, restrict obsolete to full review and use the existing write-ahead PR close and Stitch reconciliation path after current evidence checks. For 17 distinguish old waits from actionable receipts, classify idle machine holds separately from operator observations and use the ordinary worker handoff after approval. Verify new heads, changed bases, pauses, invalid roles, closed PRs, active batches and restarts. For 18 compare live instructions and worker receipts before and after the manual rollout.

For 19 split the dashboard view of unfinished routine tasks from admission. Exercise active, failed and ambiguous task links and confirm the worker still waits for fresh approval.

For 20–22 use the existing SQLite claims to admit full reviews under shared capacity. Walk multiple independent tasks per project while preserving the single writer and rotating project order. Check for outstanding review branches before expensive diff preparation. Restore pending statuses independently and isolate empty replies. Keep the previous selection budget for direct calls. Verify with simulated out-of-order sessions, live queue counts and the standard release gates.

## Subscription task selection

- 23. Route LoopDecisions through the existing repository binding. Let LoopCycle continue native work when that binding is usable. Preserve the metered direct path. Verify zero credit, positive credit, missing credentials, limits and pauses.
- 24. Share LoopEffects admission and empty-commit verification with PR review. Key selection by exact Stitch evidence. Poll asynchronously, validate the response and recheck before using the existing order and dismissal transactions. Test restart, stale inputs, wrong replies and refusal.
- 25. Update dashboard copy, README and prompt generator. Validate all six scheduled tasks, run repository gates, check the PR and release, then verify the deployed worker, selection receipts and direct call counts. A rollback to the previous worker leaves the optional prompt mode unused.

## Codex subscription fallback

- 26. Retain 429 as a distinct cause in the routine client. In LoopEffects offer a review for pickup under the existing claim lock. Test rate limits, ordinary saturation, refused and ambiguous sends.
- 27. Verify current evidence, pauses and exclusive ownership before local dispatch. Bind the response to an unpredictable claim and the existing receipt. Reuse the normal decision parser, proof, revalidation and CI paths. Exercise restarts, changes, races and invalid answers offline.
- 28. Reuse the subscription CLI with an isolated environment and a dedicated user service. Test the real CLI on synthetic input, run project gates, publish through the checked PR, verify provenance, deploy manually and check live receipts and the API meter.

## Repeat reviews and timeouts

- 29. Use the persisted review evidence and pending routine reservations in LoopCycle to stagger base-only refreshes. Test restarts, concurrent changes and active batches.
- 30. Keep timeout handling separate from confirmed findings in LoopReview. Exercise the worker's transaction rollback if it cannot persist a replacement for a failed CI batch.

31. Separate assessment selection from the task status in LoopCycle. Reuse the existing workspace, goal, insight and receipt checks. Exercise blocked PRs, reserved suggestions, restarts and Great in the offline cycle fixture. After release, verify assessment receipts separately from starts and score changes.

For the manual switch to the attested worker image, retain deployment reporting by accepting its pinned GHCR digest in the host collector. Keep the existing identity checks and the GitHub requirement for Bookmark Save.

## Batch progress

- 32. After confirming the direct CI failure in Worker.step, signal an unavailable Loop review to dispatch. Apply [planner criterion 36](../2026-12-25-batch-planner/spec.md#one-pr-or-batch-at-a-time) to distinguish running CI from a passive wait. Exclude the reserved PR during planning and keep all quota, CI and final admission checks. Exercise the retry across restarts and allow one base refresh when the original retry lacks approval.
- 33. Let LoopCycle verify a queued recovery with matching task, PR, head and current reservation. Apply the same restrictions as for CI retries in LoopReview, but check the current develop tip for recovery. Verify approvals, rejected decisions and changed heads offline.
- 34. Pass the queued PR number through LoopCycle to the worker for reservation checks before review and handoff. Keep whole-batch checks for idle holds and all writes.

35. Extend Python hunk inspection in loop-regression.ts. Keep original assertion fingerprints stable, record the added evidence on new defects and reconstruct missing evidence from the pinned rejection for older records. Verify the routine context, the Bookmark Save #105 comparison and negative cases without executing PR code.

## Stalled PRs

- 36. Recognize only idle review timeouts before publication. Check the exact parent and latest source attempt, release the verified job atomically and preserve every sibling and the per-head retry marker across restarts.
- 37. Check the original source separately from develop. Use a generic narrowing message and the existing per-head delivery receipt after validating fresh task, workspace, PR, head and base. Preserve the patch validator intact.
- 38. Reuse integration ownership and conversation checks. Recheck the current task, superseded record, live conflict and source reservation before returning the exact job to ordinary planning.
- 39. Share planner overlap and size checks with LoopCycle. Reserve direct review capacity while selecting compatible members. Follow [planner criterion 36](../2026-12-25-batch-planner/spec.md#one-pr-or-batch-at-a-time) for release on correction and the two 15-minute exceptions. Keep sequential and isolated recovery paths at one refresh and wait for pending work from earlier polls.
- 40. Recheck the original task, goals, etags and workspace. Use a durable one-time request for a status update in the same task. Keep explicit or uncertain decisions, stops and archived work protected.

## Agent decisions for pending suggestions

- 41. Use the classified GitHub rows in Loops to prepare selection context. Prioritize the cited PR and active work within the ten-item bound in LoopDecisions. Test a long history and dashboard labels.
- 42. Use existing routine receipts to order pending consultations within each project. Separate subscription admission from Stitch task capacity in automate. Exercise saturated slots, restart, changed evidence, fairness and direct API limits.

- 43. Require a verified current task, live unique suggestion owner, branch, PR and SHA. Use a separate durable clarification receipt after the publication window. Preserve all regression and CI requirements when a new revision arrives.

- 44. Resolve both immutable commit trees. Restrict recovery to unchanged regular paths or one omitted concurrent modification. Check blob identity, size and encoding, isolate Git from repository config and reject mismatched hunks. Exercise both production shapes with read-only comparisons.

## Worker stability

- 45. Use the dependency review project set before inspection and inside the immediate Codex claim transaction. Test removal during the final GitHub read and pickup after reauthorization.
- 46. Share connection setup in queue.ts. Track periodic tasks and detached work in ServiceLifecycle, stop the HTTP server and pollers, then drain through the last pending job. Test busy timeouts, signals, late work, cancellation and the deadline. Verify the attested worker separately after merge.

47. Pass live membership and linked PR callbacks to the target selector. Bind the worker once on service startup and keep default dashboard construction compatible.

48. Parse Claude's refusal at the trigger boundary and store the latest deadline in the existing SQLite provider cooldown table. Check admission before reserving Loop and batch work. Preserve review time while waiting on a refusal. Show subscription waits in Loops and test reset parsing, restarts, independent work, PC claims and revalidation.

## Stitch integration hardening

49. Use shared `loop_backoff` helpers in `src/stitch.ts` with response-time `Retry-After` parsing (`clock()` after `await request(...)`), `fields` projection, truncation safety, and `repoAliases`. Gate imported workspace policy writes in `src/policy.ts` (`syncPolicies`) and feedback sweeps in `src/stitch.ts` (`sweepFeedback`) / `src/service.ts` on verified `develop` writability after checking already-sent policy rows, rechecking cooldown, pause, and active workspace membership immediately before sending. Propagate HTTP 429 from `missingTitleIds` lookups to halt the batch and record `loop_backoff`, classify all permanent 4xx writes (except 408 and 429) as `Refused`, and validate JSON/collection envelopes with `StitchContractError`. Persist `retry_at` in `loop_effect_retries` (keeping `loop_effects` at 8 columns for compatibility) and `loop_dismissals`, halt `Loops.run()`/`Loops.sync()` while `loop_backoff` is active, and display terminal `refused` receipts consistently in `LoopCycle` and `LoopReview`. Persist Loop approvals in `loop_approvals` via `LoopCycle.advance()` and cover the real handoff path, read-only policy guards, polling halt, `Retry-After`, persistent dismissals, response-time anchoring, and dashboard help.

For the review follow-up, enforce shared cooldowns at the Stitch transport boundary and before claiming work. Preserve per-suggestion dismissal waits. Revalidate feedback after scanning tasks, validate nested responses, and cover races with controlled transports and SQLite.

## Project review preferences

Use the project controls from the dashboard follow-up inside the existing LoopEffects immediate transaction. Reuse the PC lease and receipt, check the rolling budget before new Claude claims, and keep polling existing sessions. Exercise both providers, concurrency, expiry and restart behavior.

## Loop providers by role

Use the existing LoopEffects transaction and Codex queue. Validate proposals before pickup, strip selection/task text on claim, validate the first answer, then recheck live inputs before acting. Test paused projects, bad answers, both directions of provider changes and quota isolation.

## Recovery from stalled reviews

Pin the handoff to the current revision using a separate durable PC receipt. Handle late replies before transferring. Prioritize CI completion and manual refreshes through the normal Loop scheduler without erasing earlier requests.

## Interactive preemption of background Loops inference

Scope an automation-phase `AbortController` around `LoopCycle.advance()` and `Loops.automate()` inside `Loops.run()`, and track active Stitch inventory syncs (`syncing`) separately from `running` so `syncProjects()` wakes the next tick during automation or manual dispatch while preserving in-flight Stitch sync coalescing. Abort `automationAbort` on `requestSync()` and accepted manual mutations (`queued`, `saved`, `retried`, `cancelled`). Thread optional `AbortSignal` through `LoopCycle`, `LoopReview`, `LoopDecisions`, `LoopSelection`, `LoopRoutine`, `triggerRoutine()`, `loopOpinion()`, `createOpenAIResponse()`, `createAnthropicMessage()`, `LoopEffects.once()`, and `fireRoutine()`. Roll back uncommitted `loop_effects` (`unknown`) and `loop_decisions` (`result IS NULL`) claims only when `isAbortError(error, signal)` confirms `signal?.aborted`, leaving real 180s/30s timeouts unconfirmed and keeping `loop_model_calls` metering intact. In `fireRoutine()`, check `signal?.throwIfAborted()` only before sending `POST` so an already-sent routine trigger completes within its 30-second timeout. Verify with offline unit and integration tests covering stalled direct API calls, pre-aborted and in-flight routine triggers, manual start preemption, clean retry recovery, and full local CI gates.

## Automatic progress across projects

Use the worker parallelism setting for independent Loop verification. Keep review budgets, freshness and ownership checks. Use local project claims for task selection and submission, and reserve global turns for PR work. Signal a new batch handoff only after the Loop turn ends.

Persist the first current project before concurrent Loop visits. In LoopCycle use the existing per-source recovery guard to separate historical verdicts from live findings. Exercise both review providers, mixed budgets, missing approvals, siblings, pauses and restart. Check processing summaries against the individual PR reasons and run repository gates.

Revisit item 33. Separate queued recovery from CI retry, reuse the existing fix receipt and regression checks, and reserve capacity before sending. Apply remaining batch space only to legacy writers without the shared planner. For shared planning, check [automatic task starts](../2026-12-25-batch-planner/spec.md#automatic-task-starts) against project backlog and available Loop slots independently of group size.

## Shared repository turn

Share repository claims across service timers and dashboard actions. Consult persisted sessions and PC checks before admission. Keep compatible PR grouping in the batch planner. Verify concurrent claims, restart, recovery and cross-project progress.

Compare the test paths of a pinned rejected change and the reviewed proposal. Include only verified, withdrawn modifications in the review evidence, separate from new assertions. Keep the diagnosis and hashes intact. Teach the static reviewers how to evaluate a withdrawn test edit while rejecting weakened controls. Run unit, integration and PC verification, then check production receipts separately.

Use the existing syntax tree to pair literal action arguments with subsequent assertions in the same test. Compare concrete values rather than table order, case labels or the parameter's name. Keep this evidence separate from the assertion-only hashes. Reconstruct historical keys before crediting a new input, then require fresh review and CI.

Persist the detector version with each diagnosis. Exercise the same-head recheck with a sibling test, unrelated files, known inputs and missing acknowledgements.

Version the Python check baseline and rebuild older keys from the screened rejected patch before crediting a message assertion. Preserve the exception and call key even when a message is present. Accept a conservative literal subset of match without executing Python or constructing a regex from the proposal.

## Shared project turns

Pin each verified workspace, including the renamed repository, at migration. Revalidate imports on restart, preserve removals and refuse stale membership during pickup.

## Independent task selection

Reproduce the production case with queued and waiting PR repairs. Keep each PR reservation in place and distinguish it from a live project claim before task selection.

## Pending regression evidence on a completed task

In the grouped integration path, recognize a missing control independently of the wait reason. Revalidate ownership, source and base before using the one-shot repair receipt. Never forward the wait verdict as a diagnosis. Exercise a signed return, unsigned response, ordinary wait, shared task, changed source, pause, time window and restart.

Distinguish verified holds from pending and uncertain responses without returning a reusable verdict. Check the original repair receipt, completed task chronology and fresh comparison before sending the existing first reminder. Exercise a stored wait across restart and unrelated base change, missing and uncertain receipts, and a task that predates delivery.

## Independent PR review and evidence renewal

Use shared claim validity and current task evidence in the review, dashboard and planner. Limit the concurrent path to read-only offers. Preserve all result checks in normal processing. Reconstruct prior test edits even without new checks and carry the original coverage requirement without reissuing a stale diagnosis.

## Consistent project imports

Use the existing registry as the authority for verified membership, integration and runner capabilities. Share workspace verification between migration, refresh and selection. Recheck live CI and project identity at dispatch. Preserve group ownership on refresh and exclude read-only projects from writes. Test offline with SQLite and simulated Stitch and GitHub responses. Exercise the dashboard, worker and PC queue through their public interfaces, then run the repository checks. Deployment stays separate.

## Shared project and review workflow

Resolve review, selection and opinion through the review module. Keep provider credentials, transports and receipts there. Build dashboard options from its public catalog. Verify the binding before each admitted publication.

## Review module boundary

Keep provider identifiers, wire formats, commands and user-facing labels in the review module. Package its dashboard assets separately. Share the operator project catalog with the PC.

## Repository picker

[LoopApps](../../src/loop-apps.ts) owns discovery, validation and publication of the project map. The authenticated GET on `/dashboard/loops/apps` returns candidates and an opaque `version` derived from repository, binding, status and removal time. Planner turns and job progress do not invalidate a draft. The browser keeps a draft independent of its search filter.

POST `action=select` sends the version, opaque `pick` values for additions, `repo` keys for removals and confirmation counts. Validate remotely before taking a SQLite write lock. Recheck authorization and membership inside one immediate transaction. Publish once after commit and clear removed projects from the Loop view. Keep the earlier single-action endpoints for clients opened before the upgrade.

Exercise a mixed edit through the dashboard, expired authorization during validation, stale and duplicate rows, a filtered removal and restart. Use local fixtures for selection tests. Confirm production membership with read-only queries after deployment.

## Read-only inspection and base-branch advice

- 50. Preserve `baseBranch` from `StitchLoops.workspaceBranch()` on `Board` and `Loops.snapshot()`, keep `readOnly: true` whenever `baseBranch !== "develop"` or the project registration denies writes (`access?.writable === false`), match advisor PRs against `project.baseBranch || "develop"` in `src/loop-advisor.ts`, keep API verdicts limited to the pre-existing set (`suggest`, `review`, `reject`, `stale`) by returning `suggest` with the read-only reason for clean read-only alternatives, and derive `Solo lectura` presentation, ordering, search, and filtering in `src/ui/loops.js` from `project.readOnly`.
- 51. Replace disabled row checkboxes and `Iniciar` buttons with `Ver detalle` on read-only pending rows, open the read-only `Detalle de solución` modal in `src/ui/loops.js`, surface `Solo lectura` sidebar badges, multi-project capacity counts and a consolidated read-only alert, and keep `README.md` and `advisorHelp()` aligned with the advisor and panel.
