**简体中文** | [English](./0001-embedded-library-over-standalone-service.en.md)

# ADR-0001：Vellum 采用嵌入式 TypeScript 核心库而非独立常驻存储服务

- 状态：已采纳
- 日期：2026-12-12

## 背景
`folio`（工作档案与事实记忆卡）与 `wiki`（知识库与多租户阅读站）共享几乎一致的版本化文档存储需求，但希望保持三个独立开源仓库的清晰定位。在三仓协作方式上存在两种选择：
1. 将 Vellum 做成独立常驻 HTTP/gRPC 存储服务，由上层产品跨网络调用；
2. 将 Vellum 做成进程内嵌入式 TypeScript 核心库（内含 SQLite 与 PostgreSQL 双驱动），上层产品通过包依赖直接引入，生产环境共连同一个 PostgreSQL 实例。

## 决策
采用**嵌入式 TypeScript 核心库**形态；Vellum 不内置常驻 HTTP/MCP Server。

## 理由
1. **开源单品零门槛**：外部用户单独试用 `folio` 或 `wiki` 时，单进程 + 本地 SQLite 即可开箱运行，无需先搭建额外存储中间件。
2. **原子事务边界完整**：上层产品的多文件业务护栏（如创建 Case 同时初始化多个文件、校验 `supersedes` 后原子追加账本、写 Wiki 同时更新关联元数据）可在同一数据库事务内完成，无需跨 HTTP 拆碎或把业务语义倒流回底层。
3. **消灭缓存同步妥协**：Wiki 阅读渲染层与存储驱动同进程直连数据库，无需全量 dump 内存镜像或定时轮询对账。
4. **生产共享不牺牲**：多服务部署时各自配置 `driver: "postgres"` 指向同一标准 PostgreSQL 16 实例，由 `(tenant, namespace)` 严格隔离。

## 代价与约束
- Vellum 内核变更后需经包版本升级同步到上层仓库；因此核心契约（4 表结构、6 条写门不变量与公共 API）保持高度克制与稳定。
