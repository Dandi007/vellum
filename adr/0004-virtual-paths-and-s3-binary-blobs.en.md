[简体中文](./0004-virtual-paths-and-s3-binary-blobs.md) | **English**

# ADR-0004: S3-Style Virtual Relative Paths and External S3 Binary Blob Store

- **Status**: Accepted
- **Date**: 2026-12-18

## Context

Vellum v1 restricted `filename` to single-level names without `/` and limited file bodies to UTF-8 plain text. Migrating real-world multi-stage artifacts (e.g., `phase4/inputs/C1.png` alongside `phase4/draft/C1.png`), hierarchical note archives, and binary evidence (images, PDFs, spreadsheets, archives) exposed two limitations:

1. **Strict single-level names cause collisions and break relative links**: identically named files in different subfolders had to be mangled (e.g., `phase4__inputs__C1.png`), breaking Markdown relative links and lossless directory export.
2. **Binary payloads lacked unified versioning and isolation**: stuffing large binaries into PostgreSQL `BYTEA` or SQLite `BLOB` bloats relational storage, WAL, and backups, while pushing them completely outside Vellum forfeits Revision CAS, multi-tenant isolation, and `atRevision` snapshot history.

## Decision

1. **S3-Style Virtual Relative Paths (No Directory Entities)**:
   - `filename` accepts `/`-delimited normalized relative POSIX paths (max 512 chars total, 1–255 chars per segment), rejecting leading/trailing `/`, empty `//` segments, `.` / `..`, `\`, and control characters.
   - **No `directories` table or `mkdir`/`rmdir`/`mvdir` API**: `listFiles` remains a single flat listing with an optional literal `prefix` filter.
2. **Unified `files` & `snapshots` Tables + Pluggable S3 `BlobStore`**:
   - Add four backward-compatible columns (`content_kind`, `mime_type`, `sha256`, `blob_key`) to `files` and `snapshots` with idempotent schema upgrade on `init()`.
   - Binary bytes live outside the relational DB behind a pluggable `BlobStore` interface (built-in `S3BlobStore` with configurable `forcePathStyle` for both path-style self-hosted S3 and virtual-hosted cloud S3), keyed by tenant-scoped content-addressed paths `<tenant>/sha256/<h0..1>/<h2..3>/<sha256>`.
   - Binary writes follow: pre-check CAS → stream/hash/size check → idempotent `PutObject` → DB transaction re-verifying CAS and atomically writing `files` + `snapshots`. Orphan blobs left by aborted writes can be reclaimed offline via `listReferencedBlobKeys()`.
   - Text and binary APIs enforce strict kind guards (`BINARY_FILE` / `CONTENT_KIND_MISMATCH`); when `blobs` is unconfigured or unreachable, binary calls fail cleanly with `STORAGE_UNAVAILABLE` while all text operations continue unaffected.

## Consequences

- **Positive**: Zero new relational tables, zero directory-tree locking complexity, lossless multi-level paths, and versioned binary attachments under the same CAS/tenant/snapshot invariants—with swappable S3 backends.
- **Trade-off**: Enabling binary payloads requires operating an S3-compatible store and periodic offline orphan GC; metadata and blob persistence rely on immutable content-addressed blobs with the DB transaction as the sole commit point.
