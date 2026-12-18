**简体中文** | [English](./model.en.md)

# Vellum 数据模型与写门契约（v1）

> 本规范定义 Vellum 的 4 表关系模型、SQLite 与 PostgreSQL 16 的 Schema 等价要求、6 条核心写门不变量以及单库中文全文检索契约。

---

## 1. 隔离坐标：`(tenant, namespace, id)`

Vellum 中所有文档资产均按三级坐标唯一寻址：

| 维度 | 格式约束 | 职责 |
|---|---|---|
| `tenant` | 小写 kebab-case（`^[a-z0-9][a-z0-9-]{0,63}$`） | 多租户安全隔离边界；跨租户零可见、零可写 |
| `namespace` | 小写 kebab-case（`^[a-z0-9][a-z0-9-]{0,63}$`） | 产品/集合隔离边界（如 `case`、`memory`、`wiki`）；支持单库多产品共存 |
| `id` | 不可变字符串（≤ 128 字符，禁止空白与控制字符） | 实体唯一标识（支持上层自定义前缀生成，如 `c-xxxxxx` / `m-xxxxxx` / `w-xxxxxx`；`computeDigests` 键对 `id` 做百分号编码以避免与虚拟路径 `/` 碰撞） |

---

## 2. 四张核心表

### 2.1 `entries`（逻辑载体与业务元数据热表）

| 字段 | PostgreSQL 16 | SQLite | 说明 |
|---|---|---|---|
| `tenant` | `TEXT NOT NULL` | `TEXT NOT NULL` | 所属租户 |
| `namespace` | `TEXT NOT NULL` | `TEXT NOT NULL` | 所属命名空间 |
| `id` | `TEXT NOT NULL` | `TEXT NOT NULL` | 不可变实体 ID |
| `title` | `TEXT NOT NULL` | `TEXT NOT NULL` | 标题（非空，≤ 300 字符，禁止 NUL 字节） |
| `archived` | `BOOLEAN NOT NULL DEFAULT false` | `INTEGER NOT NULL DEFAULT 0` | 显式归档态（`0/1` 或 `false/true`） |
| `tags` | `TEXT[] NOT NULL DEFAULT '{}'` | `TEXT NOT NULL DEFAULT '[]'` | 自动转小写、去空白、去重后的标签列表 |
| `meta` | `JSONB NOT NULL DEFAULT '{}'` | `TEXT NOT NULL DEFAULT '{}'` | 业务扩展属性（必须为 JSON 对象；嵌套层级与字段由上层定义） |
| `revision` | `INTEGER NOT NULL DEFAULT 1` | `INTEGER NOT NULL DEFAULT 1` | 元数据版本号（与正文文件 `revision` 严格独立） |
| `deleted_at` | `TIMESTAMPTZ` | `TEXT` | 软删时间戳（`NULL` 表示存活） |
| `created_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | 创建时间（ISO 8601 UTC） |
| `updated_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | 最近活跃时间（ISO 8601 UTC） |
| `created_by` | `TEXT NOT NULL` | `TEXT NOT NULL` | 创建者 `actor` |
| `updated_by` | `TEXT NOT NULL` | `TEXT NOT NULL` | 最近更新者 `actor` |

**必建约束与索引**：
- 主键：`PRIMARY KEY (tenant, namespace, id)`
- 活跃列表索引：`(tenant, namespace, archived, updated_at DESC, id DESC) WHERE deleted_at IS NULL`
- PG 扩展索引：`GIN (tags)` 与 `GIN (meta jsonb_path_ops)`
- **可选标题唯一约束**：对在初始化配置中声明 `uniqueTitle: true` 的命名空间（如 `wiki`），强制 `(tenant, namespace, title)` 在 `deleted_at IS NULL` 的存活记录中唯一（PG 通过部分唯一索引兜底，SQLite 通过 `UNIQUE INDEX ... WHERE deleted_at IS NULL` 兜底；软删后自动释放标题占用）。

### 2.2 `files`（平铺与虚拟路径文件表）

| 字段 | PostgreSQL 16 | SQLite | 说明 |
|---|---|---|---|
| `tenant` | `TEXT NOT NULL` | `TEXT NOT NULL` | 所属租户 |
| `namespace` | `TEXT NOT NULL` | `TEXT NOT NULL` | 所属命名空间 |
| `entry_id` | `TEXT NOT NULL` | `TEXT NOT NULL` | 所属 `entries.id`（外键 `ON DELETE CASCADE`） |
| `filename` | `TEXT NOT NULL` | `TEXT NOT NULL` | S3 风格相对虚拟路径（总长 1–512，单段 1–255，允许 `/` 分隔，禁前导/尾随 `/`、`//`、`.`、`..`、`\`、控制字符；无显式目录表）；单文件模式默认 `content.md` |
| `content_kind` | `TEXT NOT NULL DEFAULT 'text'` | `TEXT NOT NULL DEFAULT 'text'` | `'text'` 或 `'binary'`（参见 [ADR-0004](../adr/0004-virtual-paths-and-s3-binary-blobs.md)） |
| `mime_type` | `TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'` | `TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8'` | 内容 MIME 类型（二进制默认 `application/octet-stream`） |
| `sha256` | `TEXT` | `TEXT` | 二进制文件 64 位小写 SHA-256 摘要（纯文本为 `NULL`） |
| `blob_key` | `TEXT` | `TEXT` | 二进制对象键 `<tenant>/sha256/<ab>/<cd>/<sha256>`（纯文本为 `NULL`） |
| `body` | `TEXT NOT NULL` | `TEXT NOT NULL` | UTF-8 纯文本正文（禁 NUL 字节，默认上限 `1 MiB`；二进制行存空串 `''`） |
| `revision` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | 该文件独立版本号（创建为 `1`，每次变更 `+1`） |
| `lines` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | 逻辑行数（空串或二进制为 `0`；非空文本按 `\n` 计数） |
| `bytes` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | 正文 UTF-8 字节数或二进制真实字节数 |
| `next_seq` | `INTEGER NOT NULL DEFAULT 1` | `INTEGER NOT NULL DEFAULT 1` | 单调递增序号计数器（供 `appendFile` 原子取号） |
| `deleted_at` | `TIMESTAMPTZ` | `TEXT` | 软删时间戳（历史快照保留） |
| `search_tsv` | `TSVECTOR` | — | PG 驱动专用：同事务生成的 `jieba` 预分词向量（二进制文件索引标题/标签/文件名），挂 `GIN (search_tsv)` |
| `created_at` / `updated_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | UTC 时间戳 |
| `created_by` / `updated_by` | `TEXT NOT NULL` | `TEXT NOT NULL` | 写入者 `actor` |

**必建约束**：
- 主键：`PRIMARY KEY (tenant, namespace, entry_id, filename)`
- 外键：`FOREIGN KEY (tenant, namespace, entry_id) REFERENCES entries (tenant, namespace, id) ON DELETE CASCADE`

### 2.3 `snapshots`（全量版本历史表）

| 字段 | PostgreSQL 16 | SQLite | 说明 |
|---|---|---|---|
| `tenant` / `namespace` / `entry_id` / `filename` | `TEXT NOT NULL` | `TEXT NOT NULL` | 对应文件坐标 |
| `revision` | `INTEGER NOT NULL` | `INTEGER NOT NULL` | 快照对应的文件版本号 |
| `content_kind` / `mime_type` / `sha256` / `blob_key` | 同 `files` | 同 `files` | 该版本类型、MIME、摘要与内容寻址对象键 |
| `body` / `lines` / `bytes` | 同 `files` | 同 `files` | 该版本完整正文与统计 |
| `created_at` / `updated_at` / `created_by` / `updated_by` | 同 `files` | 同 `files` | 该版本原始审计信息 |

- 主键：`PRIMARY KEY (tenant, namespace, entry_id, filename, revision)`
- 每次写、改、追加、删文件时，在**同一事务内**将当前版本落入 `snapshots`，确保 `at_revision` 任意历史版本只读可回溯（即便文件后续被软删）。

### 2.4 `tokens`（可选多租户凭据表）

| 字段 | PostgreSQL 16 | SQLite | 说明 |
|---|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `TEXT PRIMARY KEY` | 公开 Token ID（如 `tk_<12hex>`，非明文） |
| `token_hash` | `TEXT NOT NULL UNIQUE` | `TEXT NOT NULL UNIQUE` | 明文 Token 的 SHA-256 十六进制摘要（严禁存明文） |
| `tenant` | `TEXT NOT NULL` | `TEXT NOT NULL` | 绑定租户 |
| `actor` | `TEXT NOT NULL` | `TEXT NOT NULL` | 绑定可信写入身份 |
| `scope` | `TEXT NOT NULL` | `TEXT NOT NULL` | `'read'` 或 `'write'` |
| `namespaces` | `TEXT[]` | `TEXT`（JSON 数组或 `NULL`） | 可选命名空间白名单；`NULL` 表示该租户下全命名空间可用，非空数组则严格限定仅可访问所列 `namespace` |
| `label` | `TEXT NOT NULL DEFAULT ''` | `TEXT NOT NULL DEFAULT ''` | 人类可读用途说明 |
| `created_at` | `TIMESTAMPTZ NOT NULL` | `TEXT NOT NULL` | 签发时间 |
| `expires_at` | `TIMESTAMPTZ` | `TEXT` | 可选过期时间（`NULL` 表示不过期） |
| `revoked_at` | `TIMESTAMPTZ` | `TEXT` | 吊销时间（非 `NULL` 即立即失效） |

---

## 3. 六条核心写门不变量（Write Gate Invariants）

所有存储驱动（SQLite 与 PostgreSQL）必须严格满足以下 6 条不变量：

- **`INV-1` 租户与命名空间零越界**：任意读、列、搜、写、删、回溯与事务内操作，必须以 `(actor.tenant, namespace)` 强过滤；凭据带有 `namespaces` 白名单时，访问列表外命名空间直接返回 `FORBIDDEN`。
- **`INV-2` 乐观锁与读写解耦（Revision CAS）**：
  - `entries.revision` 与每个 `files.revision` 严格独立；
  - 更新已有 `entry`、覆写/局部编辑/删除已有 `file` 必须携带 `expected_revision`，不匹配时原子拒绝并返回 `REVISION_CONFLICT`（含最新 `current_revision`）；
  - 创建已存在的未删文件而未传 `expected_revision` 同样返回 `REVISION_CONFLICT`。
- **`INV-3` 事务内全量版本快照**：任何对 `files` 的写、改、追加、软删操作必须在同一事务内持久化 `snapshots`，不得出现快照缺失或版本断层。
- **`INV-4` 显式归档与维护写语义**：
  - 文件写入/编辑/追加/删除默认刷新所属 `entries.updated_at` 与 `updated_by`，但**绝不**隐式取消 `archived = true`；
  - 传入 `maintenance: true`（如收藏夹变更或后台结构整理）时，写入正常推进 `revision` 与快照，但**保留**原 `entries.updated_at` 与 `updated_by`，不扰动列表时间排序。
- **`INV-5` 原子局部编辑与连续续号**：
  - `editFile` 接收一组 `{ old, new }` 替换项，任一项未命中（`EDIT_NOT_FOUND`）或多处歧义（`EDIT_AMBIGUOUS`，附 1-based `matching_lines`）时整次操作原子回滚；
  - `appendFile` 在写事务内读取并递增 `next_seq`，高并发下保证序号严格连续（`1, 2, ..., N`）无重号、无跳号。
- **`INV-6` 同事务索引一致性与显式降级**：全文检索索引在写事务内同步更新，提交即刻可搜、软删即刻不可搜；若分词器不可用，必须降级为子串匹配并在结果中如实上报 `degraded: true` 与 `degraded_reason`，绝不静默吞错。

---

## 4. 中文全文检索与双驱动同步规范

### 4.1 统一分词规则
- 默认内置 `@node-rs/jieba` 分词器：
  - 索引时使用 `cutForSearch(text, false)` 产出空格分隔词流（兼顾长词与 1–2 字短词召回）；
  - 查询时使用 `cut(query, false)` 过滤空串，安全转义所有 FTS 保留字符（`"`、`'`、`*`、`AND`、`OR`、`NOT`、`C++` 等）。
- 当 `entries.title` 或 `entries.tags` 变更时，同一事务内刷新该 `entry` 下活跃文件的标题/标签检索字段，保证搜标题始终命中最新值。

### 4.2 双驱动物理落地
- **PostgreSQL 16 驱动**：
  - 写入同事务计算：
    ```sql
    setweight(to_tsvector('simple', $title_tokens), 'A') ||
    setweight(to_tsvector('simple', $tags_tokens), 'B') ||
    setweight(to_tsvector('simple', $body_tokens), 'C')
    ```
  - 存入 `files.search_tsv` 并建立 `GIN (search_tsv)` 索引；查询结合 `ts_rank_cd` 与标题精确/子串加权排序，返回精确 1-based 命中行号与摘要片段。
  - 100% 运行于标准官方 `postgres:16-alpine` 镜像，无需安装任何第三方 C 扩展。
- **SQLite 驱动**：
  - 启用 `PRAGMA journal_mode = WAL`、`PRAGMA synchronous = FULL`、`PRAGMA foreign_keys = ON`、`PRAGMA busy_timeout = 2500`；
  - 维护同步的 FTS5 虚表（`tokenize='unicode61'`），喂入与 PG 完全相同的 `jieba` 预分词串（分列存 `title` / `tags` / `body` 并用 `bm25` 权重对齐 A/B/C），确保双驱动召回一致。
- **可替换接口**：索引写入与查询通过 `SearchBackend` 接口封装，允许部署方按需替换为 ParadeDB `pg_search`（BM25）或混合 `pgvector` 实现。
