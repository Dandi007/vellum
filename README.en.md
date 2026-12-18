[简体中文](./README.md) | **English**

# Vellum

> An embedded, versioned, multi-tenant document engine library for AI-native products (SQLite & PostgreSQL).

In bookbinding, **vellum** is the durable parchment medium that carries the ink. It never dictates whether a work becomes a multi-file dossier (like [Folio](https://github.com/Dandi007/folio)), a single-page knowledge base (like Wiki), or a fact card—it simply preserves every word, version, and boundary cleanly.

**This repository is first a storage philosophy and specification, and second a TypeScript reference implementation.** Humans maintain the contracts and invariants; implementations can be freely iterated or replaced as long as they pass the dual-driver black-box conformance suite.

---

## Why Vellum?

Across AI-native products—work dossiers (Cases), verifiable Memory Cards, and Wikis—the user experience diverges sharply while the underlying storage requirements are virtually identical:

- **Multi-tenant & namespace isolation**: multiple users or teams share one database while distinct products (`case`, `memory`, `wiki`) remain strictly isolated;
- **Typed skeleton + flexible metadata**: invariant fields live in strongly typed indexed columns while evolving product attributes live in structured `meta` (PostgreSQL `JSONB` + GIN);
- **Versioned write gates & safe concurrency**: optimistic CAS, full historical snapshots (`at_revision`), atomic partial edits (`old -> new`), and contiguous sequence allocation;
- **Single-database CJK full-text search**: zero separate search cache services; tokenization and indexing commit inside the same transaction as the write;
- **Dual-driver parity**: zero-ops embedded **SQLite WAL** out of the box for local/open-source users, and standard **PostgreSQL 16+** for shared multi-tenant production.

Vellum packages these primitives as an **in-process embedded TypeScript library**—avoiding an extra middleware hop while allowing sibling products to share one PostgreSQL cluster in production.

---

## Core Model at a Glance

Vellum embraces *honest minimalism*—just **4 core tables**:

| Table | Role | Key Capabilities |
|---|---|---|
| `entries` | Logical entity & hot metadata table | `(tenant, namespace, id)` isolation, `title`, `archived`, `tags`, `meta` (JSONB), independent `revision`, optional per-namespace unique title |
| `files` | Virtual-path text & binary metadata table | S3-style relative path `filename` (with `prefix` filtering), `content_kind`/`mime_type`/`sha256`/`blob_key`, independent `revision`, atomic `next_seq`, transactional FTS (binary payloads stored in pluggable S3 `BlobStore`) |
| `snapshots` | Full historical snapshots | Captures complete prior version in the same transaction on every write/edit/append/delete for `at_revision` reads |
| `tokens` | Optional multi-tenant credentials | SHA-256 hashes only (zero plaintext), bound to `tenant` + `actor` + `scope` (`read\|write`) + optional `namespaces`, expiration & revocation |

On top of these four tables, Vellum exposes two ergonomic in-process APIs:
- **Multi-file `EntryAPI`**: for container-oriented products like Folio Cases (`createEntry`, `writeFile`, `editFile`, `appendFile`, `readFile`);
- **Single-file `DocumentAPI`**: for single-page products like Memory Cards and Wiki (`createDoc`, `getDoc`, `updateDoc`, `editDoc`), hiding `filename` while preserving independent metadata vs. body lock granularity.

---

## Relationship with Upper-Layer Products

```text
[Dandi007/vellum]  (Embedded Core Library: SQLite + PostgreSQL 16)
        ▲                                    ▲
        │ import                             │ import
[Dandi007/folio]                     [Dandi007/wiki]
  Case (multi-file + 3 guardrails)     Wiki (single-file + unique title + maintenance)
  Memory Card (single-file + pinned)   MCP + Skills + multi-tenant Web reader
```

Vellum **never** absorbs upper-layer product semantics (first-class file rules, Markdown rendering, backlink graphs, or MCP transport).

---

## Documentation

- [PHILOSOPHY.en.md](./PHILOSOPHY.en.md) ([简体中文](./PHILOSOPHY.md)) — Design philosophy, first principles, and explicit non-goals
- [spec/model.en.md](./spec/model.en.md) ([简体中文](./spec/model.md)) — 4-table data model, SQLite & PG 16 schemas, 6 write-gate invariants, and CJK FTS contract
- [spec/api.en.md](./spec/api.en.md) ([简体中文](./spec/api.md)) — Embedded TypeScript API, transaction contract, pluggable search interface, and error codes
- [spec/testing.en.md](./spec/testing.en.md) ([简体中文](./spec/testing.md)) — Pure Docker dual-driver black-box conformance suite, stateful PBT, and targeted mutation gates
- [adr/README.en.md](./adr/README.en.md) ([简体中文](./adr/README.md)) — Architecture Decision Records (ADRs)
