# Execution plan

1. Update Asaichi checks.yml and the workflow tests for the four jobs. Validate the develop PR locally and in GitHub before merging. Use the existing exact-commit bootstrap if hosted billing blocks the change.
2. Extend Stitch release verification, the read-only PC queue and the host dispatcher. Verify source evidence, trust the workflow on pinned develop, deduplicate attempts and reject mismatched results. Cover public repos, forks, stale commits, pauses, restarts and genuine failures.
3. Ship the reviewed dispatcher and Stitch worker after their checks. Use a refresh-only request for #353 and compare the resulting run, jobs and unchanged main to the recorded candidate.

4. Read the latest failed production request over the existing SSH connection. Verify GitHub on the PC, pin both approved workflow sources and create a single-purpose verification ref via the Git data API. Launch disposable JIT runners serially.
5. Verify results independently in the worker against GitHub before completing the same failed request transactionally. Test negative cases and the generated definition, install the agent between jobs and verify #353 and the live store.
6. Check executed required jobs in the matched release PR fallback before waiting for the whole run. Verify that a confirmed failure clears the release hold on develop and that incomplete evidence preserves the normal wait.
7. Pass a distinct failed nightly candidate through the managed PC queue. Validate annotations on the owner PC and recheck the run, jobs, release and controls on the worker before a conditional state change. Bind the rerun and its four jobs to one run ID and attempt. Exercise missing evidence, real failures, races, refresh, replay and success, then verify the deployed automatic path.
8. Check the interrupted job inventory against the runner-loss and named timeout annotations. Preserve the single retry and require fresh job results.
9. Scope scheduling to the production request. Exercise pause, recovery, thermal deferral, competing work and lost completion acknowledgements. Preserve the production receipt, workflow identity checks and normal worker completion transaction.
10. Read an operator permit for one merge and run from the persistent worker volume. Pass it through the existing eligible production request. Require a matching exclusive PC receipt and original failure evidence before dispatching or accepting the rerun. Check the exact attempt again at completion. Test pause, replay, skipped checks, mixed results and invalid permits.
11. Separate scheduling of unfinished parallel store jobs from acceptance of results. Exercise a queued sibling, a concurrent runner, a paused request, unsafe smoke, stale attempts and a terminal failed run.
