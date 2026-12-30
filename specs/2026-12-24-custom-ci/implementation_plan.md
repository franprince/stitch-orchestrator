1. Extend the host dispatcher with deterministic YAML edits and enrollment receipts. Verify the generated diff and fresh jobs before merging. Exercise real workflow snapshots and malformed inputs.
2. Carry multiple workflow attempts through the worker queue. Recheck membership, billing annotations and job contracts before assigning each disposable runner. Test pauses, retries and stale jobs.
3. Integrate the gate into dependency and approved Stitch PR processing. Run all project gates, inspect the PR, verify the published image, deploy the worker manually and update the idle PC service. Check the live registry, source hashes, health and queue.
4. Reuse the active fallback registry and owner PC session. Identify merged tips and eligible workflow files, binding any generated verification ref to the repository, branch, parent commit and attempt. Preserve each original checkout target by pinning it to the merge.
5. Verify every job and revalidate the target before publishing a distinct commit status. Test refusal, interruption, changed inputs and pauses. Install the dispatcher between jobs, verify a real merge and confirm that production did not move.

Centralize core DDL and state predicates. Stamp the version inside the worker transaction. Bound overlap detection by the earliest candidate per repository and check the production query plan on Bun SQLite.

Run a small supervisor in stitch-ci.service on opted-in PCs. Keep the agent and its
children in a separate process group. Stop or continue that group while systemd
retains service cleanup. Exercise a real sleeping process tree with scripted readings,
check missing sensors and cooldown resets, then verify the live unit and sensor.

Read Linux affinity, cgroup v2 quota and memory limits in the optional supervisor.
Separate recovery from new VM admission. Recheck at dispatch and before starting
QEMU. Test constrained, insufficient and ample capacity, sensor loss, timing and
the launch arguments. Update the installed service only between jobs and follow
the existing combined PR through the worker and GitHub without editing its queue.

Add a throttled phase to the supervisor and share its admission state with the agent. Verify cooldown, host safety boundaries, process isolation and service continuity.

Record completed hot intervals via the private supervisor descriptor, persist only
the relevant guest's evidence and use the worker's expiring Loop queue for a
bounded inspection window. Validate the exact run, attempt and job in the agent.
Reserve once before POST, survive ambiguous replies, and verify the second attempt
and the first attempt's evidence before acknowledging a successful replacement.

## Per-job timings

Emit monotonic phase markers in the service journal. Join supervisor transitions by service invocation offline. Fetch step timestamps only from the operator CLI. Test incomplete records, duplicate transitions, runner identity and failure paths.

Render one report locally and behind the dashboard session. A separate user timer reads the journal and caches Actions metadata. Transfer bounded JSON over existing SSH only after worker rollout. Verify escaping, idle and stale states, and live capture.

Use the supervisor's existing continuous temperature flag for every new guest. Retain the faster resume path for an existing one-core guest. Exercise initial admission, recovery, short bursts, sample gaps and unavailable sensors without touching real hardware limits.

## Early end to a thermal inspection

Identify the pending inspection by the project, PR, branch, both commits, original assignment and failed run, job and deadline. The dispatcher rechecks eligibility and sends a negative decision over its existing SSH channel. Store it apart from successful check receipts and expire it with that inspection. Preserve the existing retry proof and fall back to the original deadline with older agents or uncertain evidence.

## CI runtime follow-up

Install FFmpeg at image creation and check both binaries at smoke time. Overlap independent checks in Verify, retain the separate push publication gate and verify the runner contract and all suites.
