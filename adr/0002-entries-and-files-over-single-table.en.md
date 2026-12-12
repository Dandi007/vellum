[简体中文](./0002-entries-and-files-over-single-table.md) | **English**

# ADR-0002: Model Storage as `entries + files` over a Single Self-Referential Table

- Status: Accepted
- Date: 2026-12-12

## Context
To unify multi-file Cases with single-file Memory Cards and Wiki pages, two schema designs were evaluated:
1. A single `documents` table using self-referencing `parent_id`;
2. A two-layer `entries` (identity & hot metadata) + `files` (flat text bodies) model paired with a single-file `DocumentAPI` facade.

## Decision
Adopt the **`entries + files` two-layer storage model** with dual **`EntryAPI` + `DocumentAPI`** surfaces.

## Rationale
1. **Independent concurrency locks**: `entries.revision` and `files.revision` never collide—toggling a favorite, updating tags, or archiving cannot trigger `REVISION_CONFLICT` on concurrent text edits.
2. **Physical hot/cold separation in PostgreSQL**: listings and dashboards scan only the lean `entries` table without traversing large bodies or child file rows.
3. **Schema-enforced invariants**: two flat layers physically prohibit unbounded directory nesting and keep entity attributes (`archived`, `tags`, `meta`) distinct from file state (`body`, `snapshots`, `next_seq`).
4. **Future extensibility**: single-file products can attach secondary text projections later (e.g., interactive HTML or transcripts) with zero schema migrations.

## Trade-offs
- Adds one table at the storage layer; completely hidden from single-file callers behind `DocumentAPI`.
