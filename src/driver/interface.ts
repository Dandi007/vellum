import type {
  EntryRecord,
  ExportRow,
  FileMetaRecord,
  FileRecord,
  ImportOptions,
  ImportReport,
  ListEntriesFilter,
  ListEntriesResult,
  SearchHit,
  SnapshotMetaRecord,
  SnapshotRecord,
  TokenizedDoc,
  TokenScope,
  TokenSummary,
  VerifyDigestReport,
} from "../types.js";

export interface StoredTokenRecord extends TokenSummary {
  tokenHash: string;
}

export interface SearchFilesParams {
  tenant: string;
  namespaces: string[] | null;
  entryId?: string;
  query: string;
  tokens: string[];
  degraded: boolean;
  includeArchived: boolean;
  tag?: string;
  metaFilter?: Record<string, unknown>;
  limit: number;
}

export interface UpsertFileParams {
  file: FileRecord;
  snapshot: SnapshotRecord;
  tokenized: TokenizedDoc;
  updateEntryActivity?: { updatedAt: string; updatedBy: string };
}

export interface DriverOps {
  // Entries
  getEntry(tenant: string, namespace: string, id: string, includeDeleted?: boolean): Promise<EntryRecord | null>;
  getEntryByTitle(tenant: string, namespace: string, title: string): Promise<EntryRecord | null>;
  insertEntry(entry: EntryRecord, uniqueTitle: boolean): Promise<void>;
  updateEntry(
    entry: EntryRecord,
    uniqueTitle: boolean,
    reindexedFiles?: Array<{ filename: string; tokenized: TokenizedDoc }>,
  ): Promise<void>;
  softDeleteEntry(tenant: string, namespace: string, id: string, deletedAt: string, updatedBy: string): Promise<void>;
  touchEntryActivity(tenant: string, namespace: string, id: string, updatedAt: string, updatedBy: string): Promise<void>;
  listEntries(tenant: string, namespace: string, filter: ListEntriesFilter): Promise<ListEntriesResult>;

  // Files & Snapshots
  getFile(tenant: string, namespace: string, entryId: string, filename: string, includeDeleted?: boolean): Promise<FileRecord | null>;
  listFiles(
    tenant: string,
    namespace: string,
    entryId: string,
    includeDeleted?: boolean,
    prefix?: string,
  ): Promise<FileMetaRecord[]>;
  listFilesWithBody(tenant: string, namespace: string, entryId: string, includeDeleted?: boolean): Promise<FileRecord[]>;
  upsertFileAndSnapshot(params: UpsertFileParams): Promise<void>;
  softDeleteFile(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    deletedAt: string,
    updatedBy: string,
    updateEntryActivity?: { updatedAt: string; updatedBy: string },
  ): Promise<void>;
  getSnapshot(
    tenant: string,
    namespace: string,
    entryId: string,
    filename: string,
    revision: number,
  ): Promise<SnapshotRecord | null>;
  listSnapshots(tenant: string, namespace: string, entryId: string, filename: string): Promise<SnapshotMetaRecord[]>;

  // Search
  searchFiles(params: SearchFilesParams): Promise<SearchHit[]>;
}

export interface StorageDriver extends DriverOps {
  readonly kind: "sqlite" | "postgres";
  init(): Promise<void>;
  withTransaction<T>(fn: (tx: DriverOps) => Promise<T>): Promise<T>;
  rebuildSearchIndex(tokenize: (fields: { title: string; tags: string[]; body: string }) => TokenizedDoc): Promise<number>;

  // Tokens
  insertToken(rec: StoredTokenRecord): Promise<void>;
  findTokenByHash(tokenHash: string): Promise<StoredTokenRecord | null>;
  revokeToken(id: string, revokedAt: string): Promise<boolean>;
  listTokens(filter?: { tenant?: string; actor?: string }): Promise<TokenSummary[]>;

  // Streaming export / import / digests
  listReferencedBlobKeys(filter?: { tenant?: string }): Promise<Set<string>>;
  exportRows(filter?: { tenant?: string; namespace?: string; includeTokens?: boolean }): AsyncIterable<ExportRow>;
  importRows(
    rows: AsyncIterable<ExportRow> | Iterable<ExportRow>,
    opts: ImportOptions,
    resolveUniqueTitle: (namespace: string) => boolean,
    tokenize: (fields: { title: string; tags: string[]; body: string }) => TokenizedDoc,
  ): Promise<ImportReport>;
  computeDigests(filter?: { tenant?: string; namespace?: string }): Promise<VerifyDigestReport>;

  close(): Promise<void>;
}

export interface TokenHashHelpers {
  id: string;
  tokenHash: string;
  tenant: string;
  actor: string;
  scope: TokenScope;
  namespaces: string[] | null;
  label: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}
