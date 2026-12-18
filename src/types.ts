export type VellumErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "REVISION_CONFLICT"
  | "TITLE_CONFLICT"
  | "EDIT_NOT_FOUND"
  | "EDIT_AMBIGUOUS"
  | "BINARY_FILE"
  | "CONTENT_KIND_MISMATCH"
  | "STORAGE_UNAVAILABLE"
  | "UNAUTHORIZED"
  | "TOKEN_EXPIRED"
  | "FORBIDDEN";

export interface VellumErrorDetails {
  field?: string;
  current_revision?: number;
  existing_id?: string;
  edit_index?: number;
  matching_lines?: number[];
  expired_at?: string;
  [key: string]: unknown;
}

export class VellumError extends Error {
  readonly code: VellumErrorCode;
  readonly details?: VellumErrorDetails;

  constructor(code: VellumErrorCode, message: string, details?: VellumErrorDetails) {
    super(message);
    this.name = "VellumError";
    this.code = code;
    this.details = details;
  }

  toPayload(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export type VellumDriverConfig =
  | { driver: "sqlite"; path: string }
  | { driver: "postgres"; connectionString: string; schema?: string; poolMax?: number };

export interface NamespaceConfig {
  /** Enforce unique live title per (tenant, namespace) */
  uniqueTitle?: boolean;
  /** Default filename for single-file DocumentAPI (default: "content.md") */
  defaultFilename?: string;
  /** Maximum UTF-8 byte length per text file body (default: 1 MiB) */
  maxBodyBytes?: number;
  /** Maximum byte length per binary file payload (default: 100 MiB) */
  maxBinaryBytes?: number;
}

export type FileContentKind = "text" | "binary";

export interface S3BlobStoreConfig {
  driver: "s3";
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional object key prefix inside the bucket */
  prefix?: string;
  /** True for path-style S3 (RustFS/MinIO/SeaweedFS); false for virtual-hosted S3 (AWS/Volcengine TOS) */
  forcePathStyle?: boolean;
}

export interface BlobPutInput {
  key: string;
  body: Uint8Array;
  contentType: string;
  sha256: string;
}

export interface BlobGetResult {
  stream: ReadableStream<Uint8Array>;
  bytes: number;
  contentType?: string;
}

export interface BlobStore {
  readonly kind: string;
  put(input: BlobPutInput): Promise<void>;
  get(key: string): Promise<BlobGetResult | null>;
  head(key: string): Promise<{ exists: boolean; bytes?: number }>;
  delete(key: string): Promise<void>;
  listKeys?(prefix?: string): AsyncIterable<{ key: string; bytes: number; lastModified?: string }>;
  close?(): Promise<void>;
}

export interface TokenizedDoc {
  title: string;
  tags: string;
  body: string;
}

export interface SearchBackend {
  readonly mode: string;
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  tokenizeForIndex(fields: { title: string; tags: string[]; body: string }): TokenizedDoc;
  tokenizeQuery(query: string): string[];
}

export interface VellumOptions {
  storage: VellumDriverConfig;
  blobs?: BlobStore | S3BlobStoreConfig;
  namespaces?: Record<string, NamespaceConfig>;
  search?: SearchBackend;
  clock?: () => Date;
}

export type TokenScope = "read" | "write";

export interface ActorContext {
  tenant: string;
  actor: string;
  scope: TokenScope;
  /** Optional namespace allowlist; undefined permits all namespaces in the tenant */
  namespaces?: readonly string[];
}

export interface EntryRecord {
  tenant: string;
  namespace: string;
  id: string;
  title: string;
  archived: boolean;
  tags: string[];
  meta: Record<string, unknown>;
  revision: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface FileMetaRecord {
  tenant: string;
  namespace: string;
  entryId: string;
  filename: string;
  contentKind: FileContentKind;
  mimeType: string;
  sha256: string | null;
  revision: number;
  lines: number;
  bytes: number;
  nextSeq: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface FileRecord extends FileMetaRecord {
  body: string;
  blobKey: string | null;
}

export interface FileReadResult {
  entryId: string;
  namespace: string;
  filename: string;
  contentKind: "text";
  mimeType: string;
  revision: number;
  body: string;
  lines: number;
  totalLines: number;
  bytes: number;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface BinaryFileReadResult {
  entryId: string;
  namespace: string;
  filename: string;
  contentKind: "binary";
  mimeType: string;
  sha256: string;
  revision: number;
  bytes: number;
  stream: ReadableStream<Uint8Array>;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface FileWriteReceipt {
  entryId: string;
  namespace: string;
  filename: string;
  contentKind: FileContentKind;
  mimeType: string;
  sha256: string | null;
  revision: number;
  lines: number;
  bytes: number;
  updatedAt: string;
  updatedBy: string;
}

export interface SnapshotMetaRecord {
  entryId: string;
  namespace: string;
  filename: string;
  contentKind: FileContentKind;
  mimeType: string;
  sha256: string | null;
  revision: number;
  lines: number;
  bytes: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface SnapshotRecord extends SnapshotMetaRecord {
  tenant: string;
  body: string;
  blobKey: string | null;
}

export interface EditOp {
  old: string;
  new: string;
}

export interface InitialFileInput {
  filename: string;
  body: string;
}

export interface CreateEntryInput {
  id?: string;
  title: string;
  tags?: string[];
  meta?: Record<string, unknown>;
  archived?: boolean;
  initialFiles?: InitialFileInput[];
}

export interface CreateEntryResult {
  entry: EntryRecord;
  files: FileWriteReceipt[];
}

export interface UpdateEntryInput {
  expectedRevision: number;
  title?: string;
  tags?: string[];
  meta?: Record<string, unknown>;
  metaMerge?: Record<string, unknown>;
  archived?: boolean;
  maintenance?: boolean;
}

export interface ListEntriesFilter {
  archived?: boolean;
  includeArchived?: boolean;
  tag?: string;
  metaFilter?: Record<string, unknown>;
  updatedSince?: string;
  limit?: number;
  cursor?: string;
}

export interface ListEntriesResult {
  items: EntryRecord[];
  nextCursor: string | null;
}

export interface ReadFileOptions {
  startLine?: number;
  endLine?: number;
  maxLines?: number;
  maxBytes?: number;
  atRevision?: number;
}

export interface WriteFileInput {
  body: string;
  expectedRevision?: number;
  maintenance?: boolean;
}

export interface EditFileInput {
  edits: EditOp[];
  expectedRevision: number;
  maintenance?: boolean;
}

export interface AppendFileInput {
  format: (seq: number, now: Date) => string;
  validate?: (currentBody: string) => void;
  maintenance?: boolean;
}

export interface AppendFileResult {
  receipt: FileWriteReceipt;
  seq: number;
}

export interface DeleteFileInput {
  expectedRevision: number;
  maintenance?: boolean;
}

export interface ListFilesOptions {
  includeDeleted?: boolean;
  prefix?: string;
}

export interface WriteBinaryFileInput {
  data: Uint8Array | AsyncIterable<Uint8Array>;
  mimeType?: string;
  expectedRevision?: number;
  maintenance?: boolean;
}

export interface ReadBinaryFileOptions {
  atRevision?: number;
}

export interface EntryAPI {
  readonly namespace: string;
  createEntry(actor: ActorContext, input: CreateEntryInput): Promise<CreateEntryResult>;
  getEntry(actor: ActorContext, entryId: string, opts?: { includeDeleted?: boolean }): Promise<EntryRecord | null>;
  updateEntry(actor: ActorContext, entryId: string, input: UpdateEntryInput): Promise<EntryRecord>;
  deleteEntry(actor: ActorContext, entryId: string, input: { expectedRevision: number }): Promise<void>;
  listEntries(actor: ActorContext, filter?: ListEntriesFilter): Promise<ListEntriesResult>;

  listFiles(actor: ActorContext, entryId: string, opts?: ListFilesOptions): Promise<FileMetaRecord[]>;
  getFileMeta(actor: ActorContext, entryId: string, filename: string, opts?: { includeDeleted?: boolean }): Promise<FileMetaRecord | null>;
  readFile(actor: ActorContext, entryId: string, filename: string, opts?: ReadFileOptions): Promise<FileReadResult>;
  writeFile(actor: ActorContext, entryId: string, filename: string, input: WriteFileInput): Promise<FileWriteReceipt>;
  editFile(actor: ActorContext, entryId: string, filename: string, input: EditFileInput): Promise<FileWriteReceipt>;
  appendFile(actor: ActorContext, entryId: string, filename: string, input: AppendFileInput): Promise<AppendFileResult>;
  writeBinaryFile(actor: ActorContext, entryId: string, filename: string, input: WriteBinaryFileInput): Promise<FileWriteReceipt>;
  readBinaryFile(actor: ActorContext, entryId: string, filename: string, opts?: ReadBinaryFileOptions): Promise<BinaryFileReadResult>;
  deleteFile(actor: ActorContext, entryId: string, filename: string, input: DeleteFileInput): Promise<void>;
  listSnapshots(actor: ActorContext, entryId: string, filename: string): Promise<SnapshotMetaRecord[]>;
}

export interface DocRecord {
  tenant: string;
  namespace: string;
  id: string;
  title: string;
  archived: boolean;
  tags: string[];
  meta: Record<string, unknown>;
  metaRevision: number;
  bodyRevision: number;
  body: string;
  lines: number;
  totalLines: number;
  bytes: number;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface DocSummaryRecord {
  tenant: string;
  namespace: string;
  id: string;
  title: string;
  archived: boolean;
  tags: string[];
  meta: Record<string, unknown>;
  metaRevision: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface CreateDocInput {
  id?: string;
  title: string;
  body: string;
  tags?: string[];
  meta?: Record<string, unknown>;
  archived?: boolean;
}

export interface DocBodyReceipt {
  id: string;
  namespace: string;
  bodyRevision: number;
  lines: number;
  bytes: number;
  updatedAt: string;
  updatedBy: string;
}

export interface ListDocsResult {
  items: DocSummaryRecord[];
  nextCursor: string | null;
}

export interface DocumentAPI {
  readonly namespace: string;
  createDoc(actor: ActorContext, input: CreateDocInput): Promise<DocRecord>;
  getDoc(actor: ActorContext, id: string, opts?: ReadFileOptions): Promise<DocRecord | null>;
  getDocByTitle(actor: ActorContext, title: string): Promise<DocRecord | null>;
  updateDocMeta(actor: ActorContext, id: string, input: UpdateEntryInput): Promise<DocSummaryRecord>;
  writeDocBody(actor: ActorContext, id: string, input: WriteFileInput): Promise<DocBodyReceipt>;
  editDocBody(actor: ActorContext, id: string, input: EditFileInput): Promise<DocBodyReceipt>;
  deleteDoc(actor: ActorContext, id: string, input: { expectedMetaRevision: number }): Promise<void>;
  listDocs(actor: ActorContext, filter?: ListEntriesFilter): Promise<ListDocsResult>;
  listSnapshots(actor: ActorContext, id: string): Promise<SnapshotMetaRecord[]>;
}

export interface SearchOptions {
  namespace?: string | readonly string[];
  entryId?: string;
  query: string;
  includeArchived?: boolean;
  tag?: string;
  metaFilter?: Record<string, unknown>;
  limit?: number;
}

export interface SearchHit {
  namespace: string;
  entryId: string;
  title: string;
  filename: string;
  line: number;
  snippet: string;
  score: number;
  fileRevision: number;
  lines: number;
  bytes: number;
}

export interface SearchResult {
  mode: string;
  degraded: boolean;
  degradedReason: string | null;
  items: SearchHit[];
}

export interface IssueTokenInput {
  tenant: string;
  actor: string;
  scope: TokenScope;
  namespaces?: readonly string[];
  label?: string;
  ttlMs?: number | null;
}

export interface TokenSummary {
  id: string;
  tenant: string;
  actor: string;
  scope: TokenScope;
  namespaces: string[] | null;
  label: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface IssuedToken {
  id: string;
  token: string;
  record: TokenSummary;
}

export interface TokenAPI {
  issue(input: IssueTokenInput): Promise<IssuedToken>;
  resolve(plaintextToken: string | null | undefined): Promise<ActorContext>;
  revoke(tokenId: string): Promise<{ id: string; revoked: boolean }>;
  list(filter?: { tenant?: string; actor?: string }): Promise<TokenSummary[]>;
}

/** Lossless NDJSON export/import record for cross-driver and production migrations */
export interface ExportSnapshotRow {
  revision: number;
  contentKind?: FileContentKind;
  mimeType?: string;
  sha256?: string | null;
  blobKey?: string | null;
  body: string;
  lines: number;
  bytes: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export interface ExportFileRow {
  filename: string;
  contentKind?: FileContentKind;
  mimeType?: string;
  sha256?: string | null;
  blobKey?: string | null;
  body: string;
  revision: number;
  lines: number;
  bytes: number;
  nextSeq: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  snapshots: ExportSnapshotRow[];
}

export interface ExportEntryRow {
  kind: "entry";
  tenant: string;
  namespace: string;
  id: string;
  title: string;
  archived: boolean;
  tags: string[];
  meta: Record<string, unknown>;
  revision: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  files: ExportFileRow[];
}

export interface ExportTokenRow {
  kind: "token";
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

export type ExportRow = ExportEntryRow | ExportTokenRow;

export interface ImportOptions {
  dryRun?: boolean;
  skipExisting?: boolean;
}

export interface ImportReport {
  dryRun: boolean;
  entriesImported: number;
  entriesSkipped: number;
  filesImported: number;
  snapshotsImported: number;
  tokensImported: number;
  tokensSkipped: number;
}

export interface VerifyDigestReport {
  entries: number;
  files: number;
  snapshots: number;
  /** Per (tenant, namespace, entryId, filename) SHA-256 of latest body + revision */
  fileDigests: Record<string, { revision: number; deleted: boolean; sha256: string; nextSeq: number }>;
  snapshotDigests: Record<string, string>;
}

export interface VellumTx {
  entries(namespace: string): EntryAPI;
  docs(namespace: string): DocumentAPI;
  search(actor: ActorContext, options: SearchOptions): Promise<SearchResult>;
}

export interface Vellum extends VellumTx {
  readonly driver: "sqlite" | "postgres";
  readonly tokens: TokenAPI;
  withTransaction<T>(fn: (tx: VellumTx) => Promise<T>): Promise<T>;
  rebuildSearchIndex(): Promise<{ indexedFiles: number }>;
  listReferencedBlobKeys(filter?: { tenant?: string }): Promise<Set<string>>;
  exportRows(filter?: { tenant?: string; namespace?: string; includeTokens?: boolean }): AsyncIterable<ExportRow>;
  importRows(rows: AsyncIterable<ExportRow> | Iterable<ExportRow>, opts?: ImportOptions): Promise<ImportReport>;
  computeDigests(filter?: { tenant?: string; namespace?: string }): Promise<VerifyDigestReport>;
  close(): Promise<void>;
}
