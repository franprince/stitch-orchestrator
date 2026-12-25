# Implementation plan

1. For criteria 1 and 4, add bounded goal and activity counts to the existing Loops capacity read. Keep the full Loop inventory on its own tab. Use the dashboard snapshot's project totals, current turns, release attempts and validated direct deployment records. Preserve access and cache boundaries.
2. For criteria 1–3, organize Resumen in src/page.ts and src/ui/panel.js around a project table with direct links to queues and details. Use the existing processing states, batch stage and release logic. Keep actions on the filtered list. Explain read-only integrations and waits. Reuse the global limits dialog and current map, Loops, PR and release controls.
3. For criteria 3–4, adapt panel.css for a narrow stacked layout, visible text for states, keyboard focus and stale data. Check refreshing and switching projects. Include representative samples in preview.ts.
4. For criteria 1–5, test counts, scoped navigation, failure states and off-page batches in the existing Bun harness. Exercise the fixture in Chromium at desktop and phone widths. Run the repository checks. Update README, in-app help and the Chōwa records.

5. For criteria 6–7, poll branch heads and Actions in the worker. Match verification refs to their source merge, parent and original run attempts. Project only safe job fields, cache results per project, include changes in the private ETag and tolerate older workers.
6. Add a responsive Post-merge column and an accessible job dialog. Exercise real runner shapes, missing data, retries, refresh, keyboard use and narrow layouts. Update preview, operator guidance and tests.
