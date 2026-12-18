**简体中文** | [English](./0004-virtual-paths-and-s3-binary-blobs.en.md)

# ADR-0004：采用 S3 风格相对虚拟路径与外部 S3 二进制 Blob 层

- **状态**：已采纳（Accepted）
- **日期**：2026-12-18

## 背景（Context）

Vellum v1 将 `filename` 限制为无 `/` 的单层平铺名，且仅允许 UTF-8 纯文本正文。随着真实工作档案与历史目录树迁入（如多阶段实验产物 `phase4/inputs/C1.png`、`phase4/draft/C1.png`、历史多层笔记目录以及截图/PDF/表格/渲染包等二进制证据），两个瓶颈直接浮现：

1. **严格单层文件名导致同名冲突与相对链接断裂**：不同子目录的同名文件被迫扁平改名（如 `phase4__inputs__C1.png`），破坏 Markdown 内相对路径引用与本地目录 1:1 导出还原。
2. **二进制文件无法纳入同一版本化写门**：如果把二进制直接塞进 PostgreSQL `BYTEA` / SQLite `BLOB`，会迅速膨胀关系库体积、WAL 与每日全量备份；如果完全交由外部独立服务管理，则丢失与 `entry` 一致的 Revision CAS、多租户隔离与历史快照回溯。

## 决策（Decision）

1. **S3 风格相对虚拟路径（无显式目录实体）**：
   - `filename` 允许 `/` 分隔的规范相对路径（总长 ≤ 512，单段 1–255），强校验拒绝前导/尾随 `/`、空段 `//`、`.` / `..`、`\` 与控制字符；
   - **不引入 `directories` 表及 `mkdir`/`rmdir`/`mvdir`**，`listFiles` 一次返回平铺路径清单，并新增可选 `prefix` 精确前缀过滤。
2. **统一 `files` / `snapshots` 表 + 可插拔 S3 `BlobStore`**：
   - 在现有 `files` 与 `snapshots` 表中向后兼容地新增 `content_kind`（`'text' | 'binary'`）、`mime_type`、`sha256`、`blob_key` 四列（`init()` 自动幂等升级既有 v0.1 数据库）；
   - 真实二进制字节不进关系库，通过可插拔 `BlobStore` 接口（内置标准 S3 驱动 `S3BlobStore`，支持 `forcePathStyle` 开关以同时兼容自建 S3 与云厂商虚拟主机风格 S3）按租户隔离的内容寻址键 `<tenant>/sha256/<h0..1>/<h2..3>/<sha256>` 幂等存储；
   - 二进制写入遵循「预检 CAS → 流式校验上限与计算 SHA-256 → 幂等 `PutObject` → DB 事务复检 CAS 并原子落 `files`/`snapshots`」路径，确保崩溃或并发冲突不破坏既有版本；未引用孤儿对象可通过 `listReferencedBlobKeys()` 离线安全回收；
   - 文本 API 与二进制 API 类型强隔离（`BINARY_FILE` / `CONTENT_KIND_MISMATCH`）；未配置或 S3 故障时二进制操作返回 `STORAGE_UNAVAILABLE`，纯文本读写零受影响。

## 后果（Consequences）

- **正面**：不增新表、不引入目录树锁复杂度，零成本兼容单层历史数据，同时无损承载多层路径与可追溯版本的二进制附件；关系库保持轻量，对象存储可在自建 S3 与云 S3 间零代码切换。
- **代价**：启用二进制能力时需额外配置 S3 兼容存储与离线孤儿对象清理策略；S3 与数据库为跨系统最终一致（由内容寻址不可变对象 + DB 事务作为唯一提交点兜底一致性）。
