import { createHash } from "node:crypto";
import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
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
import { decodeCursor, encodeCursor, formatDigestKey, validatePgSchema } from "../validation.js";
import type {
  DriverOps,
  SearchFilesParams,
  StorageDriver,
  StoredTokenRecord,
  UpsertFileParams,
} from "./interface.js";

interface PgEntryRow {
  tenant: string;
  namespace: string;
  id: string;
  title: string;
  archived: boolean;
  tags: string[];
  meta: Record<string, unknown>;
  revision: number;
  unique_title: boolean;
  deleted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  created_by: string;
  updated_by: string;
}

interface PgFileRow {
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
  deleted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  created_by: string;
  updated_by: string;
}

interface PgSnapshotRow {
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
  created_at: Date | string;
  updated_at: Date | string;
  created_by: string;
  updated_by: string;
}

interface PgTokenRow {
  id: string;
  token_hash: string;
  tenant: string;
  actor: string;
  scope: "read" | "write";
  namespaces: string[] | null;
  label: string;
  created_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function toIsoNullable(v: Date | string | null): string | null {
  return v === null ? null : toIso(v);
}

function toEntry(r: PgEntryRow): EntryRecord {
  return {
    tenant: r.tenant,
    namespace: r.namespace,
    id: r.id,
    title: r.title,
    archived: Boolean(r.archived),
    tags: Array.isArray(r.tags) ? r.tags : [],
    meta: r.meta && typeof r.meta === "object" ? r.meta : {},
    revision: Number(r.revision),
    deletedAt: toIsoNullable(r.deleted_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    createdBy: r.created_by,
    updatedBy: r.updated_by,
  };
}

function toFile(r: PgFileRow): FileRecord {
  return {
    tenant: r.tenant,
    namespace: r.namespace,
    entryId: r.entry_id,
    filename: r.filename,
    contentKind: r.content_kind === "binary" ? "binary" : "text",
    mimeType: r.mime_type || "text/plain; charset=utf-8",
    sha256: r.sha256 ?? null,
    blobKey: r.blob_key ?? null,
    body: r.body,
    revision: Number(r.revision),
    lines: Number(r.lines),
    bytes: Number(r.bytes),
    nextSeq: Number(r.next_seq),
    deletedAt: toIsoNullable(r.deleted_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    createdBy: r.created_by,
    updatedBy: r.updated_by,
  };
}

function toFileMeta(r: Omit<PgFileRow, "body" | "blob_key">): FileMetaRecord {
  return {
    tenant: r.tenant,
    namespace: r.namespace,
    entryId: r.entry_id,
    filename: r.filename,
    contentKind: r.content_kind === "binary" ? "binary" : "text",
    mimeType: r.mime_type || "text/plain; charset=utf-8",
    sha256: r.sha256 ?? null,
    revision: Number(r.revision),
    lines: Number(r.lines),
    bytes: Number(r.bytes),
    nextSeq: Number(r.next_seq),
    deletedAt: toIsoNullable(r.deleted_at),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    createdBy: r.created_by,
    updatedBy: r.updated_by,
  };
}

function toSnapshot(r: PgSnapshotRow): SnapshotRecord {
  return {
    tenant: r.tenant,
    namespace: r.namespace,
    entryId: r.entry_id,
    filename: r.filename,
    revision: Number(r.revision),
    contentKind: r.content_kind === "binary" ? "binary" : "text",
    mimeType: r.mime_type || "text/plain; charset=utf-8",
    sha256: r.sha256 ?? null,
    blobKey: r.blob_key ?? null,
    body: r.body,
    lines: Number(r.lines),
    bytes: Number(r.bytes),
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
    createdBy: r.created_by,
    updatedBy: r.updated_by,
  };
}

function toToken(r: PgTokenRow): StoredTokenRecord {
  return {
    id: r.id,
    tokenHash: r.token_hash,
    tenant: r.tenant,
    actor: r.actor,
    scope: r.scope,
    namespaces: r.namespaces,
    label: r.label,
    createdAt: toIso(r.created_at),
    expiresAt: toIsoNullable(r.expires_at),
    revokedAt: toIsoNullable(r.revoked_at),
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * PostgreSQL's `tsvector` enforces a hard 1 MiB (1,048,575 byte) payload limit (including lexeme
 * strings and position arrays) and drops single lexemes > 2047 bytes. Cap tokenized text safely
 * below the threshold while preserving the full unmodified body in `files.body` and `snapshots.body`.
 */
function capForTsVector(text: string, maxBytes = 384 * 1024): string {
  if (!text) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString("utf8");
  const lastSpace = sliced.lastIndexOf(" ");
  return lastSpace > 0 ? sliced.slice(0, lastSpace) : sliced;
}

function isPgUniqueViolation(err: unknown): { code?: string; constraint?: string } | null {
  if (typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "23505") {
    return err as { code?: string; constraint?: string };
  }
  return null;
}

class PgOps implements DriverOps {
  constructor(
    private readonly q: <R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => Promise<QueryResult<R>>,
    private readonly schema: string,
    private readonly forUpdate: boolean,
  ) {}

  private t(table: string): string {
    return `"${this.schema}"."${table}"`;
  }

  async getEntry(tenant: string, namespace: string, id: string, includeDeleted = false): Promise<EntryRecord | null> {
    const lock = this.forUpdate ? " FOR UPDATE" : "";
    const sql = includeDeleted
      ? `SELECT * FROM ${this.t("entries")} WHERE tenant = $1 AND namespace = $2 AND id = $3${lock}`
      : `SELECT * FROM ${this.t("entries")} WHERE tenant = $1 AND namespace = $2 AND id = $3 AND deleted_at IS NULL${lock}`;
    const res = await this.q<PgEntryRow>(sql, [tenant, namespace, id]);
    const row = res.rows[0];
    return row ? toEntry(row) : null;
  }

  async getEntryByTitle(tenant: string, namespace: string, title: string): Promise<EntryRecord | null> {
    const res = await this.q<PgEntryRow>(
      `SELECT * FROM ${this.t("entries")} WHERE tenant = $1 AND namespace = $2 AND title = $3 AND deleted_at IS NULL LIMIT 1`,
      [tenant, namespace, title],
    );
    const row = res.rows[0];
    return row ? toEntry(row) : null;
  }

  async insertEntry(entry: EntryRecord, uniqueTitle: boolean): Promise<void> {
    if (this.forUpdate) await this.q("SAVEPOINT vellum_insert_entry");
    try {
      await this.q(
        `INSERT INTO ${this.t("entries")} (
          tenant, namespace, id, title, archived, tags, meta, revision, unique_title,
          deleted_at, created_at, updated_at, created_by, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)`,
        [
          entry.tenant,
          entry.namespace,
          entry.id,
          entry.title,
          entry.archived,
          entry.tags,
          JSON.stringify(entry.meta),
          entry.revision,
          uniqueTitle,
          entry.deletedAt,
          entry.createdAt,
          entry.updatedAt,
          entry.createdBy,
          entry.updatedBy,
        ],
      );
      if (this.forUpdate) await this.q("RELEASE SAVEPOINT vellum_insert_entry");
    } catch (err) {
      if (this.forUpdate) await this.q("ROLLBACK TO SAVEPOINT vellum_insert_entry");
      const uv = isPgUniqueViolation(err);
      if (uv) {
        if (uv.constraint === "idx_entries_unique_title") {
          const existing = await this.getEntryByTitle(entry.tenant, entry.namespace, entry.title);
          throw new VellumError(
            "TITLE_CONFLICT",
            `Title '${entry.title}' already exists in namespace '${entry.namespace}'`,
            { ...(existing ? { existing_id: existing.id } : {}) },
          );
        }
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
    if (this.forUpdate) await this.q("SAVEPOINT vellum_update_entry");
    try {
      await this.q(
        `UPDATE ${this.t("entries")}
         SET title = $1, archived = $2, tags = $3, meta = $4::jsonb, revision = $5, unique_title = $6,
             updated_at = $7, updated_by = $8
         WHERE tenant = $9 AND namespace = $10 AND id = $11 AND deleted_at IS NULL`,
        [
          entry.title,
          entry.archived,
          entry.tags,
          JSON.stringify(entry.meta),
          entry.revision,
          uniqueTitle,
          entry.updatedAt,
          entry.updatedBy,
          entry.tenant,
          entry.namespace,
          entry.id,
        ],
      );
      if (this.forUpdate) await this.q("RELEASE SAVEPOINT vellum_update_entry");
    } catch (err) {
      if (this.forUpdate) await this.q("ROLLBACK TO SAVEPOINT vellum_update_entry");
      const uv = isPgUniqueViolation(err);
      if (uv && uv.constraint === "idx_entries_unique_title") {
        const existing = await this.getEntryByTitle(entry.tenant, entry.namespace, entry.title);
        throw new VellumError(
          "TITLE_CONFLICT",
          `Title '${entry.title}' already exists in namespace '${entry.namespace}'`,
          { ...(existing ? { existing_id: existing.id } : {}) },
        );
      }
      throw err;
    }

    if (reindexedFiles) {
      for (const rf of reindexedFiles) {
        await this.q(
          `UPDATE ${this.t("files")}
           SET search_tsv =
             setweight(to_tsvector('simple', $1), 'A') ||
             setweight(to_tsvector('simple', $2), 'B') ||
             setweight(to_tsvector('simple', $3), 'C')
           WHERE tenant = $4 AND namespace = $5 AND entry_id = $6 AND filename = $7 AND deleted_at IS NULL`,
          [
            capForTsVector(rf.tokenized.title, 32 * 1024),
            capForTsVector(rf.tokenized.tags, 32 * 1024),
            capForTsVector(rf.tokenized.body),
            entry.tenant,
            entry.namespace,
            entry.id,
            rf.filename,
          ],
        );
      }
    }
  }

  async softDeleteEntry(tenant: string, namespace: string, id: string, deletedAt: string, updatedBy: string): Promise<void> {
    await this.q(
      `UPDATE ${this.t("entries")} SET deleted_at = $1, updated_at = $1, updated_by = $2
       WHERE tenant = $3 AND namespace = $4 AND id = $5 AND deleted_at IS NULL`,
      [deletedAt, updatedBy, tenant, namespace, id],
    );
    await this.q(
      `UPDATE ${this.t("files")} SET deleted_at = $1, updated_at = $1, updated_by = $2, search_tsv = NULL
       WHERE tenant = $3 AND namespace = $4 AND entry_id = $5 AND deleted_at IS NULL`,
      [deletedAt, updatedBy, tenant, namespace, id],
    );
  }

  async touchEntryActivity(tenant: string, namespace: string, id: string, updatedAt: string, updatedBy: string): Promise<void> {
    await this.q(
      `UPDATE ${this.t("entries")} SET updated_at = $1, updated_by = $2 WHERE tenant = $3 AND namespace = $4 AND id = $5`,
      [updatedAt, updatedBy, tenant, namespace, id],
    );
  }

  async listEntries(tenant: string, namespace: string, filter: ListEntriesFilter): Promise<ListEntriesResult> {
    const limit = Math.min(500, Math.max(1, filter.limit ?? 50));
    const where: string[] = ["tenant = $1", "namespace = $2", "deleted_at IS NULL"];
    const values: unknown[] = [tenant, namespace];
    let p = 3;

    if (filter.archived !== undefined) {
      where.push(`archived = $${p++}`);
      values.push(filter.archived);
    } else if (!filter.includeArchived) {
      where.push("archived = false");
    }

    if (filter.updatedSince) {
      where.push(`updated_at >= $${p++}`);
      values.push(filter.updatedSince);
    }

    if (filter.tag?.trim()) {
      where.push(`tags @> ARRAY[$${p++}]::text[]`);
      values.push(filter.tag.trim().toLowerCase());
    }

    if (filter.metaFilter) {
      where.push(`meta @> $${p++}::jsonb`);
      values.push(JSON.stringify(filter.metaFilter));
    }

    if (filter.cursor) {
      const c = decodeCursor(filter.cursor);
      where.push(`(updated_at < $${p} OR (updated_at = $${p} AND id < $${p + 1}))`);
      values.push(c.updatedAt, c.id);
      p += 2;
    }

    values.push(limit + 1);
    const sql = `SELECT * FROM ${this.t("entries")} WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT $${p}`;
    const res = await this.q<PgEntryRow>(sql, values);
    const hasMore = res.rows.length > limit;
    const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const items = rows.map(toEntry);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
    };
  }

  async getFile(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    includeDeleted = false,
  ): Promise<FileRecord | null> {
    const lock = this.forUpdate ? " FOR UPDATE" : "";
    const sql = includeDeleted
      ? `SELECT * FROM ${this.t("files")} WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 AND filename = $4${lock}`
      : `SELECT * FROM ${this.t("files")} WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 AND filename = $4 AND deleted_at IS NULL${lock}`;
    const res = await this.q<PgFileRow>(sql, [tenant, namespace, entryId, filename]);
    const row = res.rows[0];
    return row ? toFile(row) : null;
  }

  async listFiles(
    tenant: string,
    namespace: string,
    entryId: string,
    includeDeleted = false,
    prefix?: string,
  ): Promise<FileMetaRecord[]> {
    const where: string[] = ["tenant = $1", "namespace = $2", "entry_id = $3"];
    const values: unknown[] = [tenant, namespace, entryId];
    if (!includeDeleted) {
      where.push("deleted_at IS NULL");
    }
    if (prefix) {
      where.push(`left(filename, char_length($4)) = $4`);
      values.push(prefix);
    }
    const sql = `SELECT tenant, namespace, entry_id, filename, content_kind, mime_type, sha256, revision, lines, bytes, next_seq, deleted_at, created_at, updated_at, created_by, updated_by
       FROM ${this.t("files")} WHERE ${where.join(" AND ")} ORDER BY filename ASC`;
    const res = await this.q<Omit<PgFileRow, "body" | "blob_key">>(sql, values);
    return res.rows.map(toFileMeta);
  }

  async listFilesWithBody(tenant: string, namespace: string, entryId: string, includeDeleted = false): Promise<FileRecord[]> {
    const sql = includeDeleted
      ? `SELECT * FROM ${this.t("files")} WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 ORDER BY filename ASC`
      : `SELECT * FROM ${this.t("files")} WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 AND deleted_at IS NULL ORDER BY filename ASC`;
    const res = await this.q<PgFileRow>(sql, [tenant, namespace, entryId]);
    return res.rows.map(toFile);
  }

  async upsertFileAndSnapshot(params: UpsertFileParams): Promise<void> {
    const { file, snapshot, tokenized, updateEntryActivity } = params;
    // Insert immutable snapshot FIRST so intra-transaction concurrent CAS races fail before mutating `files`
    if (this.forUpdate) await this.q("SAVEPOINT vellum_insert_snapshot");
    try {
      await this.q(
        `INSERT INTO ${this.t("snapshots")} (
          tenant, namespace, entry_id, filename, revision, content_kind, mime_type, sha256, blob_key, body, lines, bytes,
          created_at, updated_at, created_by, updated_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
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
        ],
      );
      if (this.forUpdate) await this.q("RELEASE SAVEPOINT vellum_insert_snapshot");
    } catch (err) {
      if (this.forUpdate) await this.q("ROLLBACK TO SAVEPOINT vellum_insert_snapshot");
      if (isPgUniqueViolation(err)) {
        throw new VellumError(
          "REVISION_CONFLICT",
          `File '${file.filename}' revision ${snapshot.revision} already committed concurrently`,
          { current_revision: snapshot.revision },
        );
      }
      throw err;
    }

    await this.q(
      `INSERT INTO ${this.t("files")} (
        tenant, namespace, entry_id, filename, content_kind, mime_type, sha256, blob_key, body, revision, lines, bytes, next_seq, deleted_at,
        search_tsv, created_at, updated_at, created_by, updated_by
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL,
        setweight(to_tsvector('simple', $14), 'A') ||
        setweight(to_tsvector('simple', $15), 'B') ||
        setweight(to_tsvector('simple', $16), 'C'),
        $17, $18, $19, $20
      )
      ON CONFLICT (tenant, namespace, entry_id, filename) DO UPDATE SET
        content_kind = EXCLUDED.content_kind,
        mime_type = EXCLUDED.mime_type,
        sha256 = EXCLUDED.sha256,
        blob_key = EXCLUDED.blob_key,
        body = EXCLUDED.body,
        revision = EXCLUDED.revision,
        lines = EXCLUDED.lines,
        bytes = EXCLUDED.bytes,
        next_seq = EXCLUDED.next_seq,
        deleted_at = NULL,
        search_tsv = EXCLUDED.search_tsv,
        created_at = EXCLUDED.created_at,
        created_by = EXCLUDED.created_by,
        updated_at = EXCLUDED.updated_at,
        updated_by = EXCLUDED.updated_by`,
      [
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
        capForTsVector(tokenized.title, 32 * 1024),
        capForTsVector(tokenized.tags, 32 * 1024),
        capForTsVector(tokenized.body),
        file.createdAt,
        file.updatedAt,
        file.createdBy,
        file.updatedBy,
      ],
    );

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
    await this.q(
      `UPDATE ${this.t("files")}
       SET deleted_at = $1, updated_at = $1, updated_by = $2, search_tsv = NULL
       WHERE tenant = $3 AND namespace = $4 AND entry_id = $5 AND filename = $6 AND deleted_at IS NULL`,
      [deletedAt, updatedBy, tenant, namespace, entryId, filename],
    );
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
    const res = await this.q<PgSnapshotRow>(
      `SELECT * FROM ${this.t("snapshots")}
       WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 AND filename = $4 AND revision = $5`,
      [tenant, namespace, entryId, filename, revision],
    );
    const row = res.rows[0];
    return row ? toSnapshot(row) : null;
  }

  async listSnapshots(tenant: string, namespace: string, entryId: string, filename: string): Promise<SnapshotMetaRecord[]> {
    const res = await this.q<Omit<PgSnapshotRow, "tenant" | "body" | "blob_key">>(
      `SELECT entry_id, namespace, filename, content_kind, mime_type, sha256, revision, lines, bytes, created_at, updated_at, created_by, updated_by
       FROM ${this.t("snapshots")}
       WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 AND filename = $4
       ORDER BY revision DESC`,
      [tenant, namespace, entryId, filename],
    );
    return res.rows.map((r) => ({
      entryId: r.entry_id,
      namespace: r.namespace,
      filename: r.filename,
      contentKind: r.content_kind === "binary" ? "binary" : "text",
      mimeType: r.mime_type || "text/plain; charset=utf-8",
      sha256: r.sha256 ?? null,
      revision: Number(r.revision),
      lines: Number(r.lines),
      bytes: Number(r.bytes),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
      createdBy: r.created_by,
      updatedBy: r.updated_by,
    }));
  }

  async searchFiles(params: SearchFilesParams): Promise<SearchHit[]> {
    const q = params.query.trim();
    if (!q) return [];
    if (params.namespaces !== null && params.namespaces.length === 0) return [];
    const limit = Math.min(200, Math.max(1, params.limit));
    const normTag = params.tag?.trim().toLowerCase();

    if (!params.degraded && params.tokens.length > 0) {
      const values: unknown[] = [params.tenant, params.tokens.join(" ")];
      let p = 3;
      const filters: string[] = [];

      if (params.namespaces && params.namespaces.length > 0) {
        filters.push(`AND f.namespace = ANY($${p++}::text[])`);
        values.push(params.namespaces);
      }
      if (params.entryId) {
        filters.push(`AND f.entry_id = $${p++}`);
        values.push(params.entryId);
      }
      if (!params.includeArchived) {
        filters.push("AND e.archived = false");
      }
      if (normTag) {
        filters.push(`AND e.tags @> ARRAY[$${p++}]::text[]`);
        values.push(normTag);
      }
      if (params.metaFilter) {
        filters.push(`AND e.meta @> $${p++}::jsonb`);
        values.push(JSON.stringify(params.metaFilter));
      }

      const sql = `
        WITH tsq AS (SELECT plainto_tsquery('simple', $2) AS q)
        SELECT f.namespace, f.entry_id, e.title, f.filename, f.content_kind, f.body, f.revision, f.lines, f.bytes,
               ts_rank_cd(ARRAY[0.1, 0.2, 0.5, 1.0], f.search_tsv, tsq.q) AS rank_score
        FROM ${this.t("files")} f
        JOIN ${this.t("entries")} e ON e.tenant = f.tenant AND e.namespace = f.namespace AND e.id = f.entry_id
        CROSS JOIN tsq
        WHERE f.deleted_at IS NULL
          AND e.deleted_at IS NULL
          AND f.tenant = $1
          AND f.search_tsv @@ tsq.q
          ${filters.join("\n          ")}
        LIMIT 500
      `;

      const res = await this.q<{
        namespace: string;
        entry_id: string;
        title: string;
        filename: string;
        content_kind: "text" | "binary";
        body: string;
        revision: number;
        lines: number;
        bytes: number;
        rank_score: number;
      }>(sql, values);

      const hits: SearchHit[] = res.rows.map((row) => {
        const boost = computeTitleBoost(row.title, q, params.tokens);
        const score = Number(row.rank_score || 0) + boost;
        const loc = row.content_kind === "binary" ? { line: 0, snippet: row.filename } : locateHitLine(row.body, q, params.tokens);
        return {
          namespace: row.namespace,
          entryId: row.entry_id,
          title: row.title,
          filename: row.filename,
          line: loc.line,
          snippet: loc.snippet,
          score,
          fileRevision: Number(row.revision),
          lines: Number(row.lines),
          bytes: Number(row.bytes),
        };
      });
      hits.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId) || a.filename.localeCompare(b.filename));
      return hits.slice(0, limit);
    }

    // Substring fallback (degraded mode or pure-punctuation query)
    const values: unknown[] = [params.tenant];
    let p = 2;
    const filters: string[] = [];
    if (params.namespaces && params.namespaces.length > 0) {
      filters.push(`AND f.namespace = ANY($${p++}::text[])`);
      values.push(params.namespaces);
    }
    if (params.entryId) {
      filters.push(`AND f.entry_id = $${p++}`);
      values.push(params.entryId);
    }
    if (!params.includeArchived) {
      filters.push("AND e.archived = false");
    }
    if (normTag) {
      filters.push(`AND e.tags @> ARRAY[$${p++}]::text[]`);
      values.push(normTag);
    }
    if (params.metaFilter) {
      filters.push(`AND e.meta @> $${p++}::jsonb`);
      values.push(JSON.stringify(params.metaFilter));
    }

    const sql = `
      SELECT f.namespace, f.entry_id, e.title, e.tags, f.filename, f.content_kind, f.body, f.revision, f.lines, f.bytes
      FROM ${this.t("files")} f
      JOIN ${this.t("entries")} e ON e.tenant = f.tenant AND e.namespace = f.namespace AND e.id = f.entry_id
      WHERE f.deleted_at IS NULL
        AND e.deleted_at IS NULL
        AND f.tenant = $1
        ${filters.join("\n        ")}
    `;
    const res = await this.q<{
      namespace: string;
      entry_id: string;
      title: string;
      tags: string[];
      filename: string;
      content_kind: "text" | "binary";
      body: string;
      revision: number;
      lines: number;
      bytes: number;
    }>(sql, values);

    const lowerQ = q.toLowerCase();
    const hits: SearchHit[] = [];
    for (const row of res.rows) {
      const bodyPart = row.content_kind === "binary" ? row.filename : row.body;
      const haystack = `${row.title}\n${(row.tags ?? []).join(" ")}\n${bodyPart}`.toLowerCase();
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
        fileRevision: Number(row.revision),
        lines: Number(row.lines),
        bytes: Number(row.bytes),
      });
    }
    hits.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId) || a.filename.localeCompare(b.filename));
    return hits.slice(0, limit);
  }
}

export class PostgresDriver implements StorageDriver {
  readonly kind = "postgres" as const;
  private readonly pool: Pool;
  private readonly schema: string;
  private readonly ops: PgOps;

  constructor(opts: { connectionString: string; schema?: string; poolMax?: number }) {
    this.schema = validatePgSchema(opts.schema ?? "public");
    this.pool = new Pool({
      connectionString: opts.connectionString,
      max: opts.poolMax ?? 20,
    });
    this.ops = new PgOps((text, values) => this.pool.query(text, values), this.schema, false);
  }

  private t(table: string): string {
    return `"${this.schema}"."${table}"`;
  }

  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (this.schema !== "public") {
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}";`);
      }
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${this.t("entries")} (
          tenant TEXT NOT NULL,
          namespace TEXT NOT NULL,
          id TEXT NOT NULL,
          title TEXT NOT NULL,
          archived BOOLEAN NOT NULL DEFAULT false,
          tags TEXT[] NOT NULL DEFAULT '{}',
          meta JSONB NOT NULL DEFAULT '{}'::jsonb,
          revision INTEGER NOT NULL DEFAULT 1,
          unique_title BOOLEAN NOT NULL DEFAULT false,
          deleted_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY (tenant, namespace, id)
        );

        CREATE INDEX IF NOT EXISTS idx_entries_recency
          ON ${this.t("entries")} (tenant, namespace, archived, updated_at DESC, id DESC)
          WHERE deleted_at IS NULL;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_unique_title
          ON ${this.t("entries")} (tenant, namespace, title)
          WHERE deleted_at IS NULL AND unique_title = true;

        CREATE INDEX IF NOT EXISTS idx_entries_tags_gin
          ON ${this.t("entries")} USING GIN (tags);

        CREATE INDEX IF NOT EXISTS idx_entries_meta_gin
          ON ${this.t("entries")} USING GIN (meta jsonb_path_ops);

        CREATE TABLE IF NOT EXISTS ${this.t("files")} (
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
          deleted_at TIMESTAMPTZ,
          search_tsv TSVECTOR,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY (tenant, namespace, entry_id, filename),
          FOREIGN KEY (tenant, namespace, entry_id) REFERENCES ${this.t("entries")} (tenant, namespace, id) ON DELETE CASCADE
        );

        ALTER TABLE ${this.t("files")} ADD COLUMN IF NOT EXISTS content_kind TEXT NOT NULL DEFAULT 'text';
        ALTER TABLE ${this.t("files")} ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8';
        ALTER TABLE ${this.t("files")} ADD COLUMN IF NOT EXISTS sha256 TEXT;
        ALTER TABLE ${this.t("files")} ADD COLUMN IF NOT EXISTS blob_key TEXT;

        CREATE INDEX IF NOT EXISTS idx_files_search_tsv_gin
          ON ${this.t("files")} USING GIN (search_tsv)
          WHERE deleted_at IS NULL;

        CREATE TABLE IF NOT EXISTS ${this.t("snapshots")} (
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
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          created_by TEXT NOT NULL,
          updated_by TEXT NOT NULL,
          PRIMARY KEY (tenant, namespace, entry_id, filename, revision)
        );

        ALTER TABLE ${this.t("snapshots")} ADD COLUMN IF NOT EXISTS content_kind TEXT NOT NULL DEFAULT 'text';
        ALTER TABLE ${this.t("snapshots")} ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8';
        ALTER TABLE ${this.t("snapshots")} ADD COLUMN IF NOT EXISTS sha256 TEXT;
        ALTER TABLE ${this.t("snapshots")} ADD COLUMN IF NOT EXISTS blob_key TEXT;

        CREATE TABLE IF NOT EXISTS ${this.t("tokens")} (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          tenant TEXT NOT NULL,
          actor TEXT NOT NULL,
          scope TEXT NOT NULL,
          namespaces TEXT[],
          label TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL,
          expires_at TIMESTAMPTZ,
          revoked_at TIMESTAMPTZ
        );

        CREATE INDEX IF NOT EXISTS idx_tokens_tenant ON ${this.t("tokens")} (tenant);
      `);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async withTransaction<T>(fn: (tx: DriverOps) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const txOps = new PgOps((text, values) => client.query(text, values), this.schema, true);
      const res = await fn(txOps);
      await client.query("COMMIT");
      return res;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Delegate DriverOps to pool-backed PgOps
  getEntry(tenant: string, namespace: string, id: string, includeDeleted?: boolean) {
    return this.ops.getEntry(tenant, namespace, id, includeDeleted);
  }
  getEntryByTitle(tenant: string, namespace: string, title: string) {
    return this.ops.getEntryByTitle(tenant, namespace, title);
  }
  insertEntry(entry: EntryRecord, uniqueTitle: boolean) {
    return this.ops.insertEntry(entry, uniqueTitle);
  }
  updateEntry(entry: EntryRecord, uniqueTitle: boolean, reindexedFiles?: Array<{ filename: string; tokenized: TokenizedDoc }>) {
    return this.ops.updateEntry(entry, uniqueTitle, reindexedFiles);
  }
  softDeleteEntry(tenant: string, namespace: string, id: string, deletedAt: string, updatedBy: string) {
    return this.ops.softDeleteEntry(tenant, namespace, id, deletedAt, updatedBy);
  }
  touchEntryActivity(tenant: string, namespace: string, id: string, updatedAt: string, updatedBy: string) {
    return this.ops.touchEntryActivity(tenant, namespace, id, updatedAt, updatedBy);
  }
  listEntries(tenant: string, namespace: string, filter: ListEntriesFilter) {
    return this.ops.listEntries(tenant, namespace, filter);
  }
  getFile(tenant: string, namespace: string, entryId: string, filename: string, includeDeleted?: boolean) {
    return this.ops.getFile(tenant, namespace, entryId, filename, includeDeleted);
  }
  listFiles(tenant: string, namespace: string, entryId: string, includeDeleted?: boolean, prefix?: string) {
    return this.ops.listFiles(tenant, namespace, entryId, includeDeleted, prefix);
  }
  listFilesWithBody(tenant: string, namespace: string, entryId: string, includeDeleted?: boolean) {
    return this.ops.listFilesWithBody(tenant, namespace, entryId, includeDeleted);
  }
  upsertFileAndSnapshot(params: UpsertFileParams) {
    return this.ops.upsertFileAndSnapshot(params);
  }
  softDeleteFile(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    deletedAt: string,
    updatedBy: string,
    updateEntryActivity?: { updatedAt: string; updatedBy: string },
  ) {
    return this.ops.softDeleteFile(tenant, namespace, entryId, filename, deletedAt, updatedBy, updateEntryActivity);
  }
  getSnapshot(tenant: string, namespace: string, entryId: string, filename: string, revision: number) {
    return this.ops.getSnapshot(tenant, namespace, entryId, filename, revision);
  }
  listSnapshots(tenant: string, namespace: string, entryId: string, filename: string) {
    return this.ops.listSnapshots(tenant, namespace, entryId, filename);
  }
  searchFiles(params: SearchFilesParams) {
    return this.ops.searchFiles(params);
  }

  async rebuildSearchIndex(
    tokenize: (fields: { title: string; tags: string[]; body: string }) => TokenizedDoc,
  ): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query<{
        tenant: string;
        namespace: string;
        entry_id: string;
        filename: string;
        content_kind: "text" | "binary";
        body: string;
        title: string;
        tags: string[];
      }>(
        `SELECT f.tenant, f.namespace, f.entry_id, f.filename, f.content_kind, f.body, e.title, e.tags
         FROM ${this.t("files")} f
         JOIN ${this.t("entries")} e ON e.tenant = f.tenant AND e.namespace = f.namespace AND e.id = f.entry_id
         WHERE f.deleted_at IS NULL AND e.deleted_at IS NULL`,
      );
      for (const r of res.rows) {
        const tok = tokenize({
          title: r.title,
          tags: r.tags ?? [],
          body: r.content_kind === "binary" ? r.filename : r.body,
        });
        await client.query(
          `UPDATE ${this.t("files")}
           SET search_tsv =
             setweight(to_tsvector('simple', $1), 'A') ||
             setweight(to_tsvector('simple', $2), 'B') ||
             setweight(to_tsvector('simple', $3), 'C')
           WHERE tenant = $4 AND namespace = $5 AND entry_id = $6 AND filename = $7`,
          [
            capForTsVector(tok.title, 32 * 1024),
            capForTsVector(tok.tags, 32 * 1024),
            capForTsVector(tok.body),
            r.tenant,
            r.namespace,
            r.entry_id,
            r.filename,
          ],
        );
      }
      await client.query("COMMIT");
      return res.rows.length;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async insertToken(rec: StoredTokenRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.t("tokens")} (id, token_hash, tenant, actor, scope, namespaces, label, created_at, expires_at, revoked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        rec.id,
        rec.tokenHash,
        rec.tenant,
        rec.actor,
        rec.scope,
        rec.namespaces,
        rec.label,
        rec.createdAt,
        rec.expiresAt,
        rec.revokedAt,
      ],
    );
  }

  async findTokenByHash(tokenHash: string): Promise<StoredTokenRecord | null> {
    const res = await this.pool.query<PgTokenRow>(`SELECT * FROM ${this.t("tokens")} WHERE token_hash = $1`, [tokenHash]);
    const row = res.rows[0];
    return row ? toToken(row) : null;
  }

  async revokeToken(id: string, revokedAt: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE ${this.t("tokens")} SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL`,
      [revokedAt, id],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listTokens(filter?: { tenant?: string; actor?: string }): Promise<TokenSummary[]> {
    const where: string[] = [];
    const values: unknown[] = [];
    let p = 1;
    if (filter?.tenant) {
      where.push(`tenant = $${p++}`);
      values.push(filter.tenant);
    }
    if (filter?.actor) {
      where.push(`actor = $${p++}`);
      values.push(filter.actor);
    }
    const res = await this.pool.query<Omit<PgTokenRow, "token_hash">>(
      `SELECT id, tenant, actor, scope, namespaces, label, created_at, expires_at, revoked_at
       FROM ${this.t("tokens")} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC`,
      values,
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenant: r.tenant,
      actor: r.actor,
      scope: r.scope,
      namespaces: r.namespaces,
      label: r.label,
      createdAt: toIso(r.created_at),
      expiresAt: toIsoNullable(r.expires_at),
      revokedAt: toIsoNullable(r.revoked_at),
    }));
  }

  async listReferencedBlobKeys(filter?: { tenant?: string }): Promise<Set<string>> {
    const keys = new Set<string>();
    const sql = filter?.tenant
      ? `SELECT DISTINCT blob_key FROM ${this.t("files")} WHERE blob_key IS NOT NULL AND tenant = $1
         UNION
         SELECT DISTINCT blob_key FROM ${this.t("snapshots")} WHERE blob_key IS NOT NULL AND tenant = $1`
      : `SELECT DISTINCT blob_key FROM ${this.t("files")} WHERE blob_key IS NOT NULL
         UNION
         SELECT DISTINCT blob_key FROM ${this.t("snapshots")} WHERE blob_key IS NOT NULL`;
    const values = filter?.tenant ? [filter.tenant] : [];
    const res = await this.pool.query<{ blob_key: string }>(sql, values);
    for (const r of res.rows) {
      if (r.blob_key) keys.add(r.blob_key);
    }
    return keys;
  }

  async *exportRows(filter?: { tenant?: string; namespace?: string; includeTokens?: boolean }): AsyncIterable<ExportRow> {
    const where: string[] = [];
    const values: unknown[] = [];
    let p = 1;
    if (filter?.tenant) {
      where.push(`tenant = $${p++}`);
      values.push(filter.tenant);
    }
    if (filter?.namespace) {
      where.push(`namespace = $${p++}`);
      values.push(filter.namespace);
    }

    // Hold a single REPEATABLE READ READ ONLY MVCC snapshot across entries, files, snapshots, and tokens
    const client = await this.pool.connect();
    let txStarted = false;
    let txEnded = false;
    try {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      txStarted = true;
      const entryRes = await client.query<PgEntryRow>(
        `SELECT * FROM ${this.t("entries")} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY tenant, namespace, id`,
        values,
      );

      for (const er of entryRes.rows) {
        const e = toEntry(er);
        const fRes = await client.query<PgFileRow>(
          `SELECT * FROM ${this.t("files")} WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 ORDER BY filename`,
          [e.tenant, e.namespace, e.id],
        );
        const files: ExportFileRow[] = [];
        for (const fr of fRes.rows) {
          const sRes = await client.query<PgSnapshotRow>(
            `SELECT * FROM ${this.t("snapshots")}
             WHERE tenant = $1 AND namespace = $2 AND entry_id = $3 AND filename = $4
             ORDER BY revision ASC`,
            [e.tenant, e.namespace, e.id, fr.filename],
          );
          const snapshots: ExportSnapshotRow[] = sRes.rows.map((sr) => ({
            revision: Number(sr.revision),
            contentKind: sr.content_kind === "binary" ? "binary" : "text",
            mimeType: sr.mime_type || "text/plain; charset=utf-8",
            sha256: sr.sha256 ?? null,
            blobKey: sr.blob_key ?? null,
            body: sr.body,
            lines: Number(sr.lines),
            bytes: Number(sr.bytes),
            createdAt: toIso(sr.created_at),
            updatedAt: toIso(sr.updated_at),
            createdBy: sr.created_by,
            updatedBy: sr.updated_by,
          }));
          files.push({
            filename: fr.filename,
            contentKind: fr.content_kind === "binary" ? "binary" : "text",
            mimeType: fr.mime_type || "text/plain; charset=utf-8",
            sha256: fr.sha256 ?? null,
            blobKey: fr.blob_key ?? null,
            body: fr.body,
            revision: Number(fr.revision),
            lines: Number(fr.lines),
            bytes: Number(fr.bytes),
            nextSeq: Number(fr.next_seq),
            deletedAt: toIsoNullable(fr.deleted_at),
            createdAt: toIso(fr.created_at),
            updatedAt: toIso(fr.updated_at),
            createdBy: fr.created_by,
            updatedBy: fr.updated_by,
            snapshots,
          });
        }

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
        const tWhere = filter.tenant ? "WHERE tenant = $1" : "";
        const tVals = filter.tenant ? [filter.tenant] : [];
        const tRes = await client.query<PgTokenRow>(`SELECT * FROM ${this.t("tokens")} ${tWhere} ORDER BY id`, tVals);
        for (const tr of tRes.rows) {
          const row: ExportTokenRow = {
            kind: "token",
            id: tr.id,
            tokenHash: tr.token_hash,
            tenant: tr.tenant,
            actor: tr.actor,
            scope: tr.scope,
            namespaces: tr.namespaces,
            label: tr.label,
            createdAt: toIso(tr.created_at),
            expiresAt: toIsoNullable(tr.expires_at),
            revokedAt: toIsoNullable(tr.revoked_at),
          };
          yield row;
        }
      }
      await client.query("COMMIT");
      txEnded = true;
    } catch (err) {
      if (txStarted && !txEnded) {
        await client.query("ROLLBACK").catch(() => {});
        txEnded = true;
      }
      throw err;
    } finally {
      let destroyClient = false;
      if (txStarted && !txEnded) {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
      }
      client.release(destroyClient);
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
          if (exists && skipExisting) report.entriesSkipped += 1;
          else {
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
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const txOps = new PgOps((text, values) => client.query(text, values), this.schema, true);

      for await (const row of rows) {
        if (row.kind === "entry") {
          const exists = await txOps.getEntry(row.tenant, row.namespace, row.id, true);
          if (exists) {
            if (skipExisting) {
              report.entriesSkipped += 1;
              continue;
            }
            throw new VellumError("REVISION_CONFLICT", `Entry '${row.tenant}/${row.namespace}/${row.id}' already exists`);
          }
          await txOps.insertEntry(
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
            const live = !row.deletedAt && !f.deletedAt;
            const tok = live
              ? tokenize({ title: row.title, tags: row.tags, body: fKind === "binary" ? f.filename : f.body })
              : null;
            await client.query(
              `INSERT INTO ${this.t("files")} (
                tenant, namespace, entry_id, filename, content_kind, mime_type, sha256, blob_key, body, revision, lines, bytes, next_seq, deleted_at,
                search_tsv, created_at, updated_at, created_by, updated_by
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                ${
                  tok
                    ? "setweight(to_tsvector('simple', $15), 'A') || setweight(to_tsvector('simple', $16), 'B') || setweight(to_tsvector('simple', $17), 'C')"
                    : "NULL"
                },
                $${tok ? 18 : 15}, $${tok ? 19 : 16}, $${tok ? 20 : 17}, $${tok ? 21 : 18}
              )`,
              tok
                ? [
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
                    capForTsVector(tok.title, 32 * 1024),
                    capForTsVector(tok.tags, 32 * 1024),
                    capForTsVector(tok.body),
                    f.createdAt,
                    f.updatedAt,
                    f.createdBy,
                    f.updatedBy,
                  ]
                : [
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
                  ],
            );
            report.filesImported += 1;

            for (const s of f.snapshots) {
              const sKind = s.contentKind ?? fKind;
              const sMime = s.mimeType ?? (sKind === "binary" ? "application/octet-stream" : "text/plain; charset=utf-8");
              await client.query(
                `INSERT INTO ${this.t("snapshots")} (
                  tenant, namespace, entry_id, filename, revision, content_kind, mime_type, sha256, blob_key, body, lines, bytes,
                  created_at, updated_at, created_by, updated_by
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
                [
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
                ],
              );
              report.snapshotsImported += 1;
            }
          }
        } else {
          const existsRes = await client.query<{ id: string }>(
            `SELECT id FROM ${this.t("tokens")} WHERE token_hash = $1`,
            [row.tokenHash],
          );
          if (existsRes.rows.length > 0) {
            if (skipExisting) {
              report.tokensSkipped += 1;
              continue;
            }
            throw new VellumError("REVISION_CONFLICT", `Token '${row.id}' already exists`);
          }
          await client.query(
            `INSERT INTO ${this.t("tokens")} (id, token_hash, tenant, actor, scope, namespaces, label, created_at, expires_at, revoked_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              row.id,
              row.tokenHash,
              row.tenant,
              row.actor,
              row.scope,
              row.namespaces,
              row.label,
              row.createdAt,
              row.expiresAt,
              row.revokedAt,
            ],
          );
          report.tokensImported += 1;
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    return report;
  }

  async computeDigests(filter?: { tenant?: string; namespace?: string }): Promise<VerifyDigestReport> {
    const where: string[] = [];
    const values: unknown[] = [];
    let p = 1;
    if (filter?.tenant) {
      where.push(`tenant = $${p++}`);
      values.push(filter.tenant);
    }
    if (filter?.namespace) {
      where.push(`namespace = $${p++}`);
      values.push(filter.namespace);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const cntRes = await this.pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM ${this.t("entries")} ${clause}`, values);
    const fRes = await this.pool.query<{
      tenant: string;
      namespace: string;
      entry_id: string;
      filename: string;
      content_kind: "text" | "binary";
      sha256: string | null;
      body: string;
      revision: number;
      deleted_at: Date | string | null;
      next_seq: number;
    }>(
      `SELECT tenant, namespace, entry_id, filename, content_kind, sha256, body, revision, deleted_at, next_seq
       FROM ${this.t("files")} ${clause}
       ORDER BY tenant, namespace, entry_id, filename`,
      values,
    );

    const fileDigests: VerifyDigestReport["fileDigests"] = {};
    for (const f of fRes.rows) {
      const k = formatDigestKey(f.tenant, f.namespace, f.entry_id, f.filename);
      fileDigests[k] = {
        revision: Number(f.revision),
        deleted: f.deleted_at !== null,
        sha256: f.content_kind === "binary" ? (f.sha256 ?? sha256("")) : sha256(f.body),
        nextSeq: Number(f.next_seq),
      };
    }

    const sRes = await this.pool.query<{
      tenant: string;
      namespace: string;
      entry_id: string;
      filename: string;
      revision: number;
      content_kind: "text" | "binary";
      sha256: string | null;
      body: string;
    }>(
      `SELECT tenant, namespace, entry_id, filename, revision, content_kind, sha256, body
       FROM ${this.t("snapshots")} ${clause}
       ORDER BY tenant, namespace, entry_id, filename, revision`,
      values,
    );

    const snapshotDigests: Record<string, string> = {};
    for (const s of sRes.rows) {
      snapshotDigests[`${formatDigestKey(s.tenant, s.namespace, s.entry_id, s.filename)}@${Number(s.revision)}`] =
        s.content_kind === "binary" ? (s.sha256 ?? sha256("")) : sha256(s.body);
    }

    return {
      entries: Number(cntRes.rows[0]?.c ?? 0),
      files: fRes.rows.length,
      snapshots: sRes.rows.length,
      fileDigests,
      snapshotDigests,
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
