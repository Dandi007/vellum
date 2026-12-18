**简体中文** | [English](./README.en.md)

# Vellum

> 面向 AI-Native 文档产品的嵌入式版本化多租户存储引擎库（SQLite & PostgreSQL）。

在古书装订体系中，**Vellum** 是承载文字的羊皮底纸。它不决定书的内容形态，却以极高的耐久性托起上层的每一卷书——无论是多文件聚合的工作档案（如 [Folio](https://github.com/Dandi007/folio)），还是单文件知识库与阅读站（如 Wiki），或是带结构化属性的事实记忆卡。

**本仓库首先是一套存储哲学与契约，其次才是一个 TypeScript 参考实现。** 哲学与规范由人类长期把关，具体驱动实现可由 AI 或社区持续演进，只要完整通过双驱动黑盒一致性测试门禁。

---

## 为什么需要 Vellum？

AI Agent 时代的个人与团队基础设施里，工作档案（Case）、事实记忆卡（Memory Card）与知识库（Wiki）在产品交互上截然不同，但底层存储需求高度同构：

- **多租户与命名空间隔离**：多个用户或团队共享同一实例，不同产品（`case` / `memory` / `wiki`）互不干扰；
- **强约束骨架 + 自由扩展 Meta**：不变字段用强类型列与索引兜底，易变的业务属性存进结构化 `meta`（PostgreSQL `JSONB` + GIN）；
- **版本化写门与安全并发**：乐观锁 CAS、整份历史快照（`at_revision`）、原子局部文本编辑（`old -> new`）、原子单调续号；
- **单库中文全文检索**：无需额外维护独立搜索缓存服务，写入同事务完成分词索引，写完即搜到；
- **双存储驱动等价**：本地开源开箱即用（零依赖 **SQLite WAL**），生产与多租户团队无缝切至标准 **PostgreSQL 16+**。

Vellum 将这些共性沉淀为一个**进程内嵌入式 TypeScript 核心库**（而非重型独立中间件服务），让上层产品既能保持零依赖单进程体验，又能在生产环境共享同一个 PostgreSQL 集群。

---

## 核心模型一览

Vellum 采用「边界诚实的极简」——全库核心仅 **4 张表**：

| 表 | 职责 | 关键能力 |
|---|---|---|
| `entries` | 逻辑载体与元数据热表 | `(tenant, namespace, id)` 隔离、`title`、`archived`、`tags`、`meta`（JSONB）、独立 `revision`、可选同命名空间标题唯一约束 |
| `files` | 虚拟路径文本与二进制元数据表 | S3 风格相对路径 `filename`（支持 `prefix` 过滤）、`content_kind`/`mime_type`/`sha256`/`blob_key`、独立 `revision`、原子续号 `next_seq`、同事务全文检索索引（二进制字节走可插拔 S3 `BlobStore`） |
| `snapshots` | 整份版本历史表 | 每次写/改/删/追加前同事务留档，支持按 `at_revision` 只读回溯任意历史版本 |
| `tokens` | 可选多租户凭据表 | 仅存 SHA-256 哈希（零明文）、绑定 `tenant` + `actor` + `scope`（`read\|write`）+ 可选 `namespaces` 作用域、支持过期与吊销 |

在此之上，Vellum 对外提供两套互补的进程内 API：
- **多文件 `EntryAPI`**：面向 `Case` 等容器型业务（`createEntry` / `writeFile` / `editFile` / `appendFile` / `readFile`）；
- **单文件 `DocumentAPI`**：面向 `Memory Card`、`Wiki` 等单页型业务（`createDoc` / `getDoc` / `updateDoc` / `editDoc`），隐藏 `filename` 细节，同时保留元数据与正文双 `revision` 独立锁粒度。

---

## 与上层产品的关系

```text
[Dandi007/vellum]  (Embedded Core Library: SQLite + PostgreSQL 16)
        ▲                                    ▲
        │ import                             │ import
[Dandi007/folio]                     [Dandi007/wiki]
  Case (多文件 + 3 一等公民)            Wiki (单文件 + title 唯一 + maintenance)
  Memory Card (单文件 + pinned)        MCP + Skills + 多租户 Web 阅读渲染
```

Vellum **绝不包含**任何上层业务语义（不知道一等公民文件、Markdown 渲染、反链图或 MCP 协议）。

---

## 文档导航

- [PHILOSOPHY.md](./PHILOSOPHY.md)（[English](./PHILOSOPHY.en.md)）— 设计哲学、第一性原理与非目标边界
- [spec/model.md](./spec/model.md)（[English](./spec/model.en.md)）— 4 表数据模型、SQLite / PG 16 Schema、6 条写门不变量与中文检索契约
- [spec/api.md](./spec/api.md)（[English](./spec/api.en.md)）— 嵌入式 TypeScript API、事务契约、可插拔检索接口与错误码
- [spec/testing.md](./spec/testing.md)（[English](./spec/testing.en.md)）— 纯 Docker 双驱动黑盒一致性测试、状态机 PBT 与定点变异门禁
- [adr/README.md](./adr/README.md)（[English](./adr/README.en.md)）— 架构决策记录（ADR）
