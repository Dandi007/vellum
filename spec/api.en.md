[简体中文](./api.md) | **English**

# Vellum Embedded TypeScript API Specification (v1)

> This specification defines the public in-process TypeScript API, error codes, transaction contract, and pluggable search abstraction of `Dandi007/vellum`.

---

## 1. Initialization & Configuration

```ts
export type VellumDriverConfig =
  | { driver: "sqlite"; path: string }
  | { driver: "postgres"; connectionString: string; schema?: string; poolMax?: number };

export interface NamespaceConfig {
  /** Enforce unique live title per (tenant, namespace) (e.g., true for wiki, false for case) */
  uniqueTitle?: boolean;
  /** Default filename for single-file DocumentAPI (default: "content.md") */
  defaultFilename?: string;
  /** Maximum UTF-8 byte length per text file body (default: 1 MiB) */
  maxBodyBytes?: number;
  /** Maximum byte length per binary file payload (default: 100 MiB) */
  maxBinaryBytes?: number;
}

export interface S3BlobStoreConfig {
  driver: "s3";
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string;
  forcePathStyle?: boolean;
}

export interface VellumOptions {
  storage: VellumDriverConfig;
  blobs?: BlobStore | S3BlobStoreConfig;
  namespaces?: Record<string, NamespaceConfig>;
  search?: SearchBackend;
  clock?: () => Date;
}

export function openVellum(options: VellumOptions): Promise<Vellum>;
```

- `openVellum()` runs idempotent schema initialization and index verification, returning a `Vellum` instance; call `await vellum.close()` on shutdown to release DB handles or pools cleanly.
- The PostgreSQL driver accepts an optional `schema` (default `public`) for logical separation on shared instances.

---

## 2. Identity Context (`ActorContext`)

Every read, write, and search call requires an explicit `actor: ActorContext`:

```ts
export type TokenScope = "read" | "write";

export interface ActorContext {
  tenant: string;
  actor: string;
  scope: TokenScope;
  /** Optional namespace allowlist; undefined permits all namespaces in the tenant */
  namespaces?: readonly string[];
}
```

- Any write operation with `actor.scope !== "write"` throws `FORBIDDEN`;
- If `actor.namespaces` is provided and excludes the target `namespace`, both reads and writes throw `FORBIDDEN`.

---

## 3. Multi-File API (`EntryAPI`)

Designed for container-based products such as Folio Cases (obtained via `vellum.entries(namespace)`):

### 3.1 Entry Metadata Operations
- `createEntry(actor, input)`: `{ id?, title, tags?, meta?, archived?, initialFiles? }` → `{ entry, files }` (atomically initializes multiple files in one transaction)
- `getEntry(actor, entryId, opts?)`: `{ includeDeleted? }` → `EntryRecord | null`
- `updateEntry(actor, entryId, input)`: `{ expectedRevision, title?, tags?, meta?, metaMerge?, archived?, maintenance? }` → `EntryRecord`
  - `meta` replaces the object; `metaMerge` shallow-merges keys (`null` deletes a key); mutually exclusive.
- `deleteEntry(actor, entryId, input)`: `{ expectedRevision }` → soft-deletes the entry and its live files (preserving snapshots)
- `listEntries(actor, filter?)`: `{ archived?, includeArchived?, tag?, metaFilter?, updatedSince?, limit?, cursor? }` → `{ items: EntryRecord[], nextCursor: string | null }`
  - `metaFilter` supports equality and array containment matching (pushed down to PG `JSONB @>` GIN indexes).

### 3.2 File Content, Binary Blobs & Snapshot Operations
- `listFiles(actor, entryId, opts?)`: `{ includeDeleted?, prefix? }` → `FileMetaRecord[]` (lightweight metadata without `body`, including `contentKind`, `mimeType`, `sha256`; literal `prefix` filter on virtual paths)
- `getFileMeta(actor, entryId, filename, opts?)` → `FileMetaRecord | null` (inspect kind/version metadata without loading text body or S3 bytes)
- `readFile(actor, entryId, filename, opts?)`: `{ startLine?, endLine?, maxLines?, maxBytes?, atRevision? }` → `FileReadResult` (text only; throws `BINARY_FILE` on binary files)
- `writeFile(actor, entryId, filename, input)`: `{ body, expectedRevision?, maintenance? }` → `FileWriteReceipt` (omit `expectedRevision` only when creating a new file; throws `CONTENT_KIND_MISMATCH` if live file is binary)
- `editFile(actor, entryId, filename, input)`: `{ edits: EditOp[], expectedRevision, maintenance? }` → `FileWriteReceipt` (throws `BINARY_FILE` on binary files)
- `appendFile(actor, entryId, filename, input)`: `{ format: (seq: number, now: Date) => string, validate?: (currentBody: string) => void, maintenance? }` → `{ receipt: FileWriteReceipt, seq: number }` (throws `BINARY_FILE` on binary files)
- `writeBinaryFile(actor, entryId, filename, input)`: `{ data: Uint8Array | AsyncIterable<Uint8Array>, mimeType?, expectedRevision?, maintenance? }` → `FileWriteReceipt` (pre-checks CAS → streams/hashes/enforces `maxBinaryBytes` → idempotent content-addressed S3 put → DB tx re-checks CAS & writes `files`/`snapshots`)
- `readBinaryFile(actor, entryId, filename, opts?)`: `{ atRevision? }` → `BinaryFileReadResult` (`stream`, `mimeType`, `sha256`, `bytes`; supports historical `atRevision` even after soft-delete)
- `deleteFile(actor, entryId, filename, input)`: `{ expectedRevision, maintenance? }` → soft-deletes text or binary file while preserving snapshots
- `listSnapshots(actor, entryId, filename)` → snapshot metadata list ordered by `revision DESC`
- Maintenance root API: `vellum.listReferencedBlobKeys({ tenant? })` → returns distinct non-null `blob_key` values across `files ∪ snapshots` for offline orphan GC.

---

## 4. Single-File Facade (`DocumentAPI`)

Designed for single-page products such as Memory Cards and Wiki (obtained via `vellum.docs(namespace)`). Internally maps to `entries + defaultFilename` while hiding `filename`:

- `createDoc(actor, input)`: `{ id?, title, body, tags?, meta?, archived? }` → `DocRecord`
- `getDoc(actor, id, opts?)`: `{ startLine?, endLine?, maxLines?, maxBytes?, atRevision? }` → `DocReadResult | null`
- `getDocByTitle(actor, title)` → `DocRecord | null` (supports Wiki `/p/:title` resolution)
- `updateDocMeta(actor, id, input)`: `{ expectedRevision, title?, tags?, meta?, metaMerge?, archived?, maintenance? }` → `DocMetaRecord` (advances `metaRevision` independently)
- `writeDocBody(actor, id, input)`: `{ expectedRevision, body, maintenance? }` → `DocBodyReceipt` (advances `bodyRevision` independently)
- `editDocBody(actor, id, input)`: `{ expectedRevision, edits: EditOp[], maintenance? }` → `DocBodyReceipt`
- `deleteDoc(actor, id, input)`: `{ expectedMetaRevision }` → soft-deletes document (preserving snapshots for `atRevision`)
- `listDocs(actor, filter?)` → `{ items: DocSummaryRecord[], nextCursor: string | null }`

> **Explicit Dual Revisions**: `DocRecord` exposes both `metaRevision` (`entries.revision`) and `bodyRevision` (`files.revision`), so web favoriting and concurrent agent editing never collide.

---

## 5. Transactions, Search & Token API

### 5.1 Transaction Boundary (`withTransaction`)
```ts
vellum.withTransaction<T>(fn: (tx: VellumTx) => Promise<T>): Promise<T>;
```
- SQLite serializes writers with bounded `SQLITE_BUSY` retry;
- PostgreSQL checks out a single `PoolClient` with `BEGIN ... COMMIT / ROLLBACK` and row-level locking (`SELECT ... FOR UPDATE`) for concurrent `appendFile` and `CAS`.

### 5.2 Unified Search API (`search`)
```ts
export interface SearchOptions {
  namespace?: string | readonly string[];
  entryId?: string;
  query: string;
  includeArchived?: boolean;
  tag?: string;
  metaFilter?: Record<string, unknown>;
  limit?: number;
}

export interface SearchResult {
  mode: "fts+jieba" | "substring" | string;
  degraded: boolean;
  degradedReason: string | null;
  items: SearchHit[];
}
```
- Each `SearchHit` includes `{ namespace, entryId, title, filename, line, snippet, score, fileRevision, lines, bytes }`.

### 5.3 Pluggable Search Backend (`SearchBackend`)
```ts
export interface SearchBackend {
  readonly mode: string;
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  tokenizeForIndex(fields: { title: string; tags: string[]; body: string }): TokenizedDoc;
  tokenizeQuery(query: string): string[];
}
```
- Defaults to `JiebaSearchBackend`; deployments may swap in custom tokenizers or PostgreSQL search backends.

### 5.4 Token Management API (`vellum.tokens`)
- `issue({ tenant, actor, scope, namespaces?, label?, ttlMs? })` → `{ id, token, record }` (plaintext `token` returned once)
- `resolve(plaintextToken)` → `ActorContext` (validates hash, non-revoked, non-expired; throws `UNAUTHORIZED` or `TOKEN_EXPIRED`)
- `revoke(tokenId)` → `{ id, revoked: boolean }`
- `list({ tenant?, actor? })` → `TokenSummary[]` (never returns `token_hash` or plaintext)

---

## 6. Canonical Error Codes (`VellumErrorCode`)

All domain failures throw `VellumError(code, message, details?)`:

| Code | Condition | Required `details` |
|---|---|---|
| `INVALID_INPUT` | Invalid type/length/filename, NUL byte, empty title, body exceeds limit | `{ field? }` |
| `NOT_FOUND` | Entry, file, or `atRevision` snapshot missing (including cross-tenant lookups) | — |
| `REVISION_CONFLICT` | `expectedRevision` mismatch or creating an already-live file | `{ current_revision: number }` |
| `TITLE_CONFLICT` | Duplicate live title within `(tenant, namespace)` when `uniqueTitle: true` | `{ existing_id?: string }` |
| `EDIT_NOT_FOUND` | An `old` snippet in `editFile` / `editDocBody` was not found | `{ edit_index: number }` |
| `EDIT_AMBIGUOUS` | An `old` snippet matched multiple locations | `{ edit_index: number, matching_lines: number[] }` |
| `BINARY_FILE` | Calling text-only `readFile` / `editFile` / `appendFile` on a binary file | `{ content_kind?, mime_type?, bytes?, sha256?, revision? }` |
| `CONTENT_KIND_MISMATCH` | `writeFile` targeting a live binary file, or `writeBinaryFile` / `readBinaryFile` targeting a text file | `{ current_revision? }` |
| `STORAGE_UNAVAILABLE` | `blobs` store unconfigured or underlying S3 backend unavailable / missing object | — |
| `UNAUTHORIZED` | Missing, invalid, or revoked token | — |
| `TOKEN_EXPIRED` | Token past `expires_at` | `{ expired_at: string }` |
| `FORBIDDEN` | Read-only scope on write, or namespace outside credential allowlist | — |
