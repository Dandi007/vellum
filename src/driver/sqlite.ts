import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { computeTitleBoost, locateHitLine } from "../search.js";
import {
  VellumError,
  type EntryRecord,
  type ExportEntryRow,
  type ExportFileRow,
  type ExportRow,
  type ExportSnapshotRow,
  type ExportTokenRow,
  type FileMetaRecord,
  type FileRecord,
  type ImportOptions,
  type ImportReport,
  type ListEntriesFilter,
  type ListEntriesResult,
  type SearchHit,
  type SnapshotMetaRecord,
  type SnapshotRecord,
  type TokenizedDoc,
  type TokenSummary,
  type VerifyDigestReport,
} from "../types.js";
import { decodeCursor, encodeCursor, formatDigestKey, jsonbContains } from "../validation.js";
import type {
  DriverOps,
  SearchFilesParams,
  StorageDriver,
  StoredTokenRecord,
  UpsertFileParams,
} from "./interface.js";

interface RawEntryRow {
  tenant: string;
  namespace: string;
  id: string;
  title: string;
  archived: number;
  tags_json: string;
  meta_json: string;
  revision: number;
  unique_title: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface RawFileRow {
  tenant: string;
  namespace: string;
  entry_id: string;
  filename: string;
  content_kind: "text" | "binary";
  mime_type: string;
  sha256: string | null;
  blob_key: string | null;
  body: string;
  revision: number;
  lines: number;
  bytes: number;
  next_seq: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface RawSnapshotRow {
  tenant: string;
  namespace: string;
  entry_id: string;
  filename: string;
  revision: number;
  content_kind: "text" | "binary";
  mime_type: string;
  sha256: string | null;
  blob_key: string | null;
  body: string;
  lines: number;
  bytes: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface RawTokenRow {
  id: string;
  token_hash: string;
  tenant: string;
  actor: string;
  scope: "read" | "write";
  namespaces_json: string | null;
  label: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

function toEntry(row: RawEntryRow): EntryRecord {
  return {
    tenant: row.tenant,
    namespace: row.namespace,
    id: row.id,
    title: row.title,
    archived: row.archived !== 0,
    tags: JSON.parse(row.tags_json) as string[],
    meta: JSON.parse(row.meta_json) as Record<string, unknown>,
    revision: row.revision,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function toFile(row: RawFileRow): FileRecord {
  return {
    tenant: row.tenant,
    namespace: row.namespace,
    entryId: row.entry_id,
    filename: row.filename,
    contentKind: row.content_kind === "binary" ? "binary" : "text",
    mimeType: row.mime_type || "text/plain; charset=utf-8",
    sha256: row.sha256 ?? null,
    blobKey: row.blob_key ?? null,
    body: row.body,
    revision: row.revision,
    lines: row.lines,
    bytes: row.bytes,
    nextSeq: row.next_seq,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function toFileMeta(row: Omit<RawFileRow, "body" | "blob_key">): FileMetaRecord {
  return {
    tenant: row.tenant,
    namespace: row.namespace,
    entryId: row.entry_id,
    filename: row.filename,
    contentKind: row.content_kind === "binary" ? "binary" : "text",
    mimeType: row.mime_type || "text/plain; charset=utf-8",
    sha256: row.sha256 ?? null,
    revision: row.revision,
    lines: row.lines,
    bytes: row.bytes,
    nextSeq: row.next_seq,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function toSnapshot(row: RawSnapshotRow): SnapshotRecord {
  return {
    tenant: row.tenant,
    namespace: row.namespace,
    entryId: row.entry_id,
    filename: row.filename,
    revision: row.revision,
    contentKind: row.content_kind === "binary" ? "binary" : "text",
    mimeType: row.mime_type || "text/plain; charset=utf-8",
    sha256: row.sha256 ?? null,
    blobKey: row.blob_key ?? null,
    body: row.body,
    lines: row.lines,
    bytes: row.bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function toToken(row: RawTokenRow): StoredTokenRecord {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    tenant: row.tenant,
    actor: row.actor,
    scope: row.scope,
    namespaces: row.namespaces_json ? (JSON.parse(row.namespaces_json) as string[]) : null,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

function ftsKey(tenant: string, namespace: string, entryId: string, filename: string): string {
  return JSON.stringify([tenant, namespace, entryId, filename]);
}

function escapeFts5Token(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isBusyError(err: unknown): boolean {
  const msg = String(err);
  return msg.includes("SQLITE_BUSY") || msg.includes("database is locked");
}

function isUniqueTitleError(err: unknown): boolean {
  const msg = String(err);
  return msg.includes("UNIQUE constraint failed") && (msg.includes("entries.title") || msg.includes("idx_entries_unique_title"));
}

export class SqliteDriver implements StorageDriver {
  readonly kind = "sqlite" as const;
  private readonly db: DatabaseSync;
  private readonly readDb: DatabaseSync;
  private readonly dbPath: string;
  private writeChain: Promise<void> = Promise.resolve();
  private activeWriteTx = false;
  private readonly txScope = new AsyncLocalStorage<boolean>();
  private readonly isTxView: boolean = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath === ":memory:" ? ":memory:" : resolve(dbPath);
    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.readDb = this.dbPath === ":memory:" ? this.db : new DatabaseSync(this.dbPath);
  }

  private async withReader<T>(fn: (rdb: DatabaseSync) => T): Promise<T> {
    if (this.isTxView) return fn(this.db);
    if (this.readDb !== this.db) return fn(this.readDb);
    // In-memory SQLite shares a single connection (no WAL snapshot); check and run synchronously with zero await gap
    while (this.activeWriteTx) {
      if (this.txScope.getStore() === true) {
        throw new VellumError(
          "INVALID_INPUT",
          "In-memory SQLite does not support isolated root reads inside an active transaction; use the tx handle or a file-backed DB",
        );
      }
      await this.writeChain;
    }
    return fn(this.readDb);
  }

  private createTxView(): DriverOps {
    return Object.assign(Object.create(this) as SqliteDriver, { isTxView: true });
  }

  private withBusyRetry<T>(fn: () => T): T {
    const deadline = Date.now() + 15000;
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        return fn();
      } catch (err) {
        if (isBusyError(err) && Date.now() < deadline) {
          const delayMs = Math.min(80, 5 * attempt + Math.floor(Math.random() * 10));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
          continue;
        }
        throw err;
      }
    }
  }

  async init(): Promise<void> {
    this.db.exec("PRAGMA busy_timeout = 2500;");
    this.withBusyRetry(() => {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = FULL;
      `);
    });
    await this.withTransaction(async () => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS entries (
          tenant TEXT NOT NULL,
          namespace TEXT NOT NULL,
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          tags_json TEXT NOT NULL DEFAULT '[]',
          meta_json TEXT NOT NULL DEFAULT '{}',
          revision INTEGER NOT NULL DEFAULT 1,
          unique_title INTEGER NOT NULL DEFAULT 0,
          deleted_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY (tenant, namespace, id)
        );

        CREATE INDEX IF NOT EXISTS idx_entries_recency
          ON entries (tenant, namespace, archived, updated_at DESC, id DESC)
          WHERE deleted_at IS NULL;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_unique_title
          ON entries (tenant, namespace, title)
          WHERE deleted_at IS NULL AND unique_title = 1;

        CREATE TABLE IF NOT EXISTS files (
          tenant TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          filename TEXT NOT NULL,
          content_kind TEXT NOT NULL DEFAULT 'text',
          mime_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8',
          sha256 TEXT,
          blob_key TEXT,
          body TEXT NOT NULL,
          revision INTEGER NOT NULL,
          lines INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          next_seq INTEGER NOT NULL DEFAULT 1,
          deleted_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY (tenant, namespace, entry_id, filename),
          FOREIGN KEY (tenant, namespace, entry_id) REFERENCES entries (tenant, namespace, id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS snapshots (
          tenant TEXT NOT NULL,
          namespace TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          filename TEXT NOT NULL,
          revision INTEGER NOT NULL,
          content_kind TEXT NOT NULL DEFAULT 'text',
          mime_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8',
          sha256 TEXT,
          blob_key TEXT,
          body TEXT NOT NULL,
          lines INTEGER NOT NULL,
          bytes INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY (tenant, namespace, entry_id, filename, revision)
        );

        CREATE TABLE IF NOT EXISTS tokens (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          tenant TEXT NOT NULL,
          actor TEXT NOT NULL,
          scope TEXT NOT NULL,
          namespaces_json TEXT,
          label TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          expires_at TEXT,
          revoked_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_tokens_tenant ON tokens (tenant);

        CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
          k UNINDEXED,
          tenant UNINDEXED,
          namespace UNINDEXED,
          entry_id UNINDEXED,
          filename UNINDEXED,
          title,
          tags,
          body,
          tokenize='unicode61'
        );
      `);

      // Idempotent v0.1 -> v0.2 column upgrade for existing SQLite databases
      const ensureColumns = (table: "files" | "snapshots") => {
        const info = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
        const existing = new Set(info.map((c) => c.name));
        const additions: Array<[string, string]> = [
          ["content_kind", "TEXT NOT NULL DEFAULT 'text'"],
          ["mime_type", "TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'"],
          ["sha256", "TEXT"],
          ["blob_key", "TEXT"],
        ];
        for (const [col, def] of additions) {
          if (!existing.has(col)) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
          }
        }
      };
      ensureColumns("files");
      ensureColumns("snapshots");
    });
    if (this.readDb !== this.db) {
      this.withBusyRetry(() => {
        this.readDb.exec("PRAGMA busy_timeout = 2500; PRAGMA query_only = ON;");
      });
    }
  }

  async withTransaction<T>(fn: (tx: DriverOps) => Promise<T>): Promise<T> {
    if (this.txScope.getStore() === true) {
      return fn(this.createTxView());
    }

    const prev = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      this.withBusyRetry(() => this.db.exec("BEGIN IMMEDIATE;"));
      this.activeWriteTx = true;
      try {
        const result = await this.txScope.run(true, () => fn(this.createTxView()));
        this.withBusyRetry(() => this.db.exec("COMMIT;"));
        this.activeWriteTx = false;
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure if SQLite already aborted the transaction
        }
        this.activeWriteTx = false;
        throw err;
      }
    } finally {
      this.activeWriteTx = false;
      release();
    }
  }

  private upsertFtsRow(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    tokenized: TokenizedDoc,
  ): void {
    const k = ftsKey(tenant, namespace, entryId, filename);
    this.db.prepare("DELETE FROM files_fts WHERE k = ?").run(k);
    this.db
      .prepare(
        "INSERT INTO files_fts (k, tenant, namespace, entry_id, filename, title, tags, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(k, tenant, namespace, entryId, filename, tokenized.title, tokenized.tags, tokenized.body);
  }

  private deleteFtsRow(tenant: string, namespace: string, entryId: string, filename: string): void {
    this.db.prepare("DELETE FROM files_fts WHERE k = ?").run(ftsKey(tenant, namespace, entryId, filename));
  }

  private deleteFtsForEntry(tenant: string, namespace: string, entryId: string): void {
    this.db
      .prepare("DELETE FROM files_fts WHERE tenant = ? AND namespace = ? AND entry_id = ?")
      .run(tenant, namespace, entryId);
  }

  async getEntry(tenant: string, namespace: string, id: string, includeDeleted = false): Promise<EntryRecord | null> {
    return this.withReader((rdb) => {
      const sql = includeDeleted
        ? "SELECT * FROM entries WHERE tenant = ? AND namespace = ? AND id = ?"
        : "SELECT * FROM entries WHERE tenant = ? AND namespace = ? AND id = ? AND deleted_at IS NULL";
      const row = this.withBusyRetry(() => rdb.prepare(sql).get(tenant, namespace, id)) as RawEntryRow | undefined;
      return row ? toEntry(row) : null;
    });
  }

  async getEntryByTitle(tenant: string, namespace: string, title: string): Promise<EntryRecord | null> {
    return this.withReader((rdb) => {
      const row = this.withBusyRetry(() =>
        rdb
          .prepare("SELECT * FROM entries WHERE tenant = ? AND namespace = ? AND title = ? AND deleted_at IS NULL LIMIT 1")
          .get(tenant, namespace, title),
      ) as RawEntryRow | undefined;
      return row ? toEntry(row) : null;
    });
  }

  async insertEntry(entry: EntryRecord, uniqueTitle: boolean): Promise<void> {
    try {
      this.db
        .prepare(
          `INSERT INTO entries (
            tenant, namespace, id, title, archived, tags_json, meta_json, revision, unique_title,
            deleted_at, created_at, updated_at, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.tenant,
          entry.namespace,
          entry.id,
          entry.title,
          entry.archived ? 1 : 0,
          JSON.stringify(entry.tags),
          JSON.stringify(entry.meta),
          entry.revision,
          uniqueTitle ? 1 : 0,
          entry.deletedAt,
          entry.createdAt,
          entry.updatedAt,
          entry.createdBy,
          entry.updatedBy,
        );
    } catch (err) {
      if (isUniqueTitleError(err)) {
        const existing = await this.getEntryByTitle(entry.tenant, entry.namespace, entry.title);
        throw new VellumError("TITLE_CONFLICT", `Title '${entry.title}' already exists in namespace '${entry.namespace}'`, {
          ...(existing ? { existing_id: existing.id } : {}),
        });
      }
      if (String(err).includes("UNIQUE constraint failed") || String(err).includes("PRIMARY KEY")) {
        throw new VellumError("REVISION_CONFLICT", `Entry '${entry.id}' already exists`, { current_revision: 1 });
      }
      throw err;
    }
  }

  async updateEntry(
    entry: EntryRecord,
    uniqueTitle: boolean,
    reindexedFiles?: Array<{ filename: string; tokenized: TokenizedDoc }>,
  ): Promise<void> {
    try {
      this.db
        .prepare(
          `UPDATE entries
           SET title = ?, archived = ?, tags_json = ?, meta_json = ?, revision = ?, unique_title = ?,
               updated_at = ?, updated_by = ?
           WHERE tenant = ? AND namespace = ? AND id = ? AND deleted_at IS NULL`,
        )
        .run(
          entry.title,
          entry.archived ? 1 : 0,
          JSON.stringify(entry.tags),
          JSON.stringify(entry.meta),
          entry.revision,
          uniqueTitle ? 1 : 0,
          entry.updatedAt,
          entry.updatedBy,
          entry.tenant,
          entry.namespace,
          entry.id,
        );
    } catch (err) {
      if (isUniqueTitleError(err)) {
        const existing = await this.getEntryByTitle(entry.tenant, entry.namespace, entry.title);
        throw new VellumError("TITLE_CONFLICT", `Title '${entry.title}' already exists in namespace '${entry.namespace}'`, {
          ...(existing ? { existing_id: existing.id } : {}),
        });
      }
      throw err;
    }
    if (reindexedFiles) {
      for (const rf of reindexedFiles) {
        this.upsertFtsRow(entry.tenant, entry.namespace, entry.id, rf.filename, rf.tokenized);
      }
    }
  }

  async softDeleteEntry(tenant: string, namespace: string, id: string, deletedAt: string, updatedBy: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE entries SET deleted_at = ?, updated_at = ?, updated_by = ?
         WHERE tenant = ? AND namespace = ? AND id = ? AND deleted_at IS NULL`,
      )
      .run(deletedAt, deletedAt, updatedBy, tenant, namespace, id);
    this.db
      .prepare(
        `UPDATE files SET deleted_at = ?, updated_at = ?, updated_by = ?
         WHERE tenant = ? AND namespace = ? AND entry_id = ? AND deleted_at IS NULL`,
      )
      .run(deletedAt, deletedAt, updatedBy, tenant, namespace, id);
    this.deleteFtsForEntry(tenant, namespace, id);
  }

  async touchEntryActivity(tenant: string, namespace: string, id: string, updatedAt: string, updatedBy: string): Promise<void> {
    this.db
      .prepare("UPDATE entries SET updated_at = ?, updated_by = ? WHERE tenant = ? AND namespace = ? AND id = ?")
      .run(updatedAt, updatedBy, tenant, namespace, id);
  }

  async listEntries(tenant: string, namespace: string, filter: ListEntriesFilter): Promise<ListEntriesResult> {
    const limit = Math.min(500, Math.max(1, filter.limit ?? 50));
    const baseWhere: string[] = ["tenant = ?", "namespace = ?", "deleted_at IS NULL"];
    const baseParams: Array<string | number> = [tenant, namespace];

    if (filter.archived !== undefined) {
      baseWhere.push("archived = ?");
      baseParams.push(filter.archived ? 1 : 0);
    } else if (!filter.includeArchived) {
      baseWhere.push("archived = 0");
    }

    if (filter.updatedSince) {
      baseWhere.push("updated_at >= ?");
      baseParams.push(filter.updatedSince);
    }

    const normTag = filter.tag?.trim().toLowerCase();
    if (normTag) {
      baseWhere.push("EXISTS (SELECT 1 FROM json_each(entries.tags_json) WHERE value = ?)");
      baseParams.push(normTag);
    }

    let cursorState = filter.cursor ? decodeCursor(filter.cursor) : null;

    // Fast path when no metaFilter is present: exact bounded SQL LIMIT (limit + 1)
    return this.withReader((rdb) => {
      if (!filter.metaFilter) {
        const where = [...baseWhere];
        const params = [...baseParams];
        if (cursorState) {
          where.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
          params.push(cursorState.updatedAt, cursorState.updatedAt, cursorState.id);
        }
        params.push(limit + 1);
        const sql = `SELECT * FROM entries WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`;
        const rows = this.withBusyRetry(() => rdb.prepare(sql).all(...params)) as unknown as RawEntryRow[];
        const hasMore = rows.length > limit;
        const items = (hasMore ? rows.slice(0, limit) : rows).map(toEntry);
        const last = items[items.length - 1];
        return {
          items,
          nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
        };
      }

      // Bounded keyset-chunked scan when metaFilter is present (avoids unbounded memory materialization)
      const chunkSize = Math.max(limit * 2, 100);
      const matched: EntryRecord[] = [];
      while (matched.length <= limit) {
        const where = [...baseWhere];
        const params = [...baseParams];
        if (cursorState) {
          where.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
          params.push(cursorState.updatedAt, cursorState.updatedAt, cursorState.id);
        }
        params.push(chunkSize);
        const sql = `SELECT * FROM entries WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`;
        const chunk = this.withBusyRetry(() => rdb.prepare(sql).all(...params)) as unknown as RawEntryRow[];
        if (chunk.length === 0) break;

        for (const row of chunk) {
          const entry = toEntry(row);
          if (jsonbContains(entry.meta, filter.metaFilter)) {
            matched.push(entry);
            if (matched.length > limit) break;
          }
        }
        if (chunk.length < chunkSize) break;
        const lastRow = chunk[chunk.length - 1]!;
        cursorState = { updatedAt: lastRow.updated_at, id: lastRow.id };
      }

      const hasMore = matched.length > limit;
      const items = hasMore ? matched.slice(0, limit) : matched;
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
      };
    });
  }

  async getFile(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    includeDeleted = false,
  ): Promise<FileRecord | null> {
    return this.withReader((rdb) => {
      const sql = includeDeleted
        ? "SELECT * FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ?"
        : "SELECT * FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ? AND deleted_at IS NULL";
      const row = this.withBusyRetry(() => rdb.prepare(sql).get(tenant, namespace, entryId, filename)) as
        | RawFileRow
        | undefined;
      return row ? toFile(row) : null;
    });
  }

  async listFiles(
    tenant: string,
    namespace: string,
    entryId: string,
    includeDeleted = false,
    prefix?: string,
  ): Promise<FileMetaRecord[]> {
    return this.withReader((rdb) => {
      const where: string[] = ["tenant = ?", "namespace = ?", "entry_id = ?"];
      const params: Array<string | number> = [tenant, namespace, entryId];
      if (!includeDeleted) {
        where.push("deleted_at IS NULL");
      }
      if (prefix) {
        where.push("substr(filename, 1, length(?)) = ?");
        params.push(prefix, prefix);
      }
      const sql = `SELECT tenant, namespace, entry_id, filename, content_kind, mime_type, sha256, revision, lines, bytes, next_seq, deleted_at, created_at, updated_at, created_by, updated_by
         FROM files WHERE ${where.join(" AND ")} ORDER BY filename ASC`;
      const rows = this.withBusyRetry(() => rdb.prepare(sql).all(...params)) as unknown as Array<
        Omit<RawFileRow, "body" | "blob_key">
      >;
      return rows.map(toFileMeta);
    });
  }

  async listFilesWithBody(tenant: string, namespace: string, entryId: string, includeDeleted = false): Promise<FileRecord[]> {
    return this.withReader((rdb) => {
      const sql = includeDeleted
        ? "SELECT * FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? ORDER BY filename ASC"
        : "SELECT * FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? AND deleted_at IS NULL ORDER BY filename ASC";
      const rows = this.withBusyRetry(() => rdb.prepare(sql).all(tenant, namespace, entryId)) as unknown as RawFileRow[];
      return rows.map(toFile);
    });
  }

  async upsertFileAndSnapshot(params: UpsertFileParams): Promise<void> {
    const { file, snapshot, tokenized, updateEntryActivity } = params;
    // Insert immutable snapshot FIRST so intra-transaction concurrent CAS races fail before mutating `files` or FTS
    try {
      this.db
        .prepare(
          `INSERT INTO snapshots (
            tenant, namespace, entry_id, filename, revision, content_kind, mime_type, sha256, blob_key, body, lines, bytes,
            created_at, updated_at, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snapshot.tenant,
          snapshot.namespace,
          snapshot.entryId,
          snapshot.filename,
          snapshot.revision,
          snapshot.contentKind,
          snapshot.mimeType,
          snapshot.sha256,
          snapshot.blobKey,
          snapshot.body,
          snapshot.lines,
          snapshot.bytes,
          snapshot.createdAt,
          snapshot.updatedAt,
          snapshot.createdBy,
          snapshot.updatedBy,
        );
    } catch (err) {
      if (String(err).includes("UNIQUE constraint failed") || String(err).includes("PRIMARY KEY")) {
        throw new VellumError(
          "REVISION_CONFLICT",
          `File '${file.filename}' revision ${snapshot.revision} already committed concurrently`,
          { current_revision: snapshot.revision },
        );
      }
      throw err;
    }

    this.db
      .prepare(
        `INSERT INTO files (
          tenant, namespace, entry_id, filename, content_kind, mime_type, sha256, blob_key, body, revision, lines, bytes, next_seq, deleted_at,
          created_at, updated_at, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
        ON CONFLICT (tenant, namespace, entry_id, filename) DO UPDATE SET
          content_kind = excluded.content_kind,
          mime_type = excluded.mime_type,
          sha256 = excluded.sha256,
          blob_key = excluded.blob_key,
          body = excluded.body,
          revision = excluded.revision,
          lines = excluded.lines,
          bytes = excluded.bytes,
          next_seq = excluded.next_seq,
          deleted_at = NULL,
          created_at = excluded.created_at,
          created_by = excluded.created_by,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by`,
      )
      .run(
        file.tenant,
        file.namespace,
        file.entryId,
        file.filename,
        file.contentKind,
        file.mimeType,
        file.sha256,
        file.blobKey,
        file.body,
        file.revision,
        file.lines,
        file.bytes,
        file.nextSeq,
        file.createdAt,
        file.updatedAt,
        file.createdBy,
        file.updatedBy,
      );

    this.upsertFtsRow(file.tenant, file.namespace, file.entryId, file.filename, tokenized);

    if (updateEntryActivity) {
      await this.touchEntryActivity(
        file.tenant,
        file.namespace,
        file.entryId,
        updateEntryActivity.updatedAt,
        updateEntryActivity.updatedBy,
      );
    }
  }

  async softDeleteFile(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    deletedAt: string,
    updatedBy: string,
    updateEntryActivity?: { updatedAt: string; updatedBy: string },
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE files SET deleted_at = ?, updated_at = ?, updated_by = ?
         WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ? AND deleted_at IS NULL`,
      )
      .run(deletedAt, deletedAt, updatedBy, tenant, namespace, entryId, filename);
    this.deleteFtsRow(tenant, namespace, entryId, filename);
    if (updateEntryActivity) {
      await this.touchEntryActivity(tenant, namespace, entryId, updateEntryActivity.updatedAt, updateEntryActivity.updatedBy);
    }
  }

  async getSnapshot(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    revision: number,
  ): Promise<SnapshotRecord | null> {
    return this.withReader((rdb) => {
      const row = this.withBusyRetry(() =>
        rdb
          .prepare(
            `SELECT * FROM snapshots
             WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ? AND revision = ?`,
          )
          .get(tenant, namespace, entryId, filename, revision),
      ) as RawSnapshotRow | undefined;
      return row ? toSnapshot(row) : null;
    });
  }

  async listSnapshots(tenant: string, namespace: string, entryId: string, filename: string): Promise<SnapshotMetaRecord[]> {
    return this.withReader((rdb) => {
      const rows = this.withBusyRetry(() =>
        rdb
          .prepare(
            `SELECT entry_id, namespace, filename, content_kind, mime_type, sha256, revision, lines, bytes, created_at, updated_at, created_by, updated_by
             FROM snapshots
             WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ?
             ORDER BY revision DESC`,
          )
          .all(tenant, namespace, entryId, filename),
      ) as unknown as Array<Omit<RawSnapshotRow, "tenant" | "body" | "blob_key">>;
      return rows.map((r) => ({
        entryId: r.entry_id,
        namespace: r.namespace,
        filename: r.filename,
        contentKind: r.content_kind === "binary" ? "binary" : "text",
        mimeType: r.mime_type || "text/plain; charset=utf-8",
        sha256: r.sha256 ?? null,
        revision: r.revision,
        lines: r.lines,
        bytes: r.bytes,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        createdBy: r.created_by,
        updatedBy: r.updated_by,
      }));
    });
  }

  async searchFiles(params: SearchFilesParams): Promise<SearchHit[]> {
    const q = params.query.trim();
    if (!q) return [];
    if (params.namespaces !== null && params.namespaces.length === 0) return [];
    const limit = Math.min(200, Math.max(1, params.limit));
    const normTag = params.tag?.trim().toLowerCase();

    return this.withReader((rdb) => {
      if (!params.degraded && params.tokens.length > 0) {
        const ftsMatch = params.tokens.map(escapeFts5Token).join(" AND ");
        const where: string[] = [
          "files_fts MATCH ?",
          "f.tenant = files_fts.tenant",
          "f.namespace = files_fts.namespace",
          "f.entry_id = files_fts.entry_id",
          "f.filename = files_fts.filename",
          "e.tenant = f.tenant",
          "e.namespace = f.namespace",
          "e.id = f.entry_id",
          "f.deleted_at IS NULL",
          "e.deleted_at IS NULL",
        ];
        const sqlParams: Array<string | number> = [ftsMatch];

        // Explicit tenant filter (covered by mutation check)
        where.push("f.tenant = ?");
        sqlParams.push(params.tenant);

        if (params.namespaces && params.namespaces.length > 0) {
          where.push(`f.namespace IN (${params.namespaces.map(() => "?").join(",")})`);
          sqlParams.push(...params.namespaces);
        }
        if (params.entryId) {
          where.push("f.entry_id = ?");
          sqlParams.push(params.entryId);
        }
        if (!params.includeArchived) {
          where.push("e.archived = 0");
        }

        const sql = `
          SELECT f.namespace, f.entry_id, e.title, e.tags_json, e.meta_json,
                 f.filename, f.content_kind, f.body, f.revision, f.lines, f.bytes,
                 bm25(files_fts, 0, 0, 0, 0, 0, 6.0, 2.0, 1.0) AS rank_score
          FROM files_fts
          JOIN files f ON f.tenant = files_fts.tenant AND f.namespace = files_fts.namespace AND f.entry_id = files_fts.entry_id AND f.filename = files_fts.filename
          JOIN entries e ON e.tenant = f.tenant AND e.namespace = f.namespace AND e.id = f.entry_id
          WHERE files_fts MATCH ?
            AND f.tenant = ?
            AND f.deleted_at IS NULL
            AND e.deleted_at IS NULL
            ${params.namespaces && params.namespaces.length > 0 ? `AND f.namespace IN (${params.namespaces.map(() => "?").join(",")})` : ""}
            ${params.entryId ? "AND f.entry_id = ?" : ""}
            ${!params.includeArchived ? "AND e.archived = 0" : ""}
          LIMIT 500
        `;
        const queryParams: Array<string | number> = [ftsMatch, params.tenant];
        if (params.namespaces && params.namespaces.length > 0) queryParams.push(...params.namespaces);
        if (params.entryId) queryParams.push(params.entryId);

        const rows = this.withBusyRetry(() => rdb.prepare(sql).all(...queryParams)) as unknown as Array<{
          namespace: string;
          entry_id: string;
          title: string;
          tags_json: string;
          meta_json: string;
          filename: string;
          content_kind: "text" | "binary";
          body: string;
          revision: number;
          lines: number;
          bytes: number;
          rank_score: number;
        }>;

        const hits: SearchHit[] = [];
        for (const row of rows) {
          if (normTag) {
            const tags = JSON.parse(row.tags_json) as string[];
            if (!tags.includes(normTag)) continue;
          }
          if (params.metaFilter) {
            const meta = JSON.parse(row.meta_json) as Record<string, unknown>;
            if (!jsonbContains(meta, params.metaFilter)) continue;
          }
          const boost = computeTitleBoost(row.title, q, params.tokens);
          // bm25 is negative (more negative = better); invert to positive score + title boost
          const score = Math.max(0, -Number(row.rank_score || 0)) + boost;
          const loc = row.content_kind === "binary" ? { line: 0, snippet: row.filename } : locateHitLine(row.body, q, params.tokens);
          hits.push({
            namespace: row.namespace,
            entryId: row.entry_id,
            title: row.title,
            filename: row.filename,
            line: loc.line,
            snippet: loc.snippet,
            score,
            fileRevision: row.revision,
            lines: row.lines,
            bytes: row.bytes,
          });
        }
        hits.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId) || a.filename.localeCompare(b.filename));
        return hits.slice(0, limit);
      }

      // Substring fallback (used when degraded or query contains only punctuation like "+++")
      const lowerQ = q.toLowerCase();
      const sql = `
        SELECT f.namespace, f.entry_id, e.title, e.tags_json, e.meta_json,
               f.filename, f.content_kind, f.body, f.revision, f.lines, f.bytes
        FROM files f
        JOIN entries e ON e.tenant = f.tenant AND e.namespace = f.namespace AND e.id = f.entry_id
        WHERE f.deleted_at IS NULL
          AND e.deleted_at IS NULL
          AND f.tenant = ?
          ${params.namespaces && params.namespaces.length > 0 ? `AND f.namespace IN (${params.namespaces.map(() => "?").join(",")})` : ""}
          ${params.entryId ? "AND f.entry_id = ?" : ""}
          ${!params.includeArchived ? "AND e.archived = 0" : ""}
      `;
      const queryParams: Array<string | number> = [params.tenant];
      if (params.namespaces && params.namespaces.length > 0) queryParams.push(...params.namespaces);
      if (params.entryId) queryParams.push(params.entryId);

      const rows = this.withBusyRetry(() => rdb.prepare(sql).all(...queryParams)) as unknown as Array<{
        namespace: string;
        entry_id: string;
        title: string;
        tags_json: string;
        meta_json: string;
        filename: string;
        content_kind: "text" | "binary";
        body: string;
        revision: number;
        lines: number;
        bytes: number;
      }>;

      const hits: SearchHit[] = [];
      for (const row of rows) {
        const tags = JSON.parse(row.tags_json) as string[];
        if (normTag && !tags.includes(normTag)) continue;
        if (params.metaFilter && !jsonbContains(JSON.parse(row.meta_json), params.metaFilter)) continue;

        const bodyPart = row.content_kind === "binary" ? row.filename : row.body;
        const haystack = `${row.title}\n${tags.join(" ")}\n${bodyPart}`.toLowerCase();
        if (!haystack.includes(lowerQ)) continue;

        const boost = computeTitleBoost(row.title, q, params.tokens);
        const loc = row.content_kind === "binary" ? { line: 0, snippet: row.filename } : locateHitLine(row.body, q, params.tokens);
        hits.push({
          namespace: row.namespace,
          entryId: row.entry_id,
          title: row.title,
          filename: row.filename,
          line: loc.line,
          snippet: loc.snippet,
          score: 1 + boost,
          fileRevision: row.revision,
          lines: row.lines,
          bytes: row.bytes,
        });
      }
      hits.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId) || a.filename.localeCompare(b.filename));
      return hits.slice(0, limit);
    });
  }

  async rebuildSearchIndex(
    tokenize: (fields: { title: string; tags: string[]; body: string }) => TokenizedDoc,
  ): Promise<number> {
    return this.withTransaction(async () => {
      this.db.exec("DELETE FROM files_fts;");
      const rows = this.db
        .prepare(
          `SELECT f.tenant, f.namespace, f.entry_id, f.filename, f.content_kind, f.body, e.title, e.tags_json
           FROM files f
           JOIN entries e ON e.tenant = f.tenant AND e.namespace = f.namespace AND e.id = f.entry_id
           WHERE f.deleted_at IS NULL AND e.deleted_at IS NULL`,
        )
        .all() as unknown as Array<{
        tenant: string;
        namespace: string;
        entry_id: string;
        filename: string;
        content_kind: "text" | "binary";
        body: string;
        title: string;
        tags_json: string;
      }>;
      for (const r of rows) {
        const tok = tokenize({
          title: r.title,
          tags: JSON.parse(r.tags_json) as string[],
          body: r.content_kind === "binary" ? r.filename : r.body,
        });
        this.upsertFtsRow(r.tenant, r.namespace, r.entry_id, r.filename, tok);
      }
      return rows.length;
    });
  }

  async insertToken(rec: StoredTokenRecord): Promise<void> {
    await this.withTransaction(async () => {
      this.db
        .prepare(
          `INSERT INTO tokens (id, token_hash, tenant, actor, scope, namespaces_json, label, created_at, expires_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.tokenHash,
          rec.tenant,
          rec.actor,
          rec.scope,
          rec.namespaces ? JSON.stringify(rec.namespaces) : null,
          rec.label,
          rec.createdAt,
          rec.expiresAt,
          rec.revokedAt,
        );
    });
  }

  async findTokenByHash(tokenHash: string): Promise<StoredTokenRecord | null> {
    return this.withReader((rdb) => {
      const row = this.withBusyRetry(() =>
        rdb.prepare("SELECT * FROM tokens WHERE token_hash = ?").get(tokenHash),
      ) as RawTokenRow | undefined;
      return row ? toToken(row) : null;
    });
  }

  async revokeToken(id: string, revokedAt: string): Promise<boolean> {
    return this.withTransaction(async () => {
      const res = this.db
        .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(revokedAt, id);
      return Number(res.changes) > 0;
    });
  }

  async listTokens(filter?: { tenant?: string; actor?: string }): Promise<TokenSummary[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter?.tenant) {
      where.push("tenant = ?");
      params.push(filter.tenant);
    }
    if (filter?.actor) {
      where.push("actor = ?");
      params.push(filter.actor);
    }
    return this.withReader((rdb) => {
      const sql = `SELECT id, tenant, actor, scope, namespaces_json, label, created_at, expires_at, revoked_at
                   FROM tokens ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`;
      const rows = this.withBusyRetry(() => rdb.prepare(sql).all(...params)) as unknown as Array<
        Omit<RawTokenRow, "token_hash">
      >;
      return rows.map((r) => ({
        id: r.id,
        tenant: r.tenant,
        actor: r.actor,
        scope: r.scope,
        namespaces: r.namespaces_json ? (JSON.parse(r.namespaces_json) as string[]) : null,
        label: r.label,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        revokedAt: r.revoked_at,
      }));
    });
  }

  async listReferencedBlobKeys(filter?: { tenant?: string }): Promise<Set<string>> {
    const sql = filter?.tenant
      ? `SELECT DISTINCT blob_key FROM files WHERE blob_key IS NOT NULL AND tenant = ?
         UNION
         SELECT DISTINCT blob_key FROM snapshots WHERE blob_key IS NOT NULL AND tenant = ?`
      : `SELECT DISTINCT blob_key FROM files WHERE blob_key IS NOT NULL
         UNION
         SELECT DISTINCT blob_key FROM snapshots WHERE blob_key IS NOT NULL`;
    return this.withReader((rdb) => {
      const keys = new Set<string>();
      const params = filter?.tenant ? [filter.tenant, filter.tenant] : [];
      const rows = this.withBusyRetry(() => rdb.prepare(sql).all(...params)) as unknown as Array<{ blob_key: string }>;
      for (const r of rows) {
        if (r.blob_key) keys.add(r.blob_key);
      }
      return keys;
    });
  }

  async *exportRows(filter?: { tenant?: string; namespace?: string; includeTokens?: boolean }): AsyncIterable<ExportRow> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter?.tenant) {
      where.push("tenant = ?");
      params.push(filter.tenant);
    }
    if (filter?.namespace) {
      where.push("namespace = ?");
      params.push(filter.namespace);
    }

    // Hold a consistent committed WAL read snapshot on a dedicated connection for file-backed DBs
    // so paused export iterators NEVER pin `readDb` to a stale snapshot (preserves INV-6 fresh reads).
    const isFileBacked = this.readDb !== this.db;
    let releaseRead: () => void = () => {};
    let exportConn: DatabaseSync;
    let dedicatedConn = false;
    if (isFileBacked) {
      exportConn = new DatabaseSync(this.dbPath);
      dedicatedConn = true;
    } else {
      if (this.activeWriteTx && this.txScope.getStore() === true) {
        throw new VellumError(
          "INVALID_INPUT",
          "In-memory SQLite does not support isolated root reads inside an active transaction; use the tx handle or a file-backed DB",
        );
      }
      const prev = this.writeChain;
      this.writeChain = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      await prev;
      exportConn = this.readDb;
    }
    try {
      if (dedicatedConn) {
        exportConn.exec("PRAGMA busy_timeout = 2500;");
        exportConn.exec("PRAGMA query_only = ON;");
      }
      this.withBusyRetry(() => exportConn.exec("BEGIN DEFERRED;"));
      const entryRows = this.withBusyRetry(() =>
        exportConn
          .prepare(`SELECT * FROM entries ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY tenant, namespace, id`)
          .all(...params),
      ) as unknown as RawEntryRow[];

      for (const er of entryRows) {
        const e = toEntry(er);
        const fRows = this.withBusyRetry(() =>
          exportConn
            .prepare("SELECT * FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? ORDER BY filename")
            .all(e.tenant, e.namespace, e.id),
        ) as unknown as RawFileRow[];

        const files: ExportFileRow[] = fRows.map((fr) => {
          const sRows = this.withBusyRetry(() =>
            exportConn
              .prepare(
                `SELECT * FROM snapshots
                 WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ?
                 ORDER BY revision ASC`,
              )
              .all(e.tenant, e.namespace, e.id, fr.filename),
          ) as unknown as RawSnapshotRow[];
          const snapshots: ExportSnapshotRow[] = sRows.map((sr) => ({
            revision: sr.revision,
            contentKind: sr.content_kind === "binary" ? "binary" : "text",
            mimeType: sr.mime_type || "text/plain; charset=utf-8",
            sha256: sr.sha256 ?? null,
            blobKey: sr.blob_key ?? null,
            body: sr.body,
            lines: sr.lines,
            bytes: sr.bytes,
            createdAt: sr.created_at,
            updatedAt: sr.updated_at,
            createdBy: sr.created_by,
            updatedBy: sr.updated_by,
          }));
          return {
            filename: fr.filename,
            contentKind: fr.content_kind === "binary" ? "binary" : "text",
            mimeType: fr.mime_type || "text/plain; charset=utf-8",
            sha256: fr.sha256 ?? null,
            blobKey: fr.blob_key ?? null,
            body: fr.body,
            revision: fr.revision,
            lines: fr.lines,
            bytes: fr.bytes,
            nextSeq: fr.next_seq,
            deletedAt: fr.deleted_at,
            createdAt: fr.created_at,
            updatedAt: fr.updated_at,
            createdBy: fr.created_by,
            updatedBy: fr.updated_by,
            snapshots,
          };
        });

        const row: ExportEntryRow = {
          kind: "entry",
          tenant: e.tenant,
          namespace: e.namespace,
          id: e.id,
          title: e.title,
          archived: e.archived,
          tags: e.tags,
          meta: e.meta,
          revision: e.revision,
          deletedAt: e.deletedAt,
          createdAt: e.createdAt,
          updatedAt: e.updatedAt,
          createdBy: e.createdBy,
          updatedBy: e.updatedBy,
          files,
        };
        yield row;
      }

      if (filter?.includeTokens) {
        const tWhere = filter.tenant ? "WHERE tenant = ?" : "";
        const tParams = filter.tenant ? [filter.tenant] : [];
        const tRows = this.withBusyRetry(() =>
          exportConn.prepare(`SELECT * FROM tokens ${tWhere} ORDER BY id`).all(...tParams),
        ) as unknown as RawTokenRow[];
        for (const tr of tRows) {
          const row: ExportTokenRow = {
            kind: "token",
            id: tr.id,
            tokenHash: tr.token_hash,
            tenant: tr.tenant,
            actor: tr.actor,
            scope: tr.scope,
            namespaces: tr.namespaces_json ? (JSON.parse(tr.namespaces_json) as string[]) : null,
            label: tr.label,
            createdAt: tr.created_at,
            expiresAt: tr.expires_at,
            revokedAt: tr.revoked_at,
          };
          yield row;
        }
      }
    } finally {
      try {
        exportConn.exec("ROLLBACK;");
      } catch {
        // Ignore if already ended
      }
      if (dedicatedConn) {
        try {
          exportConn.close();
        } catch {
          // Ignore close failure
        }
      }
      releaseRead();
    }
  }

  async importRows(
    rows: AsyncIterable<ExportRow> | Iterable<ExportRow>,
    opts: ImportOptions,
    resolveUniqueTitle: (namespace: string) => boolean,
    tokenize: (fields: { title: string; tags: string[]; body: string }) => TokenizedDoc,
  ): Promise<ImportReport> {
    const dryRun = Boolean(opts.dryRun);
    const skipExisting = Boolean(opts.skipExisting);

    const report: ImportReport = {
      dryRun,
      entriesImported: 0,
      entriesSkipped: 0,
      filesImported: 0,
      snapshotsImported: 0,
      tokensImported: 0,
      tokensSkipped: 0,
    };

    if (dryRun) {
      for await (const row of rows) {
        if (row.kind === "entry") {
          const exists = await this.getEntry(row.tenant, row.namespace, row.id, true);
          if (exists && skipExisting) {
            report.entriesSkipped += 1;
          } else {
            report.entriesImported += 1;
            report.filesImported += row.files.length;
            for (const f of row.files) report.snapshotsImported += f.snapshots.length;
          }
        } else {
          const exists = await this.findTokenByHash(row.tokenHash);
          if (exists && skipExisting) report.tokensSkipped += 1;
          else report.tokensImported += 1;
        }
      }
      return report;
    }

    // Stream directly inside a single atomic transaction (O(1) memory overhead)
    await this.withTransaction(async (tx) => {
      for await (const row of rows) {
        if (row.kind === "entry") {
          const exists = await tx.getEntry(row.tenant, row.namespace, row.id, true);
          if (exists) {
            if (skipExisting) {
              report.entriesSkipped += 1;
              continue;
            }
            throw new VellumError("REVISION_CONFLICT", `Entry '${row.tenant}/${row.namespace}/${row.id}' already exists`);
          }
          await tx.insertEntry(
            {
              tenant: row.tenant,
              namespace: row.namespace,
              id: row.id,
              title: row.title,
              archived: row.archived,
              tags: row.tags,
              meta: row.meta,
              revision: row.revision,
              deletedAt: row.deletedAt,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
              createdBy: row.createdBy,
              updatedBy: row.updatedBy,
            },
            resolveUniqueTitle(row.namespace),
          );
          report.entriesImported += 1;

          for (const f of row.files) {
            const fKind = f.contentKind ?? "text";
            const fMime = f.mimeType ?? (fKind === "binary" ? "application/octet-stream" : "text/plain; charset=utf-8");
            this.db
              .prepare(
                `INSERT INTO files (
                  tenant, namespace, entry_id, filename, content_kind, mime_type, sha256, blob_key, body, revision, lines, bytes, next_seq, deleted_at,
                  created_at, updated_at, created_by, updated_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                row.tenant,
                row.namespace,
                row.id,
                f.filename,
                fKind,
                fMime,
                f.sha256 ?? null,
                f.blobKey ?? null,
                f.body,
                f.revision,
                f.lines,
                f.bytes,
                f.nextSeq,
                f.deletedAt,
                f.createdAt,
                f.updatedAt,
                f.createdBy,
                f.updatedBy,
              );
            report.filesImported += 1;

            if (!row.deletedAt && !f.deletedAt) {
              const tok = tokenize({
                title: row.title,
                tags: row.tags,
                body: fKind === "binary" ? f.filename : f.body,
              });
              this.upsertFtsRow(row.tenant, row.namespace, row.id, f.filename, tok);
            }

            for (const s of f.snapshots) {
              const sKind = s.contentKind ?? fKind;
              const sMime = s.mimeType ?? (sKind === "binary" ? "application/octet-stream" : "text/plain; charset=utf-8");
              this.db
                .prepare(
                  `INSERT INTO snapshots (
                    tenant, namespace, entry_id, filename, revision, content_kind, mime_type, sha256, blob_key, body, lines, bytes,
                    created_at, updated_at, created_by, updated_by
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  row.tenant,
                  row.namespace,
                  row.id,
                  f.filename,
                  s.revision,
                  sKind,
                  sMime,
                  s.sha256 ?? null,
                  s.blobKey ?? null,
                  s.body,
                  s.lines,
                  s.bytes,
                  s.createdAt,
                  s.updatedAt,
                  s.createdBy,
                  s.updatedBy,
                );
              report.snapshotsImported += 1;
            }
          }
        } else {
          const exists = this.db.prepare("SELECT id FROM tokens WHERE token_hash = ?").get(row.tokenHash);
          if (exists) {
            if (skipExisting) {
              report.tokensSkipped += 1;
              continue;
            }
            throw new VellumError("REVISION_CONFLICT", `Token '${row.id}' already exists`);
          }
          this.db
            .prepare(
              `INSERT INTO tokens (id, token_hash, tenant, actor, scope, namespaces_json, label, created_at, expires_at, revoked_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              row.id,
              row.tokenHash,
              row.tenant,
              row.actor,
              row.scope,
              row.namespaces ? JSON.stringify(row.namespaces) : null,
              row.label,
              row.createdAt,
              row.expiresAt,
              row.revokedAt,
            );
          report.tokensImported += 1;
        }
      }
    });

    return report;
  }

  async computeDigests(filter?: { tenant?: string; namespace?: string }): Promise<VerifyDigestReport> {
    const where: string[] = [];
    const params: string[] = [];
    if (filter?.tenant) {
      where.push("tenant = ?");
      params.push(filter.tenant);
    }
    if (filter?.namespace) {
      where.push("namespace = ?");
      params.push(filter.namespace);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";

    return this.withReader((rdb) => {
      const entryCount = (
        this.withBusyRetry(() => rdb.prepare(`SELECT COUNT(*) AS c FROM entries ${clause}`).get(...params)) as { c: number }
      ).c;

      const fRows = this.withBusyRetry(() =>
        rdb
          .prepare(`SELECT tenant, namespace, entry_id, filename, content_kind, sha256, body, revision, deleted_at, next_seq FROM files ${clause} ORDER BY tenant, namespace, entry_id, filename`)
          .all(...params),
      ) as unknown as Array<{
        tenant: string;
        namespace: string;
        entry_id: string;
        filename: string;
        content_kind: "text" | "binary";
        sha256: string | null;
        body: string;
        revision: number;
        deleted_at: string | null;
        next_seq: number;
      }>;

      const fileDigests: VerifyDigestReport["fileDigests"] = {};
      for (const f of fRows) {
        const k = formatDigestKey(f.tenant, f.namespace, f.entry_id, f.filename);
        fileDigests[k] = {
          revision: f.revision,
          deleted: f.deleted_at !== null,
          sha256: f.content_kind === "binary" ? (f.sha256 ?? sha256("")) : sha256(f.body),
          nextSeq: f.next_seq,
        };
      }

      const sRows = this.withBusyRetry(() =>
        rdb
          .prepare(`SELECT tenant, namespace, entry_id, filename, revision, content_kind, sha256, body FROM snapshots ${clause} ORDER BY tenant, namespace, entry_id, filename, revision`)
          .all(...params),
      ) as unknown as Array<{
        tenant: string;
        namespace: string;
        entry_id: string;
        filename: string;
        revision: number;
        content_kind: "text" | "binary";
        sha256: string | null;
        body: string;
      }>;

      const snapshotDigests: Record<string, string> = {};
      for (const s of sRows) {
        snapshotDigests[`${formatDigestKey(s.tenant, s.namespace, s.entry_id, s.filename)}@${s.revision}`] =
          s.content_kind === "binary" ? (s.sha256 ?? sha256("")) : sha256(s.body);
      }

      return {
        entries: Number(entryCount),
        files: fRows.length,
        snapshots: sRows.length,
        fileDigests,
        snapshotDigests,
      };
    });
  }

  async close(): Promise<void> {
    await this.writeChain;
    if (this.readDb !== this.db) {
      this.readDb.close();
    }
    this.db.close();
  }
}
