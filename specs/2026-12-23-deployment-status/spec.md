# Deployment status in Releases

Status — Done

The release panel labels two projects as disabled even though Dokploy deploys both from develop. Fran approved showing their real deployment modes and latest results, merging and rolling out the dashboard change. This extends the release work with read-only visibility. No changes to release permissions, triggers or deployment targets.

## Acceptance

1. In Overview and Releases, show the actual production mode, branch, latest outcome and deployment time for stitch-orchestrator and bookmark-save. Keep filters, project visibility and the existing scheduled releases intact.
2. Use the latest Dokploy attempt, including failures and in-progress attempts. Handle missing, ambiguous and stale data explicitly. Never report an earlier success as the current state.
3. Keep credentials and deployment access out of the dashboard. Only expose the fields required for these two projects in authenticated responses. Changes should show up on refresh even when no PR or release changes.
4. Compare both cards with production after deployment. Keep Stitch manual and Bookmark Save automatic. Do not trigger a Bookmark Save deployment.

## Spec refinement

declined

## Configured targets

Read the host's `DEPLOYMENT_TARGETS` map of full GitHub names to application IDs. Verify both identity fields and the source before including an observation. Accept the manually pinned worker only for the designated application on `develop` with automatic deployment off and an immutable image from its repository. A new project selection never expands the observation list or grants deployment access.
