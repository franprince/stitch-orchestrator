# Implementation plan

1. Criteria 1–2. Keep the worker routes compatible. Reuse the page renderer and response policy in a stateless Bun service. Only fetch GET /dashboard/data from a fixed backend with the existing session cookie. Keep API and action traffic off the UI.
2. Criteria 2–3. Build a minimal UI image. Route only the page and its assets via a separate Dokploy Compose project. Keep the worker application as the catch-all. Extend the existing container checks and attested release without adding automatic deployment.
3. Criterion 4. Test authentication and failure handling, then replace the UI with an active worker and an isolated provider fixture. Check the next state, identity and session. Exercise Docker and document the manual cutover and reversal.
