**简体中文** | [English](./0003-dual-driver-sqlite-and-postgres-with-app-jieba.en.md)

# ADR-0003：双驱动（SQLite + 标准 PostgreSQL 16）配合应用层 `jieba` 预分词单库检索

- 状态：已采纳
- 日期：2026-12-12

## 背景
早期架构依赖 MongoDB 7.0 单节点 replica set 承载半结构化文档，并另行维护进程内内存检索索引；这带来了额外数据库运维负担、冷启动重建与多服务同步漂移。同时，开源单人用户需要零依赖本地启动，而生产多租户需要真正的并发与统一底座。

## 决策
1. Vellum 内置 **SQLite WAL** 与 **标准 PostgreSQL 16+** 两套等价驱动，用 PostgreSQL `JSONB + GIN` 取代无约束文档数据库。
2. 不额外引入独立搜索/缓存服务；默认采用**应用层 `@node-rs/jieba` 预分词**，在写事务内同步写入 SQLite FTS5（`unicode61`）与 PostgreSQL `tsvector('simple', ...)` + `GIN`，并暴露 `SearchBackend` 可插拔接口。

## 理由
1. **零定制数据库扩展**：100% 兼容官方 `postgres:16-alpine` 与主流托管云 PG，不强绑定制编译镜像。
2. **双驱动中文检索等价**：SQLite 与 PostgreSQL 消费完全相同的 `jieba` 切词流，对 1–2 字中文短词、中英混排和标题权重表现一致。
3. **单一真相与强一致**：索引更新与文档写入同事务提交，写完即搜到、删改即生效，消除双写漂移与冷启动重建。
4. **演进留口**：通过 `SearchBackend` 抽象保留未来按需接入 ParadeDB `pg_search`（BM25）或 `pgvector` 语义混合检索的空间。

## 代价与约束
- 默认 PG 排序使用 `ts_rank_cd` + 标题加权而非原生 BM25（在万级文档规模下实测足够精准）；需保证 `@node-rs/jieba` 在无法加载时自动降级为子串匹配并如实上报 `degraded: true`。
