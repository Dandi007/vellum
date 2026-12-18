import { createHash, randomBytes } from "node:crypto";
import { resolveBlobStore } from "./blob/s3.js";
import type { DriverOps, StorageDriver } from "./driver/interface.js";
import { PostgresDriver } from "./driver/postgres.js";
import { SqliteDriver } from "./driver/sqlite.js";
import { JiebaSearchBackend } from "./search.js";
import {
  VellumError,
  type ActorContext,
  type AppendFileInput,
  type AppendFileResult,
  type BinaryFileReadResult,
  type BlobStore,
  type CreateDocInput,
  type CreateEntryInput,
  type CreateEntryResult,
  type DeleteFileInput,
  type DocBodyReceipt,
  type DocRecord,
  type DocSummaryRecord,
  type DocumentAPI,
  type EditFileInput,
  type EntryAPI,
  type EntryRecord,
  type ExportRow,
  type FileMetaRecord,
  type FileReadResult,
  type FileRecord,
  type FileWriteReceipt,
  type ImportOptions,
  type ImportReport,
  type IssueTokenInput,
  type IssuedToken,
  type ListDocsResult,
  type ListEntriesFilter,
  type ListEntriesResult,
  type ListFilesOptions,
  type NamespaceConfig,
  type ReadBinaryFileOptions,
  type ReadFileOptions,
  type SearchBackend,
  type SearchOptions,
  type SearchResult,
  type SnapshotMetaRecord,
  type SnapshotRecord,
  type TokenAPI,
  type TokenSummary,
  type UpdateEntryInput,
  type Vellum,
  type VellumOptions,
  type VellumTx,
  type VerifyDigestReport,
  type WriteBinaryFileInput,
  type WriteFileInput,
} from "./types.js";
import {
  applyAtomicEdits,
  assertNoNul,
  buildTenantBlobKey,
  DEFAULT_BINARY_MIME_TYPE,
  DEFAULT_MAX_BINARY_BYTES,
  DEFAULT_SINGLE_FILENAME,
  DEFAULT_TEXT_MIME_TYPE,
  generateEntryId,
  mergeMeta,
  normalizeTags,
  sliceLineRange,
  validateActorContext,
  validateActorName,
  validateBody,
  validateEntryId,
  validateExpectedRevision,
  validateExportRow,
  validateFilename,
  validateFilenamePrefix,
  validateIsoTimestamp,
  validateMetaObject,
  validateMimeType,
  validateNamespace,
  validateTenant,
  validateTitle,
} from "./validation.js";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function assertWriteScope(actor: ActorContext): void {
  if (actor.scope !== "write") {
    throw new VellumError("FORBIDDEN", "Read-only credentials cannot perform write operations");
  }
}

function assertNamespaceAllowed(actor: ActorContext, namespace: string): void {
  if (actor.namespaces && !actor.namespaces.includes(namespace)) {
    throw new VellumError("FORBIDDEN", `Credentials are not authorized for namespace '${namespace}'`);
  }
}

interface SharedRuntime {
  driver: StorageDriver;
  blobs: BlobStore | null;
  namespaces: Record<string, NamespaceConfig>;
  search: SearchBackend;
  clock: () => Date;
}

async function collectBinaryPayload(
  data: Uint8Array | AsyncIterable<Uint8Array>,
  maxBytes: number,
): Promise<{ buffer: Uint8Array; bytes: number; sha256: string }> {
  if (data instanceof Uint8Array) {
    if (data.byteLength > maxBytes) {
      throw new VellumError(
        "INVALID_INPUT",
        `binary payload exceeds maximum size of ${maxBytes} bytes (got ${data.byteLength})`,
        { field: "data" },
      );
    }
    const copy = Buffer.from(data);
    const sha256 = createHash("sha256").update(copy).digest("hex");
    return { buffer: copy, bytes: copy.byteLength, sha256 };
  }
  if (data && typeof (data as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of data) {
      const copy = Buffer.from(chunk);
      total += copy.byteLength;
      if (total > maxBytes) {
        throw new VellumError(
          "INVALID_INPUT",
          `binary payload exceeds maximum size of ${maxBytes} bytes`,
          { field: "data" },
        );
      }
      chunks.push(copy);
    }
    const buffer = Buffer.concat(chunks, total);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    return { buffer, bytes: total, sha256 };
  }
  throw new VellumError("INVALID_INPUT", "data must be a Uint8Array or AsyncIterable<Uint8Array>", { field: "data" });
}

function verifyBinaryStream(
  source: ReadableStream<Uint8Array>,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): ReadableStream<Uint8Array> {
  const hash = createHash("sha256");
  let actualBytes = 0;
  const verifier = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      actualBytes += buf.byteLength;
      if (actualBytes > expectedBytes) {
        controller.error(
          new VellumError(
            "STORAGE_UNAVAILABLE",
            `Binary stream overflow for '${label}': exceeded expected ${expectedBytes} bytes`,
          ),
        );
        return;
      }
      hash.update(buf);
      controller.enqueue(buf);
    },
    flush(controller) {
      if (actualBytes !== expectedBytes) {
        controller.error(
          new VellumError(
            "STORAGE_UNAVAILABLE",
            `Binary stream length mismatch for '${label}': expected ${expectedBytes} bytes, got ${actualBytes}`,
          ),
        );
        return;
      }
      const actualSha = hash.digest("hex");
      if (actualSha !== expectedSha256) {
        controller.error(
          new VellumError(
            "STORAGE_UNAVAILABLE",
            `Binary stream digest mismatch for '${label}': expected ${expectedSha256}, got ${actualSha}`,
          ),
        );
      }
    },
  });
  return source.pipeThrough(verifier);
}

function stripFileMeta(f: FileRecord): FileMetaRecord {
  return {
    tenant: f.tenant,
    namespace: f.namespace,
    entryId: f.entryId,
    filename: f.filename,
    contentKind: f.contentKind,
    mimeType: f.mimeType,
    sha256: f.sha256,
    revision: f.revision,
    lines: f.lines,
    bytes: f.bytes,
    nextSeq: f.nextSeq,
    deletedAt: f.deletedAt,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
    createdBy: f.createdBy,
    updatedBy: f.updatedBy,
  };
}

function createEntryApi(
  rt: SharedRuntime,
  ops: DriverOps,
  inTx: boolean,
  rawNamespace: string,
  txControl?: {
    serialize: <T>(fn: () => Promise<T>) => Promise<T>;
    assertOpen: () => void;
  },
): EntryAPI {
  const namespace = validateNamespace(rawNamespace);
  const nsConfig = rt.namespaces[namespace];
  const uniqueTitle = Boolean(nsConfig?.uniqueTitle);

  const runTx = <T>(fn: (tx: DriverOps) => Promise<T>): Promise<T> => {
    if (inTx) {
      if (txControl) {
        return txControl.serialize(() => fn(ops));
      }
      return fn(ops);
    }
    return rt.driver.withTransaction(fn);
  };

  return {
    namespace,

    async createEntry(actor: ActorContext, input: CreateEntryInput): Promise<CreateEntryResult> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);

      const id = input.id !== undefined ? validateEntryId(input.id) : generateEntryId(namespace);
      const title = validateTitle(input.title);
      const tags = normalizeTags(input.tags);
      const meta = validateMetaObject(input.meta, "meta");
      const archived = Boolean(input.archived);
      const nowIso = rt.clock().toISOString();

      const seenInitialFiles = new Set<string>();
      const preparedFiles = (input.initialFiles ?? []).map((f) => {
        const filename = validateFilename(f.filename);
        if (seenInitialFiles.has(filename)) {
          throw new VellumError("INVALID_INPUT", `Duplicate filename '${filename}' in initialFiles`, {
            field: "initialFiles",
          });
        }
        seenInitialFiles.add(filename);
        const checked = validateBody(f.body, nsConfig);
        return { filename, ...checked };
      });

      const entry: EntryRecord = {
        tenant: actor.tenant,
        namespace,
        id,
        title,
        archived,
        tags,
        meta,
        revision: 1,
        deletedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: actor.actor,
        updatedBy: actor.actor,
      };

      const receipts: FileWriteReceipt[] = [];
      await runTx(async (tx) => {
        await tx.insertEntry(entry, uniqueTitle);
        for (const pf of preparedFiles) {
          const file: FileRecord = {
            tenant: actor.tenant,
            namespace,
            entryId: id,
            filename: pf.filename,
            contentKind: "text",
            mimeType: DEFAULT_TEXT_MIME_TYPE,
            sha256: null,
            blobKey: null,
            body: pf.body,
            revision: 1,
            lines: pf.lines,
            bytes: pf.bytes,
            nextSeq: 1,
            deletedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            createdBy: actor.actor,
            updatedBy: actor.actor,
          };
          const snapshot: SnapshotRecord = {
            tenant: actor.tenant,
            namespace,
            entryId: id,
            filename: pf.filename,
            revision: 1,
            contentKind: "text",
            mimeType: DEFAULT_TEXT_MIME_TYPE,
            sha256: null,
            blobKey: null,
            body: pf.body,
            lines: pf.lines,
            bytes: pf.bytes,
            createdAt: nowIso,
            updatedAt: nowIso,
            createdBy: actor.actor,
            updatedBy: actor.actor,
          };
          const tokenized = rt.search.tokenizeForIndex({ title, tags, body: pf.body });
          await tx.upsertFileAndSnapshot({ file, snapshot, tokenized });
          receipts.push({
            entryId: id,
            namespace,
            filename: pf.filename,
            contentKind: "text",
            mimeType: DEFAULT_TEXT_MIME_TYPE,
            sha256: null,
            revision: 1,
            lines: pf.lines,
            bytes: pf.bytes,
            updatedAt: nowIso,
            updatedBy: actor.actor,
          });
        }
      });

      return { entry, files: receipts };
    },

    async getEntry(actor: ActorContext, entryId: string, opts?: { includeDeleted?: boolean }): Promise<EntryRecord | null> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      return ops.getEntry(actor.tenant, namespace, entryId, Boolean(opts?.includeDeleted));
    },

    async updateEntry(actor: ActorContext, entryId: string, input: UpdateEntryInput): Promise<EntryRecord> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateExpectedRevision(input.expectedRevision);

      if (input.meta !== undefined && input.metaMerge !== undefined) {
        throw new VellumError("INVALID_INPUT", "meta and metaMerge are mutually exclusive", { field: "meta" });
      }
      const nextTitle = input.title !== undefined ? validateTitle(input.title) : undefined;
      const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : undefined;
      const nextMetaFull = input.meta !== undefined ? validateMetaObject(input.meta, "meta") : undefined;
      const nextMetaMerge = input.metaMerge !== undefined ? validateMetaObject(input.metaMerge, "metaMerge") : undefined;

      return runTx(async (tx) => {
        const existing = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!existing) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        if (existing.revision !== input.expectedRevision) {
          throw new VellumError(
            "REVISION_CONFLICT",
            `Entry revision conflict: expected ${input.expectedRevision}, current is ${existing.revision}`,
            { current_revision: existing.revision },
          );
        }

        const nowIso = rt.clock().toISOString();
        const title = nextTitle ?? existing.title;
        const tags = nextTags ?? existing.tags;
        const meta =
          nextMetaFull !== undefined
            ? nextMetaFull
            : nextMetaMerge !== undefined
              ? mergeMeta(existing.meta, nextMetaMerge)
              : existing.meta;
        const archived = input.archived !== undefined ? Boolean(input.archived) : existing.archived;

        let updatedAt = existing.updatedAt;
        let updatedBy = existing.updatedBy;
        if (!input.maintenance) {
          updatedAt = nowIso;
          updatedBy = actor.actor;
        }

        const updated: EntryRecord = {
          ...existing,
          title,
          tags,
          meta,
          archived,
          revision: existing.revision + 1,
          updatedAt,
          updatedBy,
        };

        let reindexedFiles: Array<{ filename: string; tokenized: ReturnType<SearchBackend["tokenizeForIndex"]> }> | undefined;
        if (nextTitle !== undefined || nextTags !== undefined) {
          const liveFiles = await tx.listFilesWithBody(actor.tenant, namespace, entryId, false);
          reindexedFiles = liveFiles.map((f) => ({
            filename: f.filename,
            tokenized: rt.search.tokenizeForIndex({
              title,
              tags,
              body: f.contentKind === "binary" ? f.filename : f.body,
            }),
          }));
        }

        await tx.updateEntry(updated, uniqueTitle, reindexedFiles);
        return updated;
      });
    },

    async deleteEntry(actor: ActorContext, entryId: string, input: { expectedRevision: number }): Promise<void> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateExpectedRevision(input.expectedRevision);

      await runTx(async (tx) => {
        const existing = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!existing) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        if (existing.revision !== input.expectedRevision) {
          throw new VellumError(
            "REVISION_CONFLICT",
            `Entry revision conflict: expected ${input.expectedRevision}, current is ${existing.revision}`,
            { current_revision: existing.revision },
          );
        }
        await tx.softDeleteEntry(actor.tenant, namespace, entryId, rt.clock().toISOString(), actor.actor);
      });
    },

    async listEntries(actor: ActorContext, filter: ListEntriesFilter = {}): Promise<ListEntriesResult> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      if (filter.metaFilter !== undefined) validateMetaObject(filter.metaFilter, "metaFilter");
      const normalizedFilter: ListEntriesFilter =
        filter.updatedSince !== undefined
          ? { ...filter, updatedSince: validateIsoTimestamp(filter.updatedSince, "updatedSince") }
          : filter;
      return ops.listEntries(actor.tenant, namespace, normalizedFilter);
    },

    async listFiles(actor: ActorContext, entryId: string, opts?: ListFilesOptions): Promise<FileMetaRecord[]> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      const prefix = opts?.prefix !== undefined ? validateFilenamePrefix(opts.prefix) : undefined;
      const entry = await ops.getEntry(actor.tenant, namespace, entryId, Boolean(opts?.includeDeleted));
      if (!entry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      return ops.listFiles(actor.tenant, namespace, entryId, Boolean(opts?.includeDeleted), prefix);
    },

    async getFileMeta(
      actor: ActorContext,
      entryId: string,
      filename: string,
      opts?: { includeDeleted?: boolean },
    ): Promise<FileMetaRecord | null> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      validateFilename(filename);
      const includeDeleted = Boolean(opts?.includeDeleted);
      const entry = await ops.getEntry(actor.tenant, namespace, entryId, includeDeleted);
      if (!entry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      const file = await ops.getFile(actor.tenant, namespace, entryId, filename, includeDeleted);
      return file ? stripFileMeta(file) : null;
    },

    async readFile(
      actor: ActorContext,
      entryId: string,
      filename: string,
      opts?: ReadFileOptions,
    ): Promise<FileReadResult> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      validateFilename(filename);

      if (opts?.atRevision !== undefined) {
        validateExpectedRevision(opts.atRevision, "atRevision");
        // Verify entry exists (even if deleted) within tenant+namespace
        const entry = await ops.getEntry(actor.tenant, namespace, entryId, true);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const snap = await ops.getSnapshot(actor.tenant, namespace, entryId, filename, opts.atRevision);
        if (!snap) {
          throw new VellumError("NOT_FOUND", `Snapshot '${filename}@${opts.atRevision}' not found`);
        }
        if (snap.contentKind === "binary") {
          throw new VellumError("BINARY_FILE", `Snapshot '${filename}@${opts.atRevision}' is binary; use readBinaryFile`, {
            content_kind: "binary",
            mime_type: snap.mimeType,
            bytes: snap.bytes,
            sha256: snap.sha256,
            revision: snap.revision,
          });
        }
        const sliced = sliceLineRange(snap.body, opts);
        return {
          entryId,
          namespace,
          filename,
          contentKind: "text",
          mimeType: snap.mimeType,
          revision: snap.revision,
          body: sliced.body,
          lines: sliced.lines,
          totalLines: sliced.totalLines,
          bytes: snap.bytes,
          startLine: sliced.startLine,
          endLine: sliced.endLine,
          hasMore: sliced.hasMore,
          createdAt: snap.createdAt,
          updatedAt: snap.updatedAt,
          createdBy: snap.createdBy,
          updatedBy: snap.updatedBy,
        };
      }

      const entry = await ops.getEntry(actor.tenant, namespace, entryId, false);
      if (!entry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      const file = await ops.getFile(actor.tenant, namespace, entryId, filename, false);
      if (!file) {
        throw new VellumError("NOT_FOUND", `File '${filename}' not found in '${entryId}'`);
      }
      if (file.contentKind === "binary") {
        throw new VellumError("BINARY_FILE", `File '${filename}' is binary; use readBinaryFile`, {
          content_kind: "binary",
          mime_type: file.mimeType,
          bytes: file.bytes,
          sha256: file.sha256,
          revision: file.revision,
        });
      }
      const sliced = sliceLineRange(file.body, opts);
      return {
        entryId,
        namespace,
        filename,
        contentKind: "text",
        mimeType: file.mimeType,
        revision: file.revision,
        body: sliced.body,
        lines: sliced.lines,
        totalLines: sliced.totalLines,
        bytes: file.bytes,
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        hasMore: sliced.hasMore,
        createdAt: file.createdAt,
        updatedAt: file.updatedAt,
        createdBy: file.createdBy,
        updatedBy: file.updatedBy,
      };
    },

    async writeFile(
      actor: ActorContext,
      entryId: string,
      filename: string,
      input: WriteFileInput,
    ): Promise<FileWriteReceipt> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateFilename(filename);
      if (input.expectedRevision !== undefined) {
        validateExpectedRevision(input.expectedRevision);
      }
      const checked = validateBody(input.body, nsConfig);

      return runTx(async (tx) => {
        const entry = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const existing = await tx.getFile(actor.tenant, namespace, entryId, filename, true);
        if (existing && !existing.deletedAt) {
          if (existing.contentKind === "binary") {
            throw new VellumError(
              "CONTENT_KIND_MISMATCH",
              `File '${filename}' is binary; delete it before replacing with text or use writeBinaryFile`,
              { current_revision: existing.revision },
            );
          }
          if (input.expectedRevision === undefined || existing.revision !== input.expectedRevision) {
            throw new VellumError(
              "REVISION_CONFLICT",
              `File '${filename}' revision conflict: expected ${String(input.expectedRevision)}, current is ${existing.revision}`,
              { current_revision: existing.revision },
            );
          }
        } else if (input.expectedRevision !== undefined) {
          throw new VellumError("NOT_FOUND", `File '${filename}' does not exist in '${entryId}'`);
        }

        const nowIso = rt.clock().toISOString();
        const nextRevision = existing ? existing.revision + 1 : 1;
        const nextSeq = existing && !existing.deletedAt ? existing.nextSeq : 1;
        const file: FileRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          contentKind: "text",
          mimeType: DEFAULT_TEXT_MIME_TYPE,
          sha256: null,
          blobKey: null,
          body: checked.body,
          revision: nextRevision,
          lines: checked.lines,
          bytes: checked.bytes,
          nextSeq,
          deletedAt: null,
          createdAt: existing && !existing.deletedAt ? existing.createdAt : nowIso,
          updatedAt: nowIso,
          createdBy: existing && !existing.deletedAt ? existing.createdBy : actor.actor,
          updatedBy: actor.actor,
        };
        const snapshot: SnapshotRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          revision: nextRevision,
          contentKind: "text",
          mimeType: DEFAULT_TEXT_MIME_TYPE,
          sha256: null,
          blobKey: null,
          body: checked.body,
          lines: checked.lines,
          bytes: checked.bytes,
          createdAt: file.createdAt,
          updatedAt: nowIso,
          createdBy: file.createdBy,
          updatedBy: actor.actor,
        };
        const tokenized = rt.search.tokenizeForIndex({
          title: entry.title,
          tags: entry.tags,
          body: checked.body,
        });

        let updateEntryActivity: { updatedAt: string; updatedBy: string } | undefined;
        if (!input.maintenance) {
          updateEntryActivity = { updatedAt: nowIso, updatedBy: actor.actor };
        }
        await tx.upsertFileAndSnapshot({ file, snapshot, tokenized, updateEntryActivity });

        return {
          entryId,
          namespace,
          filename,
          contentKind: "text",
          mimeType: DEFAULT_TEXT_MIME_TYPE,
          sha256: null,
          revision: nextRevision,
          lines: checked.lines,
          bytes: checked.bytes,
          updatedAt: nowIso,
          updatedBy: actor.actor,
        };
      });
    },

    async editFile(
      actor: ActorContext,
      entryId: string,
      filename: string,
      input: EditFileInput,
    ): Promise<FileWriteReceipt> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateFilename(filename);
      validateExpectedRevision(input.expectedRevision);

      return runTx(async (tx) => {
        const entry = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const existing = await tx.getFile(actor.tenant, namespace, entryId, filename, false);
        if (!existing) {
          throw new VellumError("NOT_FOUND", `File '${filename}' not found in '${entryId}'`);
        }
        if (existing.contentKind === "binary") {
          throw new VellumError("BINARY_FILE", `Cannot text-edit binary file '${filename}'`, {
            current_revision: existing.revision,
          });
        }
        if (existing.revision !== input.expectedRevision) {
          throw new VellumError(
            "REVISION_CONFLICT",
            `File '${filename}' revision conflict: expected ${input.expectedRevision}, current is ${existing.revision}`,
            { current_revision: existing.revision },
          );
        }

        const nextBody = applyAtomicEdits(existing.body, input.edits);
        const checked = validateBody(nextBody, nsConfig);
        const nowIso = rt.clock().toISOString();
        const nextRevision = existing.revision + 1;

        const file: FileRecord = {
          ...existing,
          contentKind: "text",
          mimeType: existing.mimeType || DEFAULT_TEXT_MIME_TYPE,
          sha256: null,
          blobKey: null,
          body: checked.body,
          revision: nextRevision,
          lines: checked.lines,
          bytes: checked.bytes,
          updatedAt: nowIso,
          updatedBy: actor.actor,
        };
        const snapshot: SnapshotRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          revision: nextRevision,
          contentKind: "text",
          mimeType: file.mimeType,
          sha256: null,
          blobKey: null,
          body: checked.body,
          lines: checked.lines,
          bytes: checked.bytes,
          createdAt: existing.createdAt,
          updatedAt: nowIso,
          createdBy: existing.createdBy,
          updatedBy: actor.actor,
        };
        const tokenized = rt.search.tokenizeForIndex({
          title: entry.title,
          tags: entry.tags,
          body: checked.body,
        });

        let updateEntryActivity: { updatedAt: string; updatedBy: string } | undefined;
        if (!input.maintenance) {
          updateEntryActivity = { updatedAt: nowIso, updatedBy: actor.actor };
        }
        await tx.upsertFileAndSnapshot({ file, snapshot, tokenized, updateEntryActivity });

        return {
          entryId,
          namespace,
          filename,
          contentKind: "text",
          mimeType: file.mimeType,
          sha256: null,
          revision: nextRevision,
          lines: checked.lines,
          bytes: checked.bytes,
          updatedAt: nowIso,
          updatedBy: actor.actor,
        };
      });
    },

    async appendFile(
      actor: ActorContext,
      entryId: string,
      filename: string,
      input: AppendFileInput,
    ): Promise<AppendFileResult> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateFilename(filename);

      return runTx(async (tx) => {
        // Locking parent entry row first serializes concurrent first-time appends to a new file on PostgreSQL
        const entry = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const existing = await tx.getFile(actor.tenant, namespace, entryId, filename, true);
        const isLive = Boolean(existing && !existing.deletedAt);
        if (isLive && existing!.contentKind === "binary") {
          throw new VellumError("BINARY_FILE", `Cannot append text to binary file '${filename}'`, {
            current_revision: existing!.revision,
          });
        }
        const currentBody = isLive ? existing!.body : "";

        if (input.validate) {
          input.validate(currentBody);
        }

        const now = rt.clock();
        const nowIso = now.toISOString();
        const seq = isLive ? existing!.nextSeq : 1;
        const block = input.format(seq, now);
        if (typeof block !== "string" || block.length === 0) {
          throw new VellumError("INVALID_INPUT", "appendFile format() must return a non-empty string", { field: "format" });
        }
        assertNoNul(block, "body");

        const nextBody = currentBody.length === 0 ? block : `${currentBody}\n\n${block}`;
        const checked = validateBody(nextBody, nsConfig);
        const nextRevision = existing ? existing.revision + 1 : 1;

        const file: FileRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          contentKind: "text",
          mimeType: DEFAULT_TEXT_MIME_TYPE,
          sha256: null,
          blobKey: null,
          body: checked.body,
          revision: nextRevision,
          lines: checked.lines,
          bytes: checked.bytes,
          nextSeq: seq + 1,
          deletedAt: null,
          createdAt: isLive ? existing!.createdAt : nowIso,
          updatedAt: nowIso,
          createdBy: isLive ? existing!.createdBy : actor.actor,
          updatedBy: actor.actor,
        };
        const snapshot: SnapshotRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          revision: nextRevision,
          contentKind: "text",
          mimeType: DEFAULT_TEXT_MIME_TYPE,
          sha256: null,
          blobKey: null,
          body: checked.body,
          lines: checked.lines,
          bytes: checked.bytes,
          createdAt: file.createdAt,
          updatedAt: nowIso,
          createdBy: file.createdBy,
          updatedBy: actor.actor,
        };
        const tokenized = rt.search.tokenizeForIndex({
          title: entry.title,
          tags: entry.tags,
          body: checked.body,
        });

        let updateEntryActivity: { updatedAt: string; updatedBy: string } | undefined;
        if (!input.maintenance) {
          updateEntryActivity = { updatedAt: nowIso, updatedBy: actor.actor };
        }
        await tx.upsertFileAndSnapshot({ file, snapshot, tokenized, updateEntryActivity });

        return {
          seq,
          receipt: {
            entryId,
            namespace,
            filename,
            contentKind: "text",
            mimeType: DEFAULT_TEXT_MIME_TYPE,
            sha256: null,
            revision: nextRevision,
            lines: checked.lines,
            bytes: checked.bytes,
            updatedAt: nowIso,
            updatedBy: actor.actor,
          },
        };
      });
    },

    async writeBinaryFile(
      actor: ActorContext,
      entryId: string,
      filename: string,
      input: WriteBinaryFileInput,
    ): Promise<FileWriteReceipt> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateFilename(filename);
      if (input.expectedRevision !== undefined) {
        validateExpectedRevision(input.expectedRevision);
      }
      const mimeType = validateMimeType(input.mimeType, DEFAULT_BINARY_MIME_TYPE);
      if (!rt.blobs) {
        throw new VellumError("STORAGE_UNAVAILABLE", "Binary blob storage is not configured");
      }

      // Fast pre-check before streaming/uploading to S3
      const preEntry = await ops.getEntry(actor.tenant, namespace, entryId, false);
      if (!preEntry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      const preFile = await ops.getFile(actor.tenant, namespace, entryId, filename, true);
      if (preFile && !preFile.deletedAt) {
        if (preFile.contentKind !== "binary") {
          throw new VellumError(
            "CONTENT_KIND_MISMATCH",
            `File '${filename}' is text; delete it before replacing with binary or use writeFile`,
            { current_revision: preFile.revision },
          );
        }
        if (input.expectedRevision === undefined || preFile.revision !== input.expectedRevision) {
          throw new VellumError(
            "REVISION_CONFLICT",
            `File '${filename}' revision conflict: expected ${String(input.expectedRevision)}, current is ${preFile.revision}`,
            { current_revision: preFile.revision },
          );
        }
      } else if (input.expectedRevision !== undefined) {
        throw new VellumError("NOT_FOUND", `File '${filename}' does not exist in '${entryId}'`);
      }

      const maxBinaryBytes = nsConfig?.maxBinaryBytes ?? DEFAULT_MAX_BINARY_BYTES;
      const payload = await collectBinaryPayload(input.data, maxBinaryBytes);
      const blobKey = buildTenantBlobKey(actor.tenant, payload.sha256);

      // Content-addressed immutable upload (idempotent across retries & concurrent identical blobs)
      const existingBlob = await rt.blobs.head(blobKey);
      if (existingBlob.exists) {
        if (existingBlob.bytes !== undefined && existingBlob.bytes !== payload.bytes) {
          throw new VellumError(
            "STORAGE_UNAVAILABLE",
            `Existing blob '${blobKey}' size mismatch: expected ${payload.bytes}, got ${existingBlob.bytes}`,
          );
        }
      } else {
        await rt.blobs.put({
          key: blobKey,
          body: payload.buffer,
          contentType: mimeType,
          sha256: payload.sha256,
        });
      }
      txControl?.assertOpen();

      return runTx(async (tx) => {
        const entry = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const existing = await tx.getFile(actor.tenant, namespace, entryId, filename, true);
        if (existing && !existing.deletedAt) {
          if (existing.contentKind !== "binary") {
            throw new VellumError(
              "CONTENT_KIND_MISMATCH",
              `File '${filename}' is text; delete it before replacing with binary or use writeFile`,
              { current_revision: existing.revision },
            );
          }
          if (input.expectedRevision === undefined || existing.revision !== input.expectedRevision) {
            throw new VellumError(
              "REVISION_CONFLICT",
              `File '${filename}' revision conflict: expected ${String(input.expectedRevision)}, current is ${existing.revision}`,
              { current_revision: existing.revision },
            );
          }
        } else if (input.expectedRevision !== undefined) {
          throw new VellumError("NOT_FOUND", `File '${filename}' does not exist in '${entryId}'`);
        }

        const nowIso = rt.clock().toISOString();
        const nextRevision = existing ? existing.revision + 1 : 1;
        const nextSeq = existing && !existing.deletedAt ? existing.nextSeq : 1;
        const file: FileRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          contentKind: "binary",
          mimeType,
          sha256: payload.sha256,
          blobKey,
          body: "",
          revision: nextRevision,
          lines: 0,
          bytes: payload.bytes,
          nextSeq,
          deletedAt: null,
          createdAt: existing && !existing.deletedAt ? existing.createdAt : nowIso,
          updatedAt: nowIso,
          createdBy: existing && !existing.deletedAt ? existing.createdBy : actor.actor,
          updatedBy: actor.actor,
        };
        const snapshot: SnapshotRecord = {
          tenant: actor.tenant,
          namespace,
          entryId,
          filename,
          revision: nextRevision,
          contentKind: "binary",
          mimeType,
          sha256: payload.sha256,
          blobKey,
          body: "",
          lines: 0,
          bytes: payload.bytes,
          createdAt: file.createdAt,
          updatedAt: nowIso,
          createdBy: file.createdBy,
          updatedBy: actor.actor,
        };
        const tokenized = rt.search.tokenizeForIndex({
          title: entry.title,
          tags: entry.tags,
          body: filename,
        });

        let updateEntryActivity: { updatedAt: string; updatedBy: string } | undefined;
        if (!input.maintenance) {
          updateEntryActivity = { updatedAt: nowIso, updatedBy: actor.actor };
        }
        await tx.upsertFileAndSnapshot({ file, snapshot, tokenized, updateEntryActivity });

        return {
          entryId,
          namespace,
          filename,
          contentKind: "binary",
          mimeType,
          sha256: payload.sha256,
          revision: nextRevision,
          lines: 0,
          bytes: payload.bytes,
          updatedAt: nowIso,
          updatedBy: actor.actor,
        };
      });
    },

    async readBinaryFile(
      actor: ActorContext,
      entryId: string,
      filename: string,
      opts?: ReadBinaryFileOptions,
    ): Promise<BinaryFileReadResult> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      validateFilename(filename);
      if (!rt.blobs) {
        throw new VellumError("STORAGE_UNAVAILABLE", "Binary blob storage is not configured");
      }

      if (opts?.atRevision !== undefined) {
        validateExpectedRevision(opts.atRevision, "atRevision");
        const entry = await ops.getEntry(actor.tenant, namespace, entryId, true);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const snap = await ops.getSnapshot(actor.tenant, namespace, entryId, filename, opts.atRevision);
        if (!snap) {
          throw new VellumError("NOT_FOUND", `Snapshot '${filename}@${opts.atRevision}' not found`);
        }
        if (snap.contentKind !== "binary") {
          throw new VellumError(
            "CONTENT_KIND_MISMATCH",
            `Snapshot '${filename}@${opts.atRevision}' is text; use readFile`,
          );
        }
        if (!snap.blobKey || !snap.sha256) {
          throw new VellumError("STORAGE_UNAVAILABLE", `Binary snapshot '${filename}@${opts.atRevision}' has missing blob reference`);
        }
        const blob = await rt.blobs.get(snap.blobKey);
        if (!blob) {
          throw new VellumError("STORAGE_UNAVAILABLE", `Blob object missing for '${filename}@${opts.atRevision}'`);
        }
        if (blob.bytes >= 0 && blob.bytes !== snap.bytes) {
          await blob.stream.cancel().catch(() => {});
          throw new VellumError(
            "STORAGE_UNAVAILABLE",
            `Blob size mismatch for '${filename}@${opts.atRevision}': expected ${snap.bytes}, got ${blob.bytes}`,
          );
        }
        return {
          entryId,
          namespace,
          filename,
          contentKind: "binary",
          mimeType: snap.mimeType,
          sha256: snap.sha256,
          revision: snap.revision,
          bytes: snap.bytes,
          stream: verifyBinaryStream(blob.stream, snap.bytes, snap.sha256, `${filename}@${opts.atRevision}`),
          createdAt: snap.createdAt,
          updatedAt: snap.updatedAt,
          createdBy: snap.createdBy,
          updatedBy: snap.updatedBy,
        };
      }

      const entry = await ops.getEntry(actor.tenant, namespace, entryId, false);
      if (!entry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      const file = await ops.getFile(actor.tenant, namespace, entryId, filename, false);
      if (!file) {
        throw new VellumError("NOT_FOUND", `File '${filename}' not found in '${entryId}'`);
      }
      if (file.contentKind !== "binary") {
        throw new VellumError("CONTENT_KIND_MISMATCH", `File '${filename}' is text; use readFile`);
      }
      if (!file.blobKey || !file.sha256) {
        throw new VellumError("STORAGE_UNAVAILABLE", `Binary file '${filename}' has missing blob reference`);
      }
      const blob = await rt.blobs.get(file.blobKey);
      if (!blob) {
        throw new VellumError("STORAGE_UNAVAILABLE", `Blob object missing for '${filename}'`);
      }
      if (blob.bytes >= 0 && blob.bytes !== file.bytes) {
        await blob.stream.cancel().catch(() => {});
        throw new VellumError(
          "STORAGE_UNAVAILABLE",
          `Blob size mismatch for '${filename}': expected ${file.bytes}, got ${blob.bytes}`,
        );
      }
      return {
        entryId,
        namespace,
        filename,
        contentKind: "binary",
        mimeType: file.mimeType,
        sha256: file.sha256,
        revision: file.revision,
        bytes: file.bytes,
        stream: verifyBinaryStream(blob.stream, file.bytes, file.sha256, filename),
        createdAt: file.createdAt,
        updatedAt: file.updatedAt,
        createdBy: file.createdBy,
        updatedBy: file.updatedBy,
      };
    },

    async deleteFile(actor: ActorContext, entryId: string, filename: string, input: DeleteFileInput): Promise<void> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      assertWriteScope(actor);
      validateEntryId(entryId);
      validateFilename(filename);
      validateExpectedRevision(input.expectedRevision);

      await runTx(async (tx) => {
        const entry = await tx.getEntry(actor.tenant, namespace, entryId, false);
        if (!entry) {
          throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
        }
        const existing = await tx.getFile(actor.tenant, namespace, entryId, filename, false);
        if (!existing) {
          throw new VellumError("NOT_FOUND", `File '${filename}' not found in '${entryId}'`);
        }
        if (existing.revision !== input.expectedRevision) {
          throw new VellumError(
            "REVISION_CONFLICT",
            `File '${filename}' revision conflict: expected ${input.expectedRevision}, current is ${existing.revision}`,
            { current_revision: existing.revision },
          );
        }
        const nowIso = rt.clock().toISOString();
        let updateEntryActivity: { updatedAt: string; updatedBy: string } | undefined;
        if (!input.maintenance) {
          updateEntryActivity = { updatedAt: nowIso, updatedBy: actor.actor };
        }
        await tx.softDeleteFile(actor.tenant, namespace, entryId, filename, nowIso, actor.actor, updateEntryActivity);
      });
    },

    async listSnapshots(actor: ActorContext, entryId: string, filename: string): Promise<SnapshotMetaRecord[]> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      validateFilename(filename);
      const entry = await ops.getEntry(actor.tenant, namespace, entryId, true);
      if (!entry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      return ops.listSnapshots(actor.tenant, namespace, entryId, filename);
    },
  };
}

function toDocSummary(e: EntryRecord): DocSummaryRecord {
  return {
    tenant: e.tenant,
    namespace: e.namespace,
    id: e.id,
    title: e.title,
    archived: e.archived,
    tags: e.tags,
    meta: e.meta,
    metaRevision: e.revision,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    createdBy: e.createdBy,
    updatedBy: e.updatedBy,
  };
}

function createDocumentApi(
  rt: SharedRuntime,
  ops: DriverOps,
  inTx: boolean,
  rawNamespace: string,
  txControl?: {
    serialize: <T>(fn: () => Promise<T>) => Promise<T>;
    assertOpen: () => void;
  },
): DocumentAPI {
  const namespace = validateNamespace(rawNamespace);
  const defaultFilename = validateFilename(rt.namespaces[namespace]?.defaultFilename ?? DEFAULT_SINGLE_FILENAME);
  const entryApi = createEntryApi(rt, ops, inTx, namespace, txControl);

  return {
    namespace,

    async createDoc(actor: ActorContext, input: CreateDocInput): Promise<DocRecord> {
      const { entry } = await entryApi.createEntry(actor, {
        id: input.id,
        title: input.title,
        tags: input.tags,
        meta: input.meta,
        archived: input.archived,
        initialFiles: [{ filename: defaultFilename, body: input.body }],
      });
      const file = await entryApi.readFile(actor, entry.id, defaultFilename, { maxLines: Number.MAX_SAFE_INTEGER, maxBytes: Number.MAX_SAFE_INTEGER });
      return {
        ...toDocSummary(entry),
        bodyRevision: file.revision,
        body: file.body,
        lines: file.lines,
        totalLines: file.totalLines,
        bytes: file.bytes,
        startLine: file.startLine,
        endLine: file.endLine,
        hasMore: file.hasMore,
      };
    },

    async getDoc(actor: ActorContext, id: string, opts?: ReadFileOptions): Promise<DocRecord | null> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(id);

      const includeDeleted = opts?.atRevision !== undefined;
      const entry = await ops.getEntry(actor.tenant, namespace, id, includeDeleted);
      if (!entry) return null;
      const file = await entryApi.readFile(actor, id, defaultFilename, opts);
      return {
        ...toDocSummary(entry),
        bodyRevision: file.revision,
        body: file.body,
        lines: file.lines,
        totalLines: file.totalLines,
        bytes: file.bytes,
        startLine: file.startLine,
        endLine: file.endLine,
        hasMore: file.hasMore,
      };
    },

    async getDocByTitle(actor: ActorContext, title: string): Promise<DocRecord | null> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      const validTitle = validateTitle(title);
      const entry = await ops.getEntryByTitle(actor.tenant, namespace, validTitle);
      if (!entry) return null;
      const file = await entryApi.readFile(actor, entry.id, defaultFilename);
      return {
        ...toDocSummary(entry),
        bodyRevision: file.revision,
        body: file.body,
        lines: file.lines,
        totalLines: file.totalLines,
        bytes: file.bytes,
        startLine: file.startLine,
        endLine: file.endLine,
        hasMore: file.hasMore,
      };
    },

    async updateDocMeta(actor: ActorContext, id: string, input: UpdateEntryInput): Promise<DocSummaryRecord> {
      const updated = await entryApi.updateEntry(actor, id, input);
      return toDocSummary(updated);
    },

    async writeDocBody(actor: ActorContext, id: string, input: WriteFileInput): Promise<DocBodyReceipt> {
      const r = await entryApi.writeFile(actor, id, defaultFilename, input);
      return {
        id: r.entryId,
        namespace: r.namespace,
        bodyRevision: r.revision,
        lines: r.lines,
        bytes: r.bytes,
        updatedAt: r.updatedAt,
        updatedBy: r.updatedBy,
      };
    },

    async editDocBody(actor: ActorContext, id: string, input: EditFileInput): Promise<DocBodyReceipt> {
      const r = await entryApi.editFile(actor, id, defaultFilename, input);
      return {
        id: r.entryId,
        namespace: r.namespace,
        bodyRevision: r.revision,
        lines: r.lines,
        bytes: r.bytes,
        updatedAt: r.updatedAt,
        updatedBy: r.updatedBy,
      };
    },

    async deleteDoc(actor: ActorContext, id: string, input: { expectedMetaRevision: number }): Promise<void> {
      await entryApi.deleteEntry(actor, id, { expectedRevision: input.expectedMetaRevision });
    },

    async listDocs(actor: ActorContext, filter?: ListEntriesFilter): Promise<ListDocsResult> {
      const res = await entryApi.listEntries(actor, filter);
      return {
        items: res.items.map(toDocSummary),
        nextCursor: res.nextCursor,
      };
    },

    async listSnapshots(actor: ActorContext, id: string): Promise<SnapshotMetaRecord[]> {
      return entryApi.listSnapshots(actor, id, defaultFilename);
    },
  };
}

function createSearchFn(rt: SharedRuntime, ops: DriverOps) {
  return async function search(actor: ActorContext, options: SearchOptions): Promise<SearchResult> {
    validateActorContext(actor);
    if (options.metaFilter !== undefined) validateMetaObject(options.metaFilter, "metaFilter");
    if (options.entryId !== undefined) validateEntryId(options.entryId);

    let targetNamespaces: string[] | null = null;
    if (options.namespace !== undefined) {
      const requested = Array.isArray(options.namespace) ? [...options.namespace] : [options.namespace];
      if (requested.length === 0) {
        throw new VellumError("INVALID_INPUT", "namespace array must not be empty", { field: "namespace" });
      }
      for (const ns of requested) {
        validateNamespace(ns);
        assertNamespaceAllowed(actor, ns);
      }
      targetNamespaces = requested;
    } else if (actor.namespaces && actor.namespaces.length > 0) {
      targetNamespaces = [...actor.namespaces];
    }

    const query = typeof options.query === "string" ? options.query : "";
    const tokens = rt.search.tokenizeQuery(query);
    const items = await ops.searchFiles({
      tenant: actor.tenant,
      namespaces: targetNamespaces,
      entryId: options.entryId,
      query,
      tokens,
      degraded: rt.search.degraded,
      includeArchived: Boolean(options.includeArchived),
      tag: options.tag,
      metaFilter: options.metaFilter,
      limit: options.limit ?? 50,
    });

    return {
      mode: rt.search.mode,
      degraded: rt.search.degraded,
      degradedReason: rt.search.degradedReason,
      items,
    };
  };
}

function createTokenApi(rt: SharedRuntime): TokenAPI {
  return {
    async issue(input: IssueTokenInput): Promise<IssuedToken> {
      const tenant = validateTenant(input.tenant);
      const actor = validateActorName(input.actor);
      if (input.scope !== "read" && input.scope !== "write") {
        throw new VellumError("INVALID_INPUT", "scope must be 'read' or 'write'", { field: "scope" });
      }
      let namespaces: string[] | null = null;
      if (input.namespaces !== undefined) {
        if (!Array.isArray(input.namespaces) || input.namespaces.length === 0) {
          throw new VellumError("INVALID_INPUT", "namespaces must be a non-empty array when provided", {
            field: "namespaces",
          });
        }
        namespaces = [...new Set(input.namespaces.map((n) => validateNamespace(n)))];
      }
      if (input.ttlMs !== undefined && input.ttlMs !== null && (!(typeof input.ttlMs === "number") || input.ttlMs <= 0)) {
        throw new VellumError("INVALID_INPUT", "ttlMs must be a positive number or null", { field: "ttlMs" });
      }
      const label = input.label ?? "";
      assertNoNul(label, "label");

      const now = rt.clock();
      const createdAt = now.toISOString();
      const expiresAt = input.ttlMs ? new Date(now.getTime() + input.ttlMs).toISOString() : null;
      const id = `tk_${randomBytes(6).toString("hex")}`;
      const plaintext = `vlm_${id}_${randomBytes(24).toString("hex")}`;
      const tokenHash = sha256Hex(plaintext);

      await rt.driver.insertToken({
        id,
        tokenHash,
        tenant,
        actor,
        scope: input.scope,
        namespaces,
        label,
        createdAt,
        expiresAt,
        revokedAt: null,
      });

      return {
        id,
        token: plaintext,
        record: {
          id,
          tenant,
          actor,
          scope: input.scope,
          namespaces,
          label,
          createdAt,
          expiresAt,
          revokedAt: null,
        },
      };
    },

    async resolve(plaintextToken: string | null | undefined): Promise<ActorContext> {
      if (!plaintextToken || typeof plaintextToken !== "string") {
        throw new VellumError("UNAUTHORIZED", "Missing bearer token");
      }
      const rec = await rt.driver.findTokenByHash(sha256Hex(plaintextToken));
      if (!rec || rec.revokedAt !== null) {
        throw new VellumError("UNAUTHORIZED", "Invalid or revoked token");
      }
      if (rec.expiresAt !== null && Date.parse(rec.expiresAt) <= rt.clock().getTime()) {
        throw new VellumError("TOKEN_EXPIRED", `Token expired at ${rec.expiresAt}`, { expired_at: rec.expiresAt });
      }
      return {
        tenant: rec.tenant,
        actor: rec.actor,
        scope: rec.scope,
        ...(rec.namespaces ? { namespaces: rec.namespaces } : {}),
      };
    },

    async revoke(tokenId: string): Promise<{ id: string; revoked: boolean }> {
      if (typeof tokenId !== "string" || tokenId.trim().length === 0) {
        throw new VellumError("INVALID_INPUT", "tokenId is required", { field: "tokenId" });
      }
      const revoked = await rt.driver.revokeToken(tokenId, rt.clock().toISOString());
      return { id: tokenId, revoked };
    },

    async list(filter?: { tenant?: string; actor?: string }): Promise<TokenSummary[]> {
      if (filter?.tenant) validateTenant(filter.tenant);
      return rt.driver.listTokens(filter);
    },
  };
}

export async function openVellum(options: VellumOptions): Promise<Vellum> {
  if (!options || !options.storage) {
    throw new VellumError("INVALID_INPUT", "options.storage is required", { field: "storage" });
  }

  const namespaces: Record<string, NamespaceConfig> = {};
  if (options.namespaces) {
    for (const [ns, cfg] of Object.entries(options.namespaces)) {
      validateNamespace(ns);
      if (cfg.defaultFilename !== undefined) validateFilename(cfg.defaultFilename);
      namespaces[ns] = { ...cfg };
    }
  }

  const driver: StorageDriver =
    options.storage.driver === "sqlite"
      ? new SqliteDriver(options.storage.path)
      : new PostgresDriver({
          connectionString: options.storage.connectionString,
          schema: options.storage.schema,
          poolMax: options.storage.poolMax,
        });

  const blobs = resolveBlobStore(options.blobs);

  await driver.init();

  const rt: SharedRuntime = {
    driver,
    blobs,
    namespaces,
    search: options.search ?? new JiebaSearchBackend(),
    clock: options.clock ?? (() => new Date()),
  };

  const makeTxSurface = (
    ops: DriverOps,
    inTx: boolean,
  ): { surface: VellumTx; seal: (mode: "commit" | "abort") => Promise<void> } => {
    let accepting = true;
    let closed = false;
    let drainingForCommit = false;
    let hasInFlightError = false;
    let inFlightError: unknown = undefined;
    let txTail: Promise<void> = Promise.resolve();
    const assertOpen = () => {
      if (closed) {
        throw new VellumError("INVALID_INPUT", "Transaction has already ended");
      }
    };
    const assertAccepting = () => {
      if (!accepting || closed) {
        throw new VellumError("INVALID_INPUT", "Transaction has already ended");
      }
    };
    const txControl = inTx
      ? {
          assertOpen: assertAccepting,
          serialize<T>(fn: () => Promise<T>): Promise<T> {
            assertAccepting();
            const prev = txTail;
            let release!: () => void;
            txTail = new Promise<void>((resolve) => {
              release = resolve;
            });
            return prev.then(async () => {
              try {
                assertAccepting();
                try {
                  return await fn();
                } catch (err) {
                  if (drainingForCommit && !hasInFlightError) {
                    hasInFlightError = true;
                    inFlightError = err;
                  }
                  throw err;
                }
              } finally {
                release();
              }
            });
          },
        }
      : undefined;
    const guardedOps: DriverOps = inTx
      ? new Proxy(ops, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (typeof val !== "function") return val;
            return (...args: unknown[]) => {
              assertOpen();
              return (val as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        })
      : ops;
    const wrapPublicApi = <T extends object>(api: T): T =>
      inTx
        ? new Proxy(api, {
            get(target, prop, receiver) {
              const val = Reflect.get(target, prop, receiver);
              if (typeof val !== "function") return val;
              return async (...args: unknown[]) => {
                assertAccepting();
                return await (val as (...a: unknown[]) => unknown).apply(target, args);
              };
            },
          })
        : api;
    const rawSearch = createSearchFn(rt, guardedOps);
    return {
      surface: {
        entries: (ns: string) => wrapPublicApi(createEntryApi(rt, guardedOps, inTx, ns, txControl)),
        docs: (ns: string) => wrapPublicApi(createDocumentApi(rt, guardedOps, inTx, ns, txControl)),
        search: inTx
          ? async (actor, input) => {
              assertAccepting();
              return await rawSearch(actor, input);
            }
          : rawSearch,
      },
      async seal(mode: "commit" | "abort") {
        accepting = false;
        if (mode === "abort") {
          closed = true;
          await txTail;
          return;
        }
        drainingForCommit = true;
        try {
          await txTail;
        } finally {
          closed = true;
        }
        if (hasInFlightError) {
          throw inFlightError;
        }
      },
    };
  };

  const rootSurface = makeTxSurface(driver, false).surface;
  const tokens = createTokenApi(rt);

  return {
    driver: driver.kind,
    tokens,
    ...rootSurface,

    async withTransaction<T>(fn: (tx: VellumTx) => Promise<T>): Promise<T> {
      return driver.withTransaction(async (txOps) => {
        const txHandle = makeTxSurface(txOps, true);
        let result: T;
        try {
          result = await fn(txHandle.surface);
        } catch (err) {
          await txHandle.seal("abort");
          throw err;
        }
        await txHandle.seal("commit");
        return result;
      });
    },

    async rebuildSearchIndex(): Promise<{ indexedFiles: number }> {
      const indexedFiles = await driver.rebuildSearchIndex((fields) => rt.search.tokenizeForIndex(fields));
      return { indexedFiles };
    },

    async listReferencedBlobKeys(filter?: { tenant?: string }): Promise<Set<string>> {
      if (filter?.tenant) validateTenant(filter.tenant);
      return driver.listReferencedBlobKeys(filter);
    },

    exportRows(filter?: { tenant?: string; namespace?: string; includeTokens?: boolean }): AsyncIterable<ExportRow> {
      if (filter?.tenant) validateTenant(filter.tenant);
      if (filter?.namespace) validateNamespace(filter.namespace);
      return driver.exportRows(filter);
    },

    async importRows(
      rows: AsyncIterable<ExportRow> | Iterable<ExportRow>,
      opts: ImportOptions = {},
    ): Promise<ImportReport> {
      async function* validatedStream(): AsyncIterable<ExportRow> {
        for await (const raw of rows) {
          yield validateExportRow(raw, rt.namespaces);
        }
      }
      return driver.importRows(
        validatedStream(),
        opts,
        (ns) => Boolean(rt.namespaces[ns]?.uniqueTitle),
        (fields) => rt.search.tokenizeForIndex(fields),
      );
    },

    async computeDigests(filter?: { tenant?: string; namespace?: string }): Promise<VerifyDigestReport> {
      if (filter?.tenant) validateTenant(filter.tenant);
      if (filter?.namespace) validateNamespace(filter.namespace);
      return driver.computeDigests(filter);
    },

    async close(): Promise<void> {
      try {
        await blobs?.close?.();
      } finally {
        await driver.close();
      }
    },
  };
}
