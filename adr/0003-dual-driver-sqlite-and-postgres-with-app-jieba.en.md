[简体中文](./0003-dual-driver-sqlite-and-postgres-with-app-jieba.md) | **English**

# ADR-0003: Dual SQLite + Stock PostgreSQL 16 Drivers with Application-Layer `jieba` Search

- Status: Accepted
- Date: 2026-12-12

## Context
Earlier document infrastructure relied on a single-node MongoDB replica set plus a separate in-memory search index, creating operational overhead, cold-start rebuilds, and multi-service sync drift. At the same time, local open-source users expect zero-ops SQLite while shared multi-tenant deployments require real database concurrency.

## Decision
1. Provide first-class **SQLite WAL** and **stock PostgreSQL 16+** drivers, leveraging PostgreSQL `JSONB + GIN` for flexible metadata.
2. Avoid standalone search/cache daemons; default to **application-layer `@node-rs/jieba` pre-tokenization** written transactionally into SQLite FTS5 (`unicode61`) and PostgreSQL `tsvector('simple', ...)` + `GIN`, behind a pluggable `SearchBackend` interface.

## Rationale
1. **Stock Postgres compatibility**: requires zero custom C extensions and runs unmodified on official `postgres:16-alpine` and managed cloud Postgres.
2. **Cross-driver CJK parity**: both drivers index identical `jieba` token streams, matching recall on 1–2 char CJK terms, mixed scripts, and title boosts.
3. **Single source of truth**: search indexes commit atomically with document mutations—zero dual-write drift or rebuild downtime.
4. **Upgrade path preserved**: `SearchBackend` leaves a clean seam for ParadeDB `pg_search` (BM25) or `pgvector` hybrid retrieval if scale demands it.

## Trade-offs
- Default PostgreSQL ranking uses `ts_rank_cd` plus title boosting rather than native BM25 (sufficient up to tens of thousands of documents); if `@node-rs/jieba` is unavailable, Vellum degrades explicitly to substring search with `degraded: true`.
