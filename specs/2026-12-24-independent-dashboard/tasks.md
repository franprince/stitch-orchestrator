# Independent dashboard tasks

- [x] 1. Extract shared response policy and serve the dashboard independently with tests.
- [x] 2. Prepare an isolated UI image, Dokploy routing and separate image publication.
- [x] 3. Verify continuity across UI replacement after steps 1–2. Document deployment, fallback, checks and remaining live verification.

## Verification

- Built both Docker images with Bun 1.4.5. The offline container test observed merging, closing while the UI was absent, closing after replacement and done. Verified one worker start, one reservation and one close.
- Validated Compose and exercised its HTTPS rule with an isolated Traefik 3.6 file provider. Verified dashboard, asset and API responses, login redirect, rejection of an invalid callback and invalid CSRF, logout and session expiry.
- Passed the frozen install, Biome, type checking, 955 Bun tests and 24 PC CI tests. Live GHCR publication, network and DNS checks and Dokploy activation remain manual after merge.
