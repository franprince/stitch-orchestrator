# Implementation plan

1. Pin a role to each SQLite database and restrict the service bootstrap, verified imports and catalog. Reuse existing PR decisions, reviewer and CI gates.
2. Extend the installed Python release verifier for worker artifacts. Use a separate systemd timer and the existing Dokploy client with an explicit target, reviewed code and a local attempt journal.
3. Store a single candidate per project worker in SQLite. Use a container-local control socket for staging, a synchronous idle reservation and recovery. Check active turns, background tasks, PC reservations, batches, CI and releases. Gate new work while draining and hold execution across the restart until verification.
4. Include the worker state in the authenticated dashboard snapshot and ETag. Bind operator decisions to the displayed revision. Document defaults, activation, rollback and the two independent services.
5. Fix the review findings. Record a deployment or rollback only after its last read, and fall forward from cancelled push checks. Let the PC read each worker queue independently. Keep PC reviews for busy projects and nightly queueing during a drain. Move the stored drain deadline to bound closed admissions, so the service and PC claims read the same state. Load the release history when a reserved replacement is released.
6. Keep existing PC batches in the active turn and rollout snapshot during drains. Persist delayed nightly admission, share planner evidence and rollout timing, and parse socket commands by operation.
7. Reuse verified first-parent history, filter packaged inputs, validate all push results and prefetch before staging. Separate queue reads from routing. Reconcile the current replica and distinguish failed health from unavailable evidence.
8. Update dashboard help and recovery instructions for backup, split mode, build selection and abort. Test isolation, coalescing, admission, controller interruption, deployment and rollback with local fixtures. Run the repository CI checks and inspect the resulting diff. Verify the rollout separately after approval.
9. Apply the SQLite reservation to managed PC queries and transactions, recheck batch and dependency admission, and rotate split CI pickup after progress. Reproduce late offers and a drain that begins during planning.
10. Use the lock time and the project schedule to queue a missed nightly in the same transaction that releases the worker. Test restart, duplicate acknowledgements and disabled schedules.
11. Verify the image on every refresh, validate the replica and token after selection and persist the verified rollback before unlocking. Simulate cache eviction, replica replacement and interrupted acknowledgements. Update operator guidance and run CI parity checks.
12. Integrate the consolidated queue read from #228. Apply the reservation in both snapshot and managed modes and verify independent fallback and routing for split workers.
13. Exercise Loop submission, delayed Codex replies and worker reservations with SQLite and a missing catalog. Share dependency activity rules.
14. Exercise worker and UI timers together with persisted attempts, simulated remote probes and a manual image replacement. Reconcile stale SQLite state.
15. Test cancellation evidence and reruns during download, verify setup and recovery docs, run both suites and smoke tests, and review the published PR.
