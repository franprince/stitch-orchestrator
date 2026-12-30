- [x] 1. Add and test native workflow enrollment.
- [x] 2. Verify grouped dispatch and queue boundaries after enrollment.
- [x] 3. Exercise mandatory checks, diagnosis and rollout gates.
- [x] Verify registry, source selection and post-merge billing eligibility.
- [x] Test runner selection, stale evidence and one-time reporting.
- [x] Install on the PC and verify Bookmark Save and deployment continuity.

Local gates passed on Bun 1.4.5 with 966 Bun tests and 34 PC tests. Live verification used Bookmark Save #98. GitHub refused the hosted job before startup, the PC ran the frontend and backend checks on the merge, and the service linked the successful run to the original commit after restart. The application deployment stayed unchanged.

- [x] Check migration rollback, version stamping, indexed PC pickup, ordering and overlap across repositories and sibling PRs.

- [x] Add optional continuous temperature supervision and document installation.
- [x] Check sensor failures, thresholds, sustained recovery and process group isolation.
- [x] Run repository gates including the Linux pause and resume test.

Local verification passed with 1,221 Bun tests and 66 PC tests. The live rollout uses the merged files between jobs on the PC.

- [x] Size each guest and test capacity boundaries and thermal recovery.
- [x] Verify service installation and preserve the local authentication guard.

The service was installed between jobs. Live job assignment and automatic integration are checked separately in the rollout report.

- [x] Exercise throttling, hard stops, admission and recovery with scripted readings and a real process group.

Local verification passed with 1,332 Bun tests, 85 PC CI tests, Biome and TypeScript. Production recovery is verified separately against GitHub and the running service.

- [x] Exercise pause timing, timeout annotations, authorization and one-shot retry.
- [x] Verify both PC routes, confirmation, expiry and second failure handling.
- [x] Run repository gates and report live rollout separately.

Thermal retry verification passed with 1,335 Bun tests, 93 PC tests, Biome and
TypeScript. A read-only replay of the recorded stops and Actions annotations for
Bookmark Save #167 matched the five-second timeout. The closed PR was not retried.

## Per-job timings

- [x] Verify journal correlation, failure paths and operator report.

Verified 103 dispatcher tests, 1,382 Bun tests, typecheck and Biome. Replayed Bookmark Save run 52559663770 with the existing VM start log and Actions timestamps. The project check ran for 422 seconds, including approximately 140 throttled and 2 paused.

- [x] Check private dashboard logs and local refresh.

Verified 1,383 Bun tests, 104 dispatcher tests, Biome and typecheck. Local timer and live Actions steps verified. Hosted worker and UI deployment and SSH delivery remain pending.

- [x] Test that dispatcher resume and guest admission use distinct cooldowns. Verify admission after recovery and fail closed on gaps or heat.

- [x] Reproduce a failed assertion during a thermal pause and verify automatic group recovery, stale decisions, incomplete evidence and the one permitted retry.
- [x] Verify dispatcher tests, worker tests, typecheck and formatting before rollout.

Local verification passed with 1,473 Bun tests, 109 dispatcher tests, Biome and typecheck. Covered a direct group and a second project using billing fallback. Live rollout and the next naturally occurring failure are separate checks.

## CI runtime follow-up

- [x] Run strict Biome, typecheck and both test suites. All 1,494 Bun and 110 Python tests passed. Check that a failing parallel command returns a nonzero status.
- [x] Include FFmpeg in the disposable image and check both media binaries at smoke time. Parse the cloud config and syntax-check both Bash scripts.

## Rollout

- [ ] At the next image refresh, build a separate base and record the image identifier and successful smoke checks for `ffmpeg` and `ffprobe` before switching the runner. Keep the per-job fallback on the existing base until then.
