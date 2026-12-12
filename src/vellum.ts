import { createHash, randomBytes } from "node:crypto";
import type { DriverOps, StorageDriver } from "./driver/interface.js";
import { PostgresDriver } from "./driver/postgres.js";
import { SqliteDriver } from "./driver/sqlite.js";
import { JiebaSearchBackend } from "./search.js";
import {
  VellumError,
  type ActorContext,
  type AppendFileInput,
  type AppendFileResult,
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
  type NamespaceConfig,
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
  type WriteFileInput,
} from "./types.js";
import {
  applyAtomicEdits,
  assertNoNul,
  DEFAULT_SINGLE_FILENAME,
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
  validateIsoTimestamp,
  validateMetaObject,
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
  namespaces: Record<string, NamespaceConfig>;
  search: SearchBackend;
  clock: () => Date;
}

function createEntryApi(rt: SharedRuntime, ops: DriverOps, inTx: boolean, rawNamespace: string): EntryAPI {
  const namespace = validateNamespace(rawNamespace);
  const nsConfig = rt.namespaces[namespace];
  const uniqueTitle = Boolean(nsConfig?.uniqueTitle);

  const runTx = <T>(fn: (tx: DriverOps) => Promise<T>): Promise<T> =>
    inTx ? fn(ops) : rt.driver.withTransaction(fn);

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
            tokenized: rt.search.tokenizeForIndex({ title, tags, body: f.body }),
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

    async listFiles(actor: ActorContext, entryId: string, opts?: { includeDeleted?: boolean }): Promise<FileMetaRecord[]> {
      validateActorContext(actor);
      assertNamespaceAllowed(actor, namespace);
      validateEntryId(entryId);
      const entry = await ops.getEntry(actor.tenant, namespace, entryId, Boolean(opts?.includeDeleted));
      if (!entry) {
        throw new VellumError("NOT_FOUND", `Entry '${entryId}' not found`);
      }
      return ops.listFiles(actor.tenant, namespace, entryId, Boolean(opts?.includeDeleted));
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
        const sliced = sliceLineRange(snap.body, opts);
        return {
          entryId,
          namespace,
          filename,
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
      const sliced = sliceLineRange(file.body, opts);
      return {
        entryId,
        namespace,
        filename,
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
            revision: nextRevision,
            lines: checked.lines,
            bytes: checked.bytes,
            updatedAt: nowIso,
            updatedBy: actor.actor,
          },
        };
      });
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

function createDocumentApi(rt: SharedRuntime, ops: DriverOps, inTx: boolean, rawNamespace: string): DocumentAPI {
  const namespace = validateNamespace(rawNamespace);
  const defaultFilename = validateFilename(rt.namespaces[namespace]?.defaultFilename ?? DEFAULT_SINGLE_FILENAME);
  const entryApi = createEntryApi(rt, ops, inTx, namespace);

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

  await driver.init();

  const rt: SharedRuntime = {
    driver,
    namespaces,
    search: options.search ?? new JiebaSearchBackend(),
    clock: options.clock ?? (() => new Date()),
  };

  const makeTxSurface = (ops: DriverOps, inTx: boolean): VellumTx => ({
    entries: (ns: string) => createEntryApi(rt, ops, inTx, ns),
    docs: (ns: string) => createDocumentApi(rt, ops, inTx, ns),
    search: createSearchFn(rt, ops),
  });

  const rootSurface = makeTxSurface(driver, false);
  const tokens = createTokenApi(rt);

  return {
    driver: driver.kind,
    tokens,
    ...rootSurface,

    async withTransaction<T>(fn: (tx: VellumTx) => Promise<T>): Promise<T> {
      return driver.withTransaction((txOps) => fn(makeTxSurface(txOps, true)));
    },

    async rebuildSearchIndex(): Promise<{ indexedFiles: number }> {
      const indexedFiles = await driver.rebuildSearchIndex((fields) => rt.search.tokenizeForIndex(fields));
      return { indexedFiles };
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
      await driver.close();
    },
  };
}
