**简体中文** | [English](./README.en.md)

# 架构决策记录（ADR）

本目录记录 Vellum 关键架构取舍与背后理由。ADR 只增不改；若未来推翻某项决策，新增一条 ADR 并标记取代旧条目。

| 编号 | 决策 | 状态 |
|---|---|---|
| [ADR-0001](./0001-embedded-library-over-standalone-service.md) | Vellum 采用嵌入式 TypeScript 核心库而非独立常驻存储服务 | 已采纳 |
| [ADR-0002](./0002-entries-and-files-over-single-table.md) | 采用 `entries + files` 两层模型（配单/多文件双 API）而非纯单表自引用 `documents` | 已采纳 |
| [ADR-0003](./0003-dual-driver-sqlite-and-postgres-with-app-jieba.md) | 双驱动（SQLite + 标准 PostgreSQL 16）配合应用层 `jieba` 预分词单库检索 | 已采纳 |
| [ADR-0004](./0004-virtual-paths-and-s3-binary-blobs.md) | 采用 S3 风格相对虚拟路径（无目录实体）与外部 S3 兼容二进制 Blob 存储层 | 已采纳 |
