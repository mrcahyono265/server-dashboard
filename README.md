# Server Dashboard

Private deployment control panel for one Docker server. It runs as a host-local Node.js service and is published by the existing Nginx + Certbot stack.

## What It Does

- Registers GitHub repositories and deploys their `main` branch.
- Supports a root `Dockerfile` or Docker Compose repository.
- Creates an Nginx virtual host and Let's Encrypt certificate after DNS validation.
- Provides a shared PostgreSQL instance with an isolated database and role per project, or a dedicated PostgreSQL service and volume.
- Encrypts stored project environment values and never returns them to the browser.
- Shows project health, container services, Git state, deploy logs, and host disk/Docker storage.
- Adopts the server's known existing projects without changing their Compose files, volumes, Nginx configuration, or environment files.

## First Server Setup

Requirements: Ubuntu-like host, Docker Engine + Compose v2, Node.js 22+, and the existing `~/infra/reverse-proxy` stack running with the external `proxy` Docker network.

```bash
git clone https://github.com/mrcahyono265/server-dashboard.git ~/apps/server-dashboard
cd ~/apps/server-dashboard
cp .env.example .env
openssl rand -hex 32                 # SESSION_SECRET
openssl rand -base64 32              # ENCRYPTION_KEY
chmod 600 .env
./scripts/bootstrap.sh
```

Before running bootstrap, create an `A` record for `server.dashboard.birrul.xyz` pointing to the server's public IP. The script starts the shared PostgreSQL container, registers the systemd service, requests HTTPS, and configures Nginx.

For a future server, install Docker Compose and Node.js 22+, restore the `~/infra/reverse-proxy` directory or deploy it first, point DNS to the new server, clone this repository, restore `.env` and `data/` from a secure backup, then run `./scripts/bootstrap.sh`.

## Repository Contract

The dashboard is intentionally not a generic build-system detector.

For Compose repositories, provide one of `compose.yaml`, `compose.yml`, `docker-compose.yml`, or `docker-compose.yaml`. Enter the service that handles HTTP traffic and its container port in the form. The dashboard adds a private `.server-dashboard.compose.yaml` override to attach that service to the global `proxy` network.

For a root `Dockerfile`, the dashboard creates a minimal Compose file for one HTTP service.

For a shared database, the dashboard writes `.server-dashboard.env` with `DATABASE_URL`, `POSTGRES_HOST`, `POSTGRES_DB`, `POSTGRES_USER`, and `POSTGRES_PASSWORD`. Compose repositories must reference those variables to consume them. These generated files are not committed.

Private GitHub repositories use the server user's SSH key. Add its public key in GitHub as a read-only deploy key before registering the repository. Public repositories can use HTTPS URLs.

## Safety

- Dashboard listens only on `127.0.0.1`; Nginx is the only public entry point.
- Docker operations use fixed commands and argument arrays. Form input is validated before becoming an argument or file name.
- Cleanup removes only unused Docker images and old builder cache. It never deletes volumes.
- Adopted projects use their existing Compose file and environment unchanged. Git updates are blocked while a working tree has local changes; use the explicit local-build action only when that state is intentionally deployable.

## Checks

```bash
npm run check
```

## Current Limits

- DNS record creation remains manual, so Hostinger and Cloudflare both work without storing provider API tokens.
- A repository must follow the stated Compose/Dockerfile contract.
