# AGENTS.md

Instructions for agents and contributors working in `franprince/stitch-orchestrator`.

## Repository overview

- Runtime: Bun `1.4.5` (`Dockerfile` pins `oven/bun:1.4.5` by SHA-256 digest).
- Entrypoint: `src/service.ts serve` on port `3180`, SQLite database stored at `${DATA_DIR}/queue.sqlite` (default `/var/lib/stitch` in Docker).
- Packaging: `.dockerignore` uses a deny-all `*` rule with an explicit allowlist. Keep `.env`, local SQLite files, and `src/*.test.ts` excluded, and verify that any new runtime assets (templates, CSS, JS, images, fonts) are allowlisted and exercised by the container smoke check.
- CI/CD: `.github/workflows/container-release.yml` runs `verify` (unit tests + container build + secret-free runtime smoke check) on pull requests and pushes to `develop`, and `publish` (GHCR push + SLSA build provenance attestation + checksum artifact) only on pushes to `develop`.

## Local verification

### 1. Unit tests

```sh
bun install --frozen-lockfile
bun --no-env-file test
```

### 2. Local container build and smoke check

Build the production image locally and verify it boots cleanly with a temporary `DATA_DIR` and **no production secrets** (`GITHUB_TOKEN`, `STITCH_ACCESS_TOKEN`, OAuth credentials must not be passed):

```sh
docker build -t stitch-orchestrator:smoke .

SMOKE_DATA_DIR="$(mktemp -d)"
chmod 0777 "$SMOKE_DATA_DIR"
docker run -d --name stitch-orchestrator-smoke \
  -p 127.0.0.1:3180:3180 \
  -v "$SMOKE_DATA_DIR:/tmp/stitch-smoke" \
  -e DATA_DIR=/tmp/stitch-smoke \
  stitch-orchestrator:smoke

# Confirm paused startup without missing-file errors (src/release-template.md, src/ui/*)
docker logs stitch-orchestrator-smoke

# /health must return HTTP 503 with {"healthy":false,"updated":null} while paused
curl -i http://127.0.0.1:3180/health

# Public status page and UI assets must return HTTP 200
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/assets/observatory.png
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3180/assets/inter.woff2

# Clean up
docker rm -f stitch-orchestrator-smoke
rm -rf "$SMOKE_DATA_DIR"
```

## Dokploy GHCR deployment procedure (proposed manual workflow)

Production deployments remain **manual** in Dokploy (`auto deploy` disabled). Do not automate production deploys or modify live infrastructure from CI.

1. After a commit is merged to `develop`, wait for the `Container release` workflow (`verify` and `publish`) to succeed and copy the published `ghcr.io/franprince/stitch-orchestrator@sha256:...` digest (or commit SHA tag) from the workflow summary or checksum artifact.
2. Verify the image's SLSA build provenance locally before deploying:
   ```sh
   gh attestation verify "oci://ghcr.io/franprince/stitch-orchestrator@sha256:<DIGEST>" --owner franprince
   ```
3. *(One-time administrative setup in Dokploy, if not already configured)*: Configure Dokploy's `stitch-worker` service to pull from the Docker registry `ghcr.io/franprince/stitch-orchestrator` (using a read-only `read:packages` token if the GHCR package is private).
4. Update the `stitch-worker` image reference in Dokploy to the verified commit SHA tag or immutable `@sha256:<DIGEST>` reference and trigger a manual deploy with `auto deploy` kept **off**.
5. Preserve all existing Dokploy settings during every update:
   - Existing environment variables (never copy secrets into git, Docker images, or logs).
   - Single replica (`replicas: 1`).
   - Internal port `3180` and persistent `/var/lib/stitch` SQLite volume.
6. After deploy, confirm single-replica status, passing Docker/Dokploy `HEALTHCHECK` (`GET /health` returns HTTP `200` after the first completed tick), `Worker tick complete` logs, and HTTPS availability on `https://stitch.franprince.dev`.
