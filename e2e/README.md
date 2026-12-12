# Vellum Pure-Docker Dual-Driver Black-Box E2E Suite

This directory implements the black-box conformance, concurrency, durability, migration, stateful PBT, and mutation verification suite defined in [spec/testing.md](../spec/testing.md).

## Isolation Guarantees
- `e2e/Dockerfile` packs `@dandi007/vellum` as an npm tarball and installs **only** that tarball into the runner image; `src/` does not exist inside `e2e-runner`.
- `e2e/docker-compose.e2e.yml` uses an `internal: true` bridge network with zero published host ports and a stock `postgres:16-alpine` container.
- `e2e/run-e2e.sh` assigns a unique project name per run and cleans up all containers, volumes, networks, and ephemeral images via `trap`.

## Commands
```bash
make e2e            # Full dual-driver suite: core (SQLite + PG16), real PG restart, migration, stateful PBT
make e2e-sqlite     # Core suites on SQLite driver only
make e2e-postgres   # Core suites on PostgreSQL 16 driver only
make e2e-restart    # Real docker compose restart postgres + SQLite reopen durability
make e2e-migration  # Streaming NDJSON cross-driver SQLite <-> PG16 byte-level migration
make e2e-pbt        # Dual-driver fast-check stateful oracle PBT
make e2e-mutation   # Targeted single-point fault injection (must kill 100% of mutants)
```
