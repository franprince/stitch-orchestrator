# Implementation plan

1. Pin a role to each SQLite database and restrict the service bootstrap, verified imports and catalog. Reuse existing PR decisions, reviewer and CI gates.
2. Extend the installed Python release verifier for worker artifacts. Use a separate systemd timer and the existing Dokploy client with an explicit target, reviewed code and a local attempt journal.
3. Store a single candidate per project worker in SQLite. Use a container-local control socket for staging, a synchronous idle reservation and recovery. Check active turns, background tasks, PC reservations, batches, CI and releases. Gate new work while draining and hold execution across the restart until verification.
4. Include the worker state in the authenticated dashboard snapshot and ETag. Bind operator decisions to the displayed revision. Document defaults, activation, rollback and the two independent services.
5. Fix the review findings. Record a deployment or rollback only after its last read, and fall forward from cancelled push checks. Let the PC read each worker queue independently. Keep PC reviews for busy projects and nightly queueing during a drain. Move the stored drain deadline to bound closed admissions, so the service and PC claims read the same state. Load the release history when a reserved replacement is released.
6. Test isolation, coalescing, admission, controller interruption, deployment and rollback with local fixtures. Run the repository CI checks and inspect the resulting diff. Verify the rollout separately after approval.
