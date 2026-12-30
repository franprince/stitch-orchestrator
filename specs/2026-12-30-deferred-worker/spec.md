# Isolate maintenance and defer worker updates

Status — Done

Fran approved the proposed maintainer, project worker, external deployment controller, delayed admission stop, automatic rollback and manual controls. This PR prepares them for a separate operator rollout. A merge alone must never replace a production service.

## Acceptance

1. Keep existing installations unchanged. In split mode the maintainer runs the existing protected orchestrator PR flow. The projects service excludes that repository, even after rediscovery. Each uses a separate volume, credentials and verified registry. Reject conflicting ownership at startup.
2. An explicitly installed PC controller outside CI verifies merged develop history, push jobs, artifact, attestation and image revision. Coalesce changes into one immutable candidate. Leave dashboard-only releases independent and require manual coordination for mixed UI/backend releases.
3. Keep running work intact. After 30 minutes without a quiet interval stop admitting new work, allow existing work to finish and never force a restart. Preserve the oldest wait and any postponement across newer candidates. Avoid a permanent drain if the PC goes offline before deployment.
4. Show pending changes, waiting projects and a comparison link in the private dashboard. Support draining now or postponing for an hour with existing session and CSRF checks. A stale decision cannot affect a newer candidate.
5. Reserve the idle worker before updating Dokploy. Verify the current target, history, image, revision, readiness and single instance. Restore a known healthy digest on confirmed failure. Recover interrupted requests without replaying unconfirmed writes or overwriting manual changes. No credentials in the application, CI or browser for deployment.

## Spec refinement

The plan was already approved in the implementation request. Live installation, editing production and merging the PR are outside this change.
