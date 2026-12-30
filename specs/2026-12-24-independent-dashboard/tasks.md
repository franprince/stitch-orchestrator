# Independent dashboard tasks

- [x] 1. Extract shared response policy and serve the dashboard independently with tests.
- [x] 2. Prepare an isolated UI image, Dokploy routing and separate image publication.
- [x] 3. Verify continuity across UI replacement after steps 1–2. Document deployment, fallback, checks and remaining live verification.

## Verification

- Built both Docker images with Bun 1.4.5. The offline container test observed merging, closing while the UI was absent, closing after replacement and done. Verified one worker start, one reservation and one close.
- Validated Compose and exercised its HTTPS rule with an isolated Traefik 3.6 file provider. Verified dashboard, asset and API responses, login redirect, rejection of an invalid callback and invalid CSRF, logout and session expiry.
- Passed the frozen install, Biome, type checking, 955 Bun tests and 24 PC CI tests. Live GHCR publication, network and DNS checks and Dokploy activation remain manual after merge.

## Automatic UI rollout

- [x] 4. Gate the separate timer on dashboard-only merges and verified releases.
- [x] 5. Verify rollback, worker continuity, installation and production read-only checks.

### Follow-up verification

- Passed the frozen install, Biome checks, typecheck, 976 Bun tests and 49 Python tests. Verified both units with systemd-analyze and ran a temporary installation in read-only mode.
- Classified #210 as UI-only and #214 as mixed. Verified #210's push jobs, checksum and provenance against the live digest. Checked both production services without writes.
- Built both images and injected a failed UI health check in the Docker smoke test. The controller observed 503 twice and then 200 after rollback. The same worker finished the batch with one reservation and one close.
- Production activation is separate after merge. Establish a reviewed baseline, then enable the PC timer. No live failure was injected.

### Registry and concurrent merge follow-up

- [x] 6. Verify the VPS digest pull, reject mismatched labels, and leave Compose unchanged on pending checks or failed pulls.
- [x] 7. Check the latest UI inputs across unrelated merges, block mixed releases and suppress repeat attempts.
- Passed 979 Bun tests, 53 Python tests, Biome and type checking. A production read-only run selected the verified #221 UI digest after #222 changed only non-UI inputs. The live timer must be updated from the reviewed version after merge.

- [x] 8. Check default and custom owner settings, invalid URLs, UI links and PC filtering. Verify both images and the local agent separately after merge.

- [x] Verify immutable assets, private JSON, nonce changes and mismatched UI and worker revisions. The combined tree for #256 and #276 passed 1,123 Bun tests and 56 offline PC CI tests locally. Production rollout remains separate.
