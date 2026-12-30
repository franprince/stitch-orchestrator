# Implementation plan

1. Pin both Dokploy production applications in a host timer. Use a read-only query for the repository, branch, mode and latest deployment status and timestamp. Atomically replace a small JSON file on the existing state volume. No control-plane access from the container.
2. Validate freshness and project scope in the worker. Include the display data in private snapshots and their cache validators. Render read-only cards in the shared release view and add preview fixtures.
3. Exercise absent, stale, invalid and changing snapshots, permission boundaries and UI rendering. Run the repository gates and both CI workflows, then manually roll out Stitch. Compare production cards to independent Dokploy history.

## Configured targets

Install the target map on the host before upgrading the [collector](../../tools/deployments/collect.sh). Query deployment metadata read-only and replace the limited snapshot atomically. Keep application IDs and host credentials out of the dashboard. Compare observed repositories with the installation profile and retain the existing manual and automatic policies.
