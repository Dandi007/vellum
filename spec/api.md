**简体中文** | [English](./api.en.md)

# Vellum 嵌入式 TypeScript API 规范（v1）

> 本规范定义 `Dandi007/vellum` 作为进程内 TypeScript 核心库的公共接口、错误码、事务边界与可插拔检索抽象。

---

## 1. 初始化与配置

```ts
export type VellumDriverConfig =
  | { driver: "sqlite"; path: string }
  | { driver: "postgres"; connectionString: string; schema?: string; poolMax?: number };

export interface NamespaceConfig {
  /** 同租户存活记录标题唯一（如 wiki 为 true，case 为 false） */
  uniqueTitle?: boolean;
  /** 单文件模式默认文件名（默认 "content.md"） */
  defaultFilename?: string;
  /** 单文本文件正文 UTF-8 字节上限（默认 1 MiB） */
  maxBodyBytes?: number;
  /** 单二进制文件字节上限（默认 100 MiB） */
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

- `openVellum()` 自动执行幂等 Schema 初始化与必要索引校验，返回 `Vellum` 实例；进程退出时调用 `await vellum.close()` 优雅释放连接池或 SQLite 句柄。
- PostgreSQL 驱动支持可选 `schema`（默认 `public`），便于共享 PG 实例时按需逻辑分库。

---

## 2. 身份上下文（`ActorContext`）

所有数据读写与检索方法都显式接收 `actor: ActorContext`：

```ts
export type TokenScope = "read" | "write";

export interface ActorContext {
  tenant: string;
  actor: string;
  scope: TokenScope;
  /** 可选命名空间白名单；undefined 表示允许该租户下所有命名空间 */
  namespaces?: readonly string[];
}
```

- 写操作若 `actor.scope !== "write"` 直接抛出 `FORBIDDEN`；
- 若 `actor.namespaces` 非空且不包含目标 `namespace`，无论读写均抛出 `FORBIDDEN`。

---

## 3. 多文件 API（`EntryAPI`）

面向 `Case` 等多文件聚合业务（通过 `vellum.entries(namespace)` 获取绑定了命名空间的客户端）：

### 3.1 Entry 元数据操作
- `createEntry(actor, input)`: `{ id?, title, tags?, meta?, archived?, initialFiles? }` → `{ entry, files }`（支持同事务初始化多个文件）
- `getEntry(actor, entryId, opts?)`: `{ includeDeleted? }` → `EntryRecord | null`
- `updateEntry(actor, entryId, input)`: `{ expectedRevision, title?, tags?, meta?, metaMerge?, archived?, maintenance? }` → `EntryRecord`
  - `meta` 整对象替换；`metaMerge` 浅合并（键值为 `null` 表示删除该键），二者互斥。
- `deleteEntry(actor, entryId, input)`: `{ expectedRevision }` → 软删 `entry` 及其存活文件（快照保留）
- `listEntries(actor, filter?)`: `{ archived?, includeArchived?, tag?, metaFilter?, updatedSince?, limit?, cursor? }` → `{ items: EntryRecord[], nextCursor: string | null }`
  - `metaFilter` 支持等值与数组包含匹配（PG 直接下推 `JSONB @>` 走 GIN 索引）。

### 3.2 File 正文、二进制与版本操作
- `listFiles(actor, entryId, opts?)`: `{ includeDeleted?, prefix? }` → `FileMetaRecord[]`（不含 `body`，返回 `filename / contentKind / mimeType / sha256 / revision / lines / bytes / updatedAt / updatedBy`；`prefix` 按字面前缀过滤虚拟路径）
- `getFileMeta(actor, entryId, filename, opts?)` → `FileMetaRecord | null`（轻量检查文件类型与版本元数据，不拉正文或 S3 对象）
- `readFile(actor, entryId, filename, opts?)`: `{ startLine?, endLine?, maxLines?, maxBytes?, atRevision? }` → `FileReadResult`（仅纯文本；命中二进制文件抛 `BINARY_FILE`）
- `writeFile(actor, entryId, filename, input)`: `{ body, expectedRevision?, maintenance? }` → `FileWriteReceipt`（新建不传 `expectedRevision`，已有文件必传；覆盖存活二进制文件抛 `CONTENT_KIND_MISMATCH`）
- `editFile(actor, entryId, filename, input)`: `{ edits: EditOp[], expectedRevision, maintenance? }` → `FileWriteReceipt`（二进制文件抛 `BINARY_FILE`）
- `appendFile(actor, entryId, filename, input)`: `{ format: (seq: number, now: Date) => string, validate?: (currentBody: string) => void, maintenance? }` → `{ receipt: FileWriteReceipt, seq: number }`
  - 通过回调把**业务格式与校验**留在上层，而**事务锁与 `next_seq` 原子递增**由 Vellum 兜底（二进制文件抛 `BINARY_FILE`）。
- `writeBinaryFile(actor, entryId, filename, input)`: `{ data: Uint8Array | AsyncIterable<Uint8Array>, mimeType?, expectedRevision?, maintenance? }` → `FileWriteReceipt`（预检 CAS → 校验大小并算 SHA-256 → 幂等写入 S3 内容寻址键 → DB 事务复检 CAS 并原子落 `files`/`snapshots`）
- `readBinaryFile(actor, entryId, filename, opts?)`: `{ atRevision? }` → `BinaryFileReadResult`（含 `stream: ReadableStream<Uint8Array>`、`mimeType`、`sha256`、`bytes`；支持软删后按 `atRevision` 回溯）
- `deleteFile(actor, entryId, filename, input)`: `{ expectedRevision, maintenance? }` → 软删文件并留快照（统一适用于文本与二进制文件）
- `listSnapshots(actor, entryId, filename)` → 历史版本元数据清单（按 `revision DESC`）
- 根级维护接口：`vellum.listReferencedBlobKeys({ tenant? })` → 返回 `files ∪ snapshots` 引用的全部 `blob_key` 集合，供离线孤儿对象回收使用。

---

## 4. 单文件语法糖 API（`DocumentAPI`）

面向 `Memory Card`、`Wiki` 等单文件业务（通过 `vellum.docs(namespace)` 获取），内部自动映射到 `entries + defaultFilename`，上层完全无需处理 `filename`：

- `createDoc(actor, input)`: `{ id?, title, body, tags?, meta?, archived? }` → `DocRecord`
- `getDoc(actor, id, opts?)`: `{ startLine?, endLine?, maxLines?, maxBytes?, atRevision? }` → `DocReadResult | null`
- `getDocByTitle(actor, title)` → `DocRecord | null`（适合 Wiki `/p/:title` 路由解析）
- `updateDocMeta(actor, id, input)`: `{ expectedRevision, title?, tags?, meta?, metaMerge?, archived?, maintenance? }` → `DocMetaRecord`（独立推进 `metaRevision`，不撞正文锁）
- `writeDocBody(actor, id, input)`: `{ expectedRevision, body, maintenance? }` → `DocBodyReceipt`（独立推进 `bodyRevision`，不撞元数据锁）
- `editDocBody(actor, id, input)`: `{ expectedRevision, edits: EditOp[], maintenance? }` → `DocBodyReceipt`
- `deleteDoc(actor, id, input)`: `{ expectedMetaRevision }` → 软删文档（历史快照可按 `atRevision` 回溯）
- `listDocs(actor, filter?)` → `{ items: DocSummaryRecord[], nextCursor: string | null }`

> **双版本显式暴露**：`DocRecord` 同时返回 `metaRevision`（即 `entries.revision`）与 `bodyRevision`（即 `files.revision`），上层如 Wiki Web 收藏只校验 `metaRevision`，外置 Agent 改正文只校验 `bodyRevision`，真正做到互不冲突。

---

## 5. 事务、检索与 Token API

### 5.1 通用事务边界（`withTransaction`）
```ts
vellum.withTransaction<T>(fn: (tx: VellumTx) => Promise<T>): Promise<T>;
```
- SQLite 驱动通过串行写锁保证事务原子性与 `SQLITE_BUSY` 退避重试；
- PostgreSQL 驱动绑定单一 `PoolClient` 执行 `BEGIN ... COMMIT / ROLLBACK`，并支持行级锁（`SELECT ... FOR UPDATE`）确保高并发 `appendFile` 与 `CAS` 严格正确。

### 5.2 统一检索 API（`search`）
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
- 每条 `SearchHit` 返回 `{ namespace, entryId, title, filename, line, snippet, score, fileRevision, lines, bytes }`。

### 5.3 可插拔检索后端（`SearchBackend`）
```ts
export interface SearchBackend {
  readonly mode: string;
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  tokenizeForIndex(fields: { title: string; tags: string[]; body: string }): TokenizedDoc;
  tokenizeQuery(query: string): string[];
}
```
- Vellum 默认内置 `JiebaSearchBackend`；高级部署可注入自定义实现或直接扩展 PostgreSQL 侧检索查询。

### 5.4 Token 管理 API（`vellum.tokens`）
- `issue({ tenant, actor, scope, namespaces?, label?, ttlMs? })` → `{ id, token, record }`（明文 `token` 仅此一次返回）
- `resolve(plaintextToken)` → `ActorContext`（校验哈希、未吊销、未过期；失败抛 `UNAUTHORIZED` 或 `TOKEN_EXPIRED`）
- `revoke(tokenId)` → `{ id, revoked: boolean }`
- `list({ tenant?, actor? })` → `TokenSummary[]`（严禁包含 `token_hash` 或明文）

---

## 6. 规范错误码（`VellumErrorCode`）

所有业务失败统一抛出 `VellumError(code, message, details?)`：

| 错误码 | 触发场景 | 必带 `details` |
|---|---|---|
| `INVALID_INPUT` | 参数类型、长度、非法文件名、NUL 字节、空标题、超正文上限 | `{ field? }` |
| `NOT_FOUND` | `entry`、`file` 或目标 `atRevision` 快照不存在（含跨租户访问） | — |
| `REVISION_CONFLICT` | `expectedRevision` 不匹配或新建已存在文件 | `{ current_revision: number }` |
| `TITLE_CONFLICT` | `uniqueTitle: true` 命名空间下同租户存活标题重复 | `{ existing_id?: string }` |
| `EDIT_NOT_FOUND` | `editFile` / `editDocBody` 中某条 `old` 原文未找到 | `{ edit_index: number }` |
| `EDIT_AMBIGUOUS` | `editFile` / `editDocBody` 中某条 `old` 命中多处 | `{ edit_index: number, matching_lines: number[] }` |
| `BINARY_FILE` | 对二进制文件调用纯文本 `readFile` / `editFile` / `appendFile` | `{ content_kind?, mime_type?, bytes?, sha256?, revision? }` |
| `CONTENT_KIND_MISMATCH` | `writeFile` 试图覆盖存活二进制文件，或 `writeBinaryFile` / `readBinaryFile` 命中文本文件 | `{ current_revision? }` |
| `STORAGE_UNAVAILABLE` | 未配置 `blobs` 存储，或底层 S3 对象存储不可达/缺失对象 | — |
| `UNAUTHORIZED` | Token 缺失、无效或已吊销 | — |
| `TOKEN_EXPIRED` | Token 已过有效期 | `{ expired_at: string }` |
| `FORBIDDEN` | 只读凭据尝试写入，或凭据超出 `namespaces` 白名单 | — |
