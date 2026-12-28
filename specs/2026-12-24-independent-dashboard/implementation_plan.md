# Implementation plan

1. Criteria 1–2. Keep the worker routes compatible. Reuse the page renderer and response policy in a stateless Bun service. Only fetch GET /dashboard/data from a fixed backend with the existing session cookie. Keep API and action traffic off the UI.
2. Criteria 2–3. Build a minimal UI image. Route only the page and its assets via a separate Dokploy Compose project. Keep the worker application as the catch-all. Extend the existing container checks and attested release without adding automatic deployment.
3. Criterion 4. Test authentication and failure handling, then replace the UI with an active worker and an isolated provider fixture. Check the next state, identity and session. Exercise Docker and document the manual cutover and reversal.
4. Criterion 5. Install a reviewed standalone user timer alongside the PC CI tools. Classify the full first-parent diff from a bare repository and check for pending mixed changes, the merged PR, push jobs, UI checksum artifact and provenance. Recheck develop before mutation.
5. Criterion 6. Journal one attempt per SHA. Pin the existing raw Compose and change only the UI digest. Correlate deployment history, Docker identity and public responses. Exercise success, failure, interruption and rollback with fixtures, run a read-only release audit and repeat the offline batch smoke test.
6. Criterion 7. Wait for active push checks, then stage the attested UI via the existing SSH target. Validate the local image label and recheck the current release before selection. Exercise denial, revision mismatch and a newer merge during download.
7. Criterion 8. Select the last first-parent change to UI inputs and compare those paths with the current tip. Bind CI, provenance and the image to the UI merge, and freshness checks to the develop tip. Test unrelated, mixed and repeated changes.

8. Resolve personal account, origin and aliases in the worker. Pass only public owner and repository slugs to the UI. Configure the PC independently, validate ownership locally and keep release-specific evidence pinned.

For criterion 10, build bundles in `src/ui/frame.ts`, select UI query URLs or worker paths in the renderer, and exercise nonce enforcement, asset rotation, independent routing and private snapshot continuity.
