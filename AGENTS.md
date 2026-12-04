# Server Dashboard

## Purpose

Private, single-admin dashboard for deploying Docker Compose projects on this host.

## Architecture

- `src/server.js` is a dependency-free Node.js HTTP service bound to loopback.
- Nginx in `~/infra/reverse-proxy` terminates public HTTPS.
- Managed projects live in `~/apps/<project-name>` and use Docker's external `proxy` network.
- Project metadata and encrypted environment values are stored under `data/` and are not committed.

## Security

- This service can control Docker and is therefore host-privileged. Keep it behind HTTPS, use a strong admin password, and never expose it directly on a public port.
- Never add shell execution based on request input. Use validated values with argument-array process spawning.
- Keep secrets out of API responses, source control, and deployment logs.

## Operations

- Deployments support a repository with `compose.yaml`, `compose.yml`, `docker-compose.yml`, or `docker-compose.yaml`, or a root `Dockerfile`.
- A shared PostgreSQL instance creates a separate database and role for each managed project.
- Docker cleanup must not remove volumes automatically.
