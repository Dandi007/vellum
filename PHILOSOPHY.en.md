[简体中文](./PHILOSOPHY.md) | **English**

# Vellum Design Philosophy

> Make the shared substrate of versioned document products thin, rigid, and honest; leave every product-specific concern free to evolve above it.

---

## 1. Problem Statement: Neither a Monolithic Server nor Reinvented Storage

Products built for human–AI collaboration naturally diverge into distinct shapes:

- **Work Dossiers (Cases)**: multi-file folders evolving around one effort, with a cover page, append-only ledgers, and free-form material;
- **Memory Cards**: compact, verifiable, single-file fact cards with indexable attributes;
- **Wikis**: human-facing pure Markdown knowledge pages with unique titles, source provenance, favorites, and rich visual rendering.

Stuffing all three into one monolithic server repository causes two predictable failures:
1. **Product dilution**: a focused work-archive tool absorbs wiki rendering and curation concepts, blurring its open-source identity;
2. **Broken ergonomics & split transactions**: extracting the shared layer into a standalone HTTP storage daemon forces every open-source user to deploy extra infrastructure and breaks multi-file atomic invariants across network hops—eventually pulling business logic back down into the storage service.

Conversely, re-implementing multi-tenancy, CAS, snapshots, and CJK full-text search per product multiplies maintenance cost.

**Vellum resolves this via an embedded core library + shared standard database**:
- **Code reuse happens in-process** (`import`), preserving zero-hop latency and single-transaction atomicity;
- **Data sharing happens in standard PostgreSQL 16+**, while local/open-source users run zero-ops embedded SQLite.

---

## 2. Five First Principles

### Principle 1: Honest Minimalism (`entries` + `files` Separation)
At first glance, a single self-referential `documents` table saves one table. Over time, however, **logical identity/metadata** and **text content streams** have fundamentally different lifecycles, payload sizes, and concurrency boundaries—just as UNIX separates `inode` from data blocks:

- Updating tags, archiving, or favoriting (`entries`) must never trigger `REVISION_CONFLICT` against an agent or human concurrently editing text (`files`);
- Listing pages, dashboards, and index scans touch only the lean hot `entries` table without scanning multi-kilobyte document bodies;
- The schema itself enforces invariants: two flat layers physically prohibit nested directory trees while allowing single-file products to attach secondary text projections later (e.g., interactive HTML or raw transcripts) with zero schema migrations.

To keep single-file consumers effortless, Vellum pairs this honest storage layout with a thin `DocumentAPI` facade that hides `filename` completely.

### Principle 2: Typed Skeleton + Flexible `meta` (PostgreSQL `JSONB` over Schemaless DBs)
Document products genuinely need evolving per-product metadata, yet that does not justify giving up relational transactions and constraints.

Modern PostgreSQL (`JSONB` + `GIN`) unifies both worlds:
- **Invariants** (`tenant`, `namespace`, `revision`, soft deletion, timestamps, optional unique title) live in strongly typed columns and partial unique indexes enforced by the database;
- **Product-specific attributes** (`pinned`, `summary`, `type`, `sources`, `collections`) live in `meta JSONB`—zero DDL churn with millisecond indexed lookup.

### Principle 3: Single Source of Truth—No Separate Search Cache Service
Adding a standalone search or cache daemon immediately introduces **dual-write drift, cold-start rebuilds, and multi-tenant synchronization bugs**.

Vellum keeps storage and full-text search in the same database and the same transaction:
- Application-layer `@node-rs/jieba` pre-tokenization writes directly into SQLite FTS5 (`unicode61`) and standard PostgreSQL `tsvector('simple', ...)` + `GIN` inside the write transaction;
- Zero custom database C extensions—100% compatible with stock `postgres:16-alpine` and managed cloud Postgres;
- Writes are searchable immediately with identical CJK recall across SQLite and PostgreSQL;
- A pluggable `SearchBackend` interface leaves a clean upgrade path to ParadeDB `pg_search` (BM25) or `pgvector` without touching upper-layer products.

### Principle 4: Multi-Tenancy and Namespaces as First-Class Primitives
Isolation cannot be bolted on later:
- Every read, write, and search call requires an explicit `ActorContext`;
- Every primary key, unique index, and search predicate is prefixed by `(tenant, namespace, ...)`;
- Credentials are stored strictly as SHA-256 hashes and support optional `namespaces` scoping for least-privilege access.

### Principle 5: Dual-Driver Parity Proven by Black-Box Verification
Supporting both SQLite and PostgreSQL easily drifts into subtle behavioral discrepancies. Vellum runs the **exact same pure-Docker black-box conformance suite, stateful property-based tests (PBT), and targeted mutation checks** against both SQLite and a real `postgres:16-alpine` container.

---

## 3. Explicit Non-Goals

Vellum deliberately excludes:

- **Product guardrails**: no hardcoded `index.md` / `golden-order.md` / `history.md` rules, no frontmatter validators, no favorite semantics;
- **Network transport or presentation**: no built-in MCP server, HTTP router, or Web UI;
- **Binary blob storage**: images, audio, video, and PDFs belong in external object storage; Vellum stores UTF-8 text and external references;
- **Arbitrary nested directory trees**: strictly `entry -> flat files`, avoiding recursive rename and cascade complexity.
