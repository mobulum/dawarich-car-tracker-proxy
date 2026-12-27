# AGENTS.md

## Project Overview

`dawarich-car-tracker-proxy` is a lightweight, open-source (MIT) store-and-forward reverse proxy and offline SQLite buffer for self-hosted Dawarich instances that are not always powered on.

- **Runtime:** Node.js 24 (`node:sqlite` `DatabaseSync` in WAL mode — zero native dependencies)
- **Language:** TypeScript (ESM)
- **Tests:** Vitest
- **Repository:** `https://github.com/mobulum/dawarich-car-tracker-proxy` (public)
- **Container Registry:** `ghcr.io/mobulum/dawarich-car-tracker-proxy` (`linux/amd64`, `linux/arm64`)

## Local Commands

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## Security & Hygiene Rules

- **Public repository:** NEVER commit private domains, LAN IP addresses, internal registry URLs, raw Dawarich API keys, `PROXY_ADMIN_TOKEN`, or `.env` files.
- **Data safety:** NEVER run `docker compose down -v` or delete the `/data` SQLite volume when updating a deployed instance.
- Keep `ALLOWED_API_KEY_SHA256` (hashes only) or `AUTO_LEARN_VALID_KEYS=true` configured so unknown clients receive `401` while upstream is offline.

## Mandatory Release Procedure (Never Skip)

1. Bump `"version"` in `package.json`.
2. Run local checks and audit the diff:
   ```bash
   pnpm typecheck && pnpm test && pnpm build
   git status && git diff
   ```
3. Commit and push to `origin main`.
4. Create and push an annotated SemVer tag:
   ```bash
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Watch `.github/workflows/release.yml` until all jobs pass (`verify` → `publish-docker` → `github-release`):
   ```bash
   gh run watch --repo mobulum/dawarich-car-tracker-proxy --exit-status
   ```
   This automatically:
   - Publishes multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/mobulum/dawarich-car-tracker-proxy` tagged `:X.Y.Z`, `:vX.Y.Z`, `:X.Y`, and `:latest`.
   - Creates GitHub Release `vX.Y.Z` with `docker-compose.yml`, `.env.example`, and `scripts/flush-proxy.sh` attached.
6. Verify the release and image manifest:
   ```bash
   gh release view vX.Y.Z --repo mobulum/dawarich-car-tracker-proxy
   docker manifest inspect ghcr.io/mobulum/dawarich-car-tracker-proxy:latest
   ```
   *(On the very first org publish, confirm the GHCR package visibility is set to **Public** in GitHub Packages settings.)*
7. Update deployed instances without touching `/data`:
   ```bash
   docker compose pull && docker compose up -d
   ```
