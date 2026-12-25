- [x] Verify the Bookmark Save PR workflow and both billing paths.
- [x] Verify enrollment, dispatch, current check requirements and rejection cases.
- [x] Document the dispatcher installation and prepare the rollout checks.
- [x] Verify conditional build tool installation for Go, Rust and Make on minimal runners.
- [x] Verify same-head recovery and preservation of repair holds.
- [x] Verify the managed PC confirmation and fresh CI after base changes.
- [x] Check slow runner pickup, stale acknowledgements, queue order and dispatch expiry.
- [x] Verify stale PR recovery with fresh approval and a pinned, non-forced branch update.
- [x] Cover unsaved refusals on repaired heads, mismatched PRs and bases, and jobs with executed steps.
- [x] Reproduce the missing workflow with and without an unstarted job. Test the update, exclusions and duplicate protection. Verify locally and document deployment status.
- [x] Verify failed-task recovery, mandatory PC confirmation, no repeated requests and completed-task admission.

Local verification on 2026-12-25 against develop at 527a45b passed the frozen install, Biome checks, typecheck, 1,023 Bun tests and 55 PC dispatcher tests. The worker change requires a separate manual rollout. The live Bookmark Save branch refresh was an operator action.
