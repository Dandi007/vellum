[简体中文](./README.md) | **English**

# Architecture Decision Records (ADRs)

This directory captures key architectural trade-offs for Vellum. ADRs are append-only; superseding a decision adds a new ADR referencing the prior record.

| ID | Decision | Status |
|---|---|---|
| [ADR-0001](./0001-embedded-library-over-standalone-service.en.md) | Ship Vellum as an embedded TypeScript library rather than a standalone storage daemon | Accepted |
| [ADR-0002](./0002-entries-and-files-over-single-table.en.md) | Model storage as `entries + files` (with dual multi/single-file APIs) instead of a single self-referential `documents` table | Accepted |
| [ADR-0003](./0003-dual-driver-sqlite-and-postgres-with-app-jieba.en.md) | Dual SQLite + stock PostgreSQL 16 drivers with application-layer `jieba` single-DB search | Accepted |
