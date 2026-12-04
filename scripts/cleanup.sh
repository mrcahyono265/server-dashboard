#!/usr/bin/env bash
set -euo pipefail

# Deliberately omit --volumes: application databases must never be auto-deleted.
docker image prune -f
docker builder prune -f --filter 'until=168h'
