[简体中文](./model.md) | **English**

# Vellum Data Model & Write-Gate Contract (v1)

> This specification defines Vellum's 4-table relational model, SQLite & PostgreSQL 16 schema parity, 6 core write-gate invariants, and single-database CJK full-text search contract.

---

## 1. Isolation Coordinates: `(tenant, namespace, id)`

Every asset in Vellum is addressed by three mandatory coordinates:

| Coordinate | Validation | Responsibility |
|---|---|---|
| `tenant` | Lowercase kebab-case (`^[a-z0-9][a-z0-9-]{0,63}$`) | Hard multi-tenant boundary; zero cross-tenant visibility or mutation |
| `namespace` | Lowercase kebab-case (`^[a-z0-9][a-z0-9-]{0,63}$`) | Product/collection boundary (e.g., `case`, `memory`, `wiki`); allows multiple products to share one database safely |
| `id` | Immutable string (≤ 128 chars, no whitespace or control chars) | Stable entity identifier (products may supply prefixed IDs such as `c-xxxxxx`, `m-xxxxxx`, `w-xxxxxx`; `computeDigests` percent-encodes `id` so legacy `/` IDs never collide with virtual-path filenames) |

---

## 2. Four Core Tables

### 2.1 `entries` (Logical Entity & Hot Metadata Table)

| Column | PostgreSQL 16 | SQLite | Notes |
|---|---|---|---|
| `tenant` | `TEXT NOT NULL` | `TEXT NOT NULL` | Owning tenant |
| `namespace` | `TEXT NOT NULL` | `TEXT NOT NULL` | Owning namespace |
| `id` | `TEXT NOT NULL` | `TEXT NOT NULL` | Immutable entity ID |
| `title` | `TEXT NOT NULL` | `TEXT NOT NULL` | Non-empty title (≤ 300 chars, no NUL bytes) |
| `archived` | `BOOLEAN NOT NULL DEFAULT false` | `INTEGER NOT NULL DEFAULT 0` | Explicit archive flag |
| `tags` | `TEXT[] NOT NULL DEFAULT '{}'` | `TEXT NOT NULL DEFAULT '[]'` | Lowercased, trimmed, deduplicated tags |
| `meta` | `JSONB NOT NULL DEFAULT '{}'` | `TEXT NOT NULL DEFAULT '{}'` | Product-specific JSON object (`pinned`, `summary`, `type`, `sources`, `collections`, etc.) |
| `revision` | `INTEGER NOT NULL DEFAULT 1` | `INTEGER NOT NULL DEFAULT 1` | Metadata revision (independent of file revisions) |
| `deleted_at` | `TIMESTAMPTZ` | `TEXT` | Soft-deletion timestamp (`NULL` = live) |
| `created_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | Creation timestamp (ISO 8601 UTC) |
| `updated_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | Last activity timestamp (ISO 8601 UTC) |
| `created_by` | `TEXT NOT NULL` | `TEXT NOT NULL` | Creator `actor` |
| `updated_by` | `TEXT NOT NULL` | `TEXT NOT NULL` | Last updater `actor` |

**Required Constraints & Indexes**:
- Primary key: `PRIMARY KEY (tenant, namespace, id)`
- Recency index: `(tenant, namespace, archived, updated_at DESC, id DESC) WHERE deleted_at IS NULL`
- PostgreSQL attribute indexes: `GIN (tags)` and `GIN (meta jsonb_path_ops)`
- **Optional Unique Title Constraint**: for namespaces configured with `uniqueTitle: true` (e.g., `wiki`), enforce unique `(tenant, namespace, title)` among live rows (`WHERE deleted_at IS NULL`) via partial unique index in both PG and SQLite so soft-deleted entries release their title.

### 2.2 `files` (Virtual-Path Text & Binary File Metadata Table)

| Column | PostgreSQL 16 | SQLite | Notes |
|---|---|---|---|
| `tenant` | `TEXT NOT NULL` | `TEXT NOT NULL` | Owning tenant |
| `namespace` | `TEXT NOT NULL` | `TEXT NOT NULL` | Owning namespace |
| `entry_id` | `TEXT NOT NULL` | `TEXT NOT NULL` | Foreign key to `entries.id` (`ON DELETE CASCADE`) |
| `filename` | `TEXT NOT NULL` | `TEXT NOT NULL` | S3-style relative virtual path (1–512 chars total, 1–255 per segment; `/` allowed; forbids leading/trailing `/`, `//`, `.`, `..`, `\`, control chars; no directory table); single-file mode defaults to `content.md` |
| `content_kind` | `TEXT NOT NULL DEFAULT 'text'` | `TEXT NOT NULL DEFAULT 'text'` | `'text'` or `'binary'` (see [ADR-0004](../adr/0004-virtual-paths-and-s3-binary-blobs.en.md)) |
| `mime_type` | `TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'` | `TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'` | Content MIME type (`application/octet-stream` default for binary) |
| `sha256` | `TEXT` | `TEXT` | 64-char lowercase SHA-256 hex digest for binary files (`NULL` for text) |
| `blob_key` | `TEXT` | `TEXT` | Tenant-scoped content-addressed object key `<tenant>/sha256/<ab>/<cd>/<sha256>` (`NULL` for text) |
| `body` | `TEXT NOT NULL` | `TEXT NOT NULL` | UTF-8 plain text (no NUL bytes, default max `1 MiB`; empty string `''` for binary rows) |
| `revision` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | Independent per-file revision (starts at `1`, increments by `1`) |
| `lines` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | Logical line count (`0` for empty or binary) |
| `bytes` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | UTF-8 byte length or binary payload byte length |
| `next_seq` | `INTEGER NOT NULL DEFAULT 1` | `INTEGER NOT NULL DEFAULT 1` | Atomic monotonic sequence counter for `appendFile` |
| `deleted_at` | `TIMESTAMPTZ` | `TEXT` | Soft-deletion timestamp (snapshots preserved) |
| `search_tsv` | `TSVECTOR` | — | PG driver only: transactional `jieba`-tokenized vector (binary rows index title/tags/filename) indexed with `GIN (search_tsv)` |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | UTC timestamps |
| `created_by` / `updated_by` | `TEXT NOT NULL` | `TEXT NOT NULL` | Audit actors |

**Required Constraints**:
- Primary key: `PRIMARY KEY (tenant, namespace, entry_id, filename)`
- Foreign key: `FOREIGN KEY (tenant, namespace, entry_id) REFERENCES entries (tenant, namespace, id) ON DELETE CASCADE`

### 2.3 `snapshots` (Full Historical Snapshots Table)

| Column | PostgreSQL 16 | SQLite | Notes |
|---|---|---|---|
| `tenant` / `namespace` / `entry_id` / `filename` | `TEXT NOT NULL` | `TEXT NOT NULL` | File coordinates |
| `revision` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | Snapshot file revision |
| `content_kind` / `mime_type` / `sha256` / `blob_key` | Same as `files` | Same as `files` | Kind, MIME, digest, and content-addressed blob key at `revision` |
| `body` / `lines` / `bytes` | Same as `files` | Same as `files` | Complete content & metrics at `revision` |
| `created_at` / `updated_at` / `created_by` / `updated_by` | Same as `files` | Same as `files` | Original provenance |

- Primary key: `PRIMARY KEY (tenant, namespace, entry_id, filename, revision)`
- Persisted **inside the same transaction** on every write, edit, append, or soft-delete so `at_revision` remains lossless even after deletion.

### 2.4 `tokens` (Optional Multi-Tenant Credentials Table)

| Column | PostgreSQL 16 | SQLite | Notes |
|---|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `TEXT PRIMARY KEY` | Public token ID (e.g., `tk_<12hex>`, never plaintext) |
| `token_hash` | `TEXT NOT NULL UNIQUE` | `TEXT NOT NULL UNIQUE` | Hex SHA-256 digest of plaintext token (zero plaintext on disk) |
| `tenant` | `TEXT NOT NULL` | `TEXT NOT NULL` | Bound tenant |
| `actor` | `TEXT NOT NULL` | `TEXT NOT NULL` | Bound trusted actor |
| `scope` | `TEXT NOT NULL` | `TEXT NOT NULL` | `'read'` or `'write'` |
| `namespaces` | `TEXT[]` | `TEXT` (JSON array or `NULL`) | Optional namespace allowlist (`NULL` = all namespaces in tenant; non-empty array restricts access strictly to listed namespaces) |
| `label` | `TEXT NOT NULL DEFAULT ''` | `TEXT NOT NULL DEFAULT ''` | Human-readable purpose |
| `created_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | Issue time |
| `expires_at` | `TIMESTAMPTZ` | `TEXT` | Optional expiry (`NULL` = never expires) |
| `revoked_at` | `TIMESTAMPTZ` | `TEXT` | Revocation timestamp (non-`NULL` = immediately invalid) |

---

## 3. Six Core Write-Gate Invariants

Both SQLite and PostgreSQL drivers MUST enforce all six invariants:

- **`INV-1` Strict Tenant & Namespace Isolation**: Every read, list, search, write, delete, snapshot lookup, and transactional operation filters by `(actor.tenant, namespace)`. When a credential defines a `namespaces` allowlist, accessing any unlisted namespace returns `FORBIDDEN`.
- **`INV-2` Independent Optimistic Concurrency (Revision CAS)**:
  - `entries.revision` and each `files.revision` evolve independently;
  - Updating an existing `entry` or writing/editing/deleting an existing `file` requires `expected_revision`; mismatch fails atomically with `REVISION_CONFLICT` (including `current_revision`);
  - Creating a file that already exists and is live without `expected_revision` also fails with `REVISION_CONFLICT`.
- **`INV-3` Transactional Full Snapshots**: Every file write, edit, append, or soft-delete saves its snapshot inside the same database transaction—never leaving missing revisions.
- **`INV-4` Explicit Archive & Maintenance Write Semantics**:
  - File mutations refresh `entries.updated_at` and `updated_by` by default, but **never** implicitly unarchive `archived = true`;
  - Passing `maintenance: true` (e.g., toggling favorites or background backlink cleanup) advances `revision` and snapshots while **preserving** `entries.updated_at` and `updated_by`.
- **`INV-5` Atomic Partial Edits & Contiguous Sequences**:
  - `editFile` applies all `{ old, new }` edits atomically; any missing match (`EDIT_NOT_FOUND`) or ambiguous match (`EDIT_AMBIGUOUS`, with 1-based `matching_lines`) rolls back the entire transaction;
  - `appendFile` reads and increments `next_seq` atomically inside the write transaction, guaranteeing contiguous `1..N` sequences under high concurrency.
- **`INV-6` Transactional Index Consistency & Honest Degradation**: Full-text indexes update in the same write transaction (searchable immediately upon commit, excluded immediately upon soft-delete). If the tokenizer is unavailable, search falls back to substring matching and reports `degraded: true` with `degraded_reason`.

---

## 4. CJK Full-Text Search & Dual-Driver Synchronization

### 4.1 Unified Tokenization Rules
- Built-in default tokenizer uses `@node-rs/jieba`:
  - Indexing uses `cutForSearch(text, false)` to emit whitespace-delimited tokens (supporting both multi-character terms and 1–2 character CJK queries);
  - Querying uses `cut(query, false)` with empty tokens stripped and all FTS metacharacters (`"`, `'`, `*`, `AND`, `OR`, `NOT`, `C++`, etc.) safely escaped.
- Updating `entries.title` or `entries.tags` refreshes indexed title/tag terms for live files of that entry in the same transaction.

### 4.2 Dual-Driver Implementation
- **PostgreSQL 16 Driver**:
  - Computes in the write transaction:
    ```sql
    setweight(to_tsvector('simple', $title_tokens), 'A') ||
    setweight(to_tsvector('simple', $tags_tokens), 'B') ||
    setweight(to_tsvector('simple', $body_tokens), 'C')
    ```
  - Stored in `files.search_tsv` with a `GIN (search_tsv)` index; ranked by `ts_rank_cd` plus exact/substring title boost, returning 1-based hit line numbers and snippets.
  - Runs on stock `postgres:16-alpine` with zero custom C extensions.
- **SQLite Driver**:
  - Runs with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 2500`;
  - Maintains a synchronized FTS5 virtual table (`tokenize='unicode61'`) fed by the exact same `jieba` token streams across `title` / `tags` / `body` columns, achieving identical CJK recall across both drivers.
- **Pluggable Interface**: Index writes and queries sit behind `SearchBackend`, allowing optional replacement with ParadeDB `pg_search` (BM25) or hybrid `pgvector` later with zero upper-layer changes.
