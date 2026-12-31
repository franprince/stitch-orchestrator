# Worker tasks

- [x] Discover verified updates in the managed registry.
- [x] Persist subscription reviews and bounded repair attempts.
- [x] Gate merges on fresh checks and extend private dispatch.
- [x] Verify worker and dispatcher behavior.
- [x] Restore unchanged native package constraints on a verified Bun repair and test against the observed lockfile.
- [x] Capture verified failed jobs and minimal evidence.
- [x] Enable one subscription diagnosis per failure and bounded corrective writes.
- [x] Prove rejection, repair, closure and fresh CI behavior including the #425 regression.
- [x] Deduplicate diagnoses and retry transient jobs safely.
- [x] Handle inconclusive Codex results through the repository Claude routine.
- [x] Exercise recovery, rejection, rate limits, lost replies, restarts and fresh CI in isolation.
- [x] Surface **Mantenimiento de Dependabot** in **Estado del servicio** and the **Dependabot activo** indicator in **Mapa de lotes** (three-minute hold expiry), preserve `dependency_prs` history on import removal, and document the workflow.

## Shared project turns

- [x] Use verified imports for discovery and check shared project capacity before executing maintenance or claiming a review.
- [x] Verify that an existing project selection defers both dispatch and PC pickup. Check that pickup resumes after release.
- [x] Verify that resuming Loop collects the pending opinion and defers its application to the next available turn.
