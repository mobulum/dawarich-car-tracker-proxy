# dawarich-car-tracker-proxy

Lightweight, open-source **store-and-forward reverse proxy and offline SQLite buffer** for self-hosted [Dawarich](https://dawarich.app) instances that are **not always powered on** (for example, running on a home NAS or Unraid server you power down overnight).

Run this small container on an always-on low-power box (Raspberry Pi, Proxmox VM/LXC, VPS, etc.) in front of your Dawarich server.

## How It Works

```text
GPS Tracker (Car Tablet / Phone)
        │
        ▼
dawarich-car-tracker-proxy (always on, Node.js 24 + SQLite WAL)
  ├── Upstream UP & buffer empty  ──► Transparent pass-through to Dawarich
  ├── Upstream DOWN or backlog    ──► Validate API key → persist in SQLite FIFO
  │                                   → return 201/200 to GPS client
  └── When Dawarich powers back on:
        • Automatic background flusher (every 30 s, configurable)
        • OR manual trigger via POST /_proxy/flush (e.g. Unraid startup script)
```

- **Zero data loss:** Rows are deleted from SQLite **only** after Dawarich confirms `2xx`.
- **Strict FIFO ordering:** While a backlog exists, new incoming fixes append to the queue so tracks replay in chronological order.
- **Dead-letter queue:** Permanently invalid payloads (`400`/`422`) move to `dead_letter_requests` so one bad batch never blocks the rest of the queue.
- **Zero native dependencies:** Uses Node.js built-in `node:sqlite` (`DatabaseSync`, WAL mode).

## Supported Ingestion Protocols

| Method | Path | Offline Response | Notes |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/overland/batches` | `201 {"result":"ok","buffered":true}` | Overland / Dawarich Car Tracker |
| `POST` | `/api/v1/owntracks/points` | `200 []` | OwnTracks |
| `POST` | `/api/v1/traccar/points` | `200 []` | **Traccar Client v9+ only** (JSON `POST` format) |
| `POST` | `/api/v1/points` | `201 {"result":"ok","buffered":true}` | Dawarich points API |

> **Note:** Only **Traccar Client v9+** is supported for Traccar offline buffering (`POST /api/v1/traccar/points` JSON format). Older Traccar Client versions (v8 and earlier using query-string `GET`/`POST` formats) are not supported.

All other paths (web UI, `/users/sign_in`, `/api/v1/auth/*`, `/api/v1/users/me`, assets) pass through transparently when Dawarich is online and return a clean `503` (JSON for `/api/*`, dark status HTML for browsers) when offline.

## Quick Start (Docker Compose)

Pre-built multi-arch images (`linux/amd64`, `linux/arm64`) are published to GitHub Container Registry (`ghcr.io/mobulum/dawarich-car-tracker-proxy:latest`).

1. Download `docker-compose.yml` and `.env.example` (from this repository or the latest GitHub Release), copy `.env.example` to `.env`, and fill in your values:
   ```bash
   cp .env.example .env
   ```
   Generate a strong admin token:
   ```bash
   openssl rand -hex 32
   ```
2. Pull the image and start the container:
   ```bash
   docker compose pull && docker compose up -d
   ```
   *(To build locally from source instead, uncomment `build: .` in `docker-compose.yml` and run `docker compose up -d --build`.)*
3. Point your reverse proxy (Traefik / Nginx / Caddy) or Cloudflare Tunnel at `http://<proxy-host>:3011` instead of Dawarich directly.

## Updating

To update an existing installation using the pre-built GHCR image:

```bash
cd /path/to/dawarich-car-tracker-proxy
docker compose pull && docker compose up -d
```

If you build locally from source instead:

```bash
cd /path/to/dawarich-car-tracker-proxy
git pull && docker compose up -d --build
```

> **Note:** Never run `docker compose down -v` when updating — doing so deletes the `/data` volume containing any buffered offline GPS points.

## Offline API Key Validation

To prevent unauthorized clients from filling the SQLite buffer when your Dawarich server is offline:

- Set `ALLOWED_API_KEY_SHA256` (recommended — comma-separated SHA-256 hex hashes) or `ALLOWED_API_KEYS`.
- With `AUTO_LEARN_VALID_KEYS=true` (default), any API key that succeeds with a `2xx` response from your live Dawarich server is remembered (SHA-256 hash only, never plaintext) for future offline buffering.
- Unknown keys receive `401 Unauthorized` while offline.

## Admin Endpoints

All endpoints below require `Authorization: Bearer <PROXY_ADMIN_TOKEN>` (except `/_proxy/health`):

- `GET /_proxy/health` — always `200 {"status":"ok"}` (container healthcheck)
- `GET /_proxy/status` — upstream health, buffered batches/points, dead-letter count, last flush status
- `POST /_proxy/flush` — immediately drain buffered batches into Dawarich
- `GET /_proxy/dead-letters` — list rejected (`400`/`422`) batches (authorization headers masked)
- `POST /_proxy/dead-letters/replay` — re-queue dead-letter items and attempt flush

## Flushing on Server Startup (e.g. Unraid)

See [scripts/flush-proxy.sh](scripts/flush-proxy.sh) — a POSIX shell script that waits for your local Dawarich `/api/v1/health` endpoint and triggers `POST /_proxy/flush`.

On Unraid, install it under **User Scripts** with schedule **At Startup of Array**.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## Releasing

Releases are automated via `.github/workflows/release.yml`:

1. Bump `"version"` in `package.json`, run `pnpm typecheck && pnpm test && pnpm build`, commit, and push to `main`.
2. Create and push a SemVer tag:
   ```bash
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin vX.Y.Z
   ```
3. GitHub Actions automatically verifies the build, pushes multi-arch images (`linux/amd64`, `linux/arm64`) to `ghcr.io/mobulum/dawarich-car-tracker-proxy` (`:X.Y.Z`, `:vX.Y.Z`, `:X.Y`, `:latest`), and creates the GitHub Release attaching `docker-compose.yml`, `.env.example`, and `scripts/flush-proxy.sh`.
4. Verify with `gh release view vX.Y.Z --repo mobulum/dawarich-car-tracker-proxy` and `docker manifest inspect ghcr.io/mobulum/dawarich-car-tracker-proxy:latest`.
5. Update running instances with `docker compose pull && docker compose up -d` (preserves the `/data` volume).

## License

[MIT](LICENSE)
