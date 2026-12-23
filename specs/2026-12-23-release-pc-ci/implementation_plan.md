# Execution plan

1. Update Asaichi checks.yml and the workflow tests for the four jobs. Validate the develop PR locally and in GitHub before merging. Use the existing exact-commit bootstrap if hosted billing blocks the change.
2. Extend Stitch release verification, the read-only PC queue and the host dispatcher. Verify source evidence, trust the workflow on pinned develop, deduplicate attempts and reject mismatched results. Cover public repos, forks, stale commits, pauses, restarts and genuine failures.
3. Ship the reviewed dispatcher and Stitch worker after their checks. Use a refresh-only request for #353 and compare the resulting run, jobs and unchanged main to the recorded candidate.
