# Isolate maintenance and defer worker updates

Status — Done

Fran approved the proposed maintainer, project worker, external deployment controller, delayed admission stop, automatic rollback and manual controls. This PR prepares them for a separate operator rollout. A merge alone must never replace a production service.

## Acceptance

1. Keep existing installations unchanged. In split mode the maintainer runs the existing protected orchestrator PR flow. The projects service excludes that repository, even after rediscovery. Each uses a separate volume, credentials and verified registry. Reject conflicting ownership at startup.
2. An explicitly installed PC controller outside CI verifies merged develop history, push jobs, artifact, attestation and image revision. Coalesce changes into one immutable candidate. Leave dashboard-only releases independent and require manual coordination for mixed UI/backend releases. If the push checks of the candidate were cancelled, use the first later merge with completed checks. Those merges leave the backend unchanged.
3. Keep running work intact. After 30 minutes without a quiet interval stop admitting new work, allow existing work to finish and never force a restart. Projects with running work keep their PC reviews. A nightly release that falls due is queued and starts after the update. Preserve the oldest wait and any postponement across newer candidates. Avoid a permanent drain if the PC goes offline before deployment. After 60 minutes of closed admissions without a reservation, admit work again for 30 minutes and then retry.
4. Show pending changes, waiting projects and a comparison link in the private dashboard. Support draining now or postponing for an hour with existing session and CSRF checks. A stale decision cannot affect a newer candidate.
5. Reserve the idle worker before updating Dokploy. Verify the current target, history, image, revision, readiness and single instance. Restore a known healthy digest on confirmed failure. Recover interrupted requests without replaying unconfirmed writes or overwriting manual changes. A failure before a request is sent releases the worker. No credentials in the application, CI or browser for deployment.
6. An outage of one worker does not stop the PC from serving the other. A replacement that starts reserved loads the release history once it is released.

7. A draining worker continues polling previously admitted PC batches, shows them in the dashboard and never plans new batches. A nightly enqueued during that interval keeps its version and gets its full timeout on admission. The PC and worker agree at exactly five minutes without contact.
8. Only changes to packaged backend inputs qualify. Check every required push workflow before treating a cancellation as eligible for a later build. Failures and incomplete evidence take precedence. Verify the downloaded image before refreshing a pending candidate.
9. If a replica changes before dispatch, validate its identity and release the original reservation on the current replica. Lost connectivity keeps recovery pending. Roll back only on a confirmed deployment, health or startup failure.
10. Close managed PC offers and late acknowledgements during a reservation. Recheck admission after planning and before each new dependency PR. Preserve ongoing work. Alternate successful CI pickups between the two workers when both have ready requests.
11. Recover a missed nightly window on release, including after a restart. Keep the existing single active release per repository and coalesce a multi-day outage to the latest scheduled version.
12. Verify the cached image before refreshing a candidate. Recheck the serving replica and reservation immediately before dispatch. Reconcile a lost rollback acknowledgement without deploying again or requiring the released token.
13. Recheck manual and automatic Loop admission after validation. Preserve pending PC work across catalog outages and reject late Codex and expired group writes during a reservation. Use one freshness rule for dependency work.
14. Enforce one container per volume. Validate stored attempts, serialize recovery across timers, and verify the selected target after remote probes before dispatch and recovery acknowledgements. Retire stale candidates after manual updates.
15. Inspect partial job results on cancellation and revalidate every skipped merge before dispatch. Document the correct manual targets and queue modes.
16. Treat a new replica as failed to start only on Docker's own reports. The volume has no container, or the container is still starting, for most of two consecutive verification windows and at the end of each. Then restore the previous digest. Lost SSH, an unexpected container and any other error, including a failed Dokploy read, keep the same deployment pending and restart the count. A stored attempt whose marker is anything but the boolean the controller writes is invalid.
17. A queued release that a drain or reservation keeps from its first GitHub read gets back the time it was held, whatever its kind. A restart preserves the held time. The worker records it even though the drain refuses the turn of a queued release.
18. While the push checks of a newer merge are pending, the controller renews the candidate it already verified. The renewal keeps the revision, the accumulated wait, a postponement and the admission deadline, and still reopens admissions after the 60-minute limit. Failed checks, a failed download, a dry run and a reserved worker renew nothing. An older worker that rejects the command behaves as before.
19. A task that Loop accepted counts as work in flight before its board lists it, so it delays the reservation and keeps its project's PC reviews.
20. A manual release retry and the PC's runner recovery resume past the queue. Refuse both while admissions are closed or the worker is reserved, and leave the release unchanged so it can be retried afterwards.

21. Recheck the release deadline and admission with the current time inside the runner recovery transaction. A manual or scheduled drain during verification leaves the failed release unchanged. A manual retry rejected during a drain tells the operator to retry when the queue reopens.
22. Keep accepted Loop orders for the current workspace through catalog outages. A removed project or a different workspace cannot hold the deployment on an archived acceptance. Keep uncertain sends and the order history for reconciliation. A late acceptance updates the original receipt without writing task counts or occupancy to the replacement workspace.
23. Verify the cached image before a heartbeat, including while a newer build is pending. Validate both journals before any rollout, including abbreviated UI receipts. Manual intervention and return to combined mode require stopping both installed timers and reconciling both journals.
24. Unify degraded rollout alert severity (`reverted` and `offline`) across the dashboard header pill, service modal and `#tareas` view while keeping normal rollout phases (`pending`, `postponed`, `draining`, `deploying`) distinct. Show **Actualización revertida** (pink, `.rollout-pink`) or **Controlador sin respuesta** (orange, `.rollout-orange`) with the active rollout summary in `#worker` and clear both classes when returning to a normal phase; mark the **Estado** tab with `Alerta activa`, accent `.rollout-controls` with matching severity, and prioritize **Estado** ahead of **Pausa** and **Límites** unless another tab is active or explicitly requested; and render **Revertida** (with **Ver estado** and **Ver cambios** when repo and revisions are available) or **Sin respuesta** (with **Ver estado**) banners in `#tareas`.

## Spec refinement

The plan was already approved in the implementation request. Live installation, editing production and merging the PR are outside this change.

Fran requested the review fixes and a rebase of PR #427 onto develop. The protected repository does not combine PRs, so the maintainer continues to exclude group offers. The 60-minute admission limit and 30-minute reopening are defaults for this implementation.

Fran authorized the second review fixes, regression tests and PR update on the same branch.

Fran requested fixes and regression tests for the third review, a PR update and a final review.

Fran verified the fourth review locally and requested fixes with regression tests for the failed start, held releases and the heartbeat. The Codex backoff and the maintainer Loop checks need no change. The orchestrator uses its native workflows and Codex polling already retries after 15 seconds.

Fran sent five findings from a further review. All five were confirmed in the code and fixed with regression tests.

Fran requested the follow-up fixes, regression tests, PR update and final review.

PR #450 unified degraded rollout alert severity across the dashboard surfaces (`#worker`, service modal `Estado` tab and `#tareas`) and updated the operator documentation and specification to match.
