**简体中文** | [English](./testing.en.md)

# Vellum 双驱动黑盒一致性测试与验收规范（v1）

> 本规范定义 Vellum 的纯 Docker 隔离黑盒验收体系，确保 **SQLite 驱动**与 **PostgreSQL 16 驱动**在读写删改、乐观锁并发、多租户隔离、中文检索与持久化重启上达到 **100% 语义等价**。

---

## 1. 四条测试原则

1. **同一套黑盒契约测试同时验收双驱动**：所有核心场景均以参数化方式同时运行在 `driver=sqlite`（本地持久文件）与 `driver=postgres`（真实 `postgres:16-alpine` 容器）之上；任一驱动存在语义偏差即门禁失败。
2. **黑盒隔离，防 Reward Hacking**：
   - 验收测试套（`e2e/`）作为独立包维护，**仅允许通过公开包入口（`openVellum`）与公开类型调用**，严禁 `import` 驱动内部私有源码或绕过写门直查内部实现；
   - 实现 PR **严禁删除、跳过（`.skip`）或放宽既有断言**；变更契约须先经人类审批并同步更新 `spec/` 与新增 ADR。
3. **纯 Docker 瞬态断网隔离**：
   - 运行在独立 Compose 项目（`vellum-e2e-<run_id>`）与 `internal: true` 断网隔离网络内，不绑定宿主机固定端口，多 worktree 并行零冲突；
   - 无论成败，退出时经 `trap` 自动回收容器、网络与卷，保证零残留。
4. **独立交叉证据与失败可诊断**：
   - 删除后须经 `get / list / search / atRevision` 四路交叉验证；
   - Token 安全须直接扫描 SQLite 原始磁盘文件字节与 PG `tokens` 表原始列值，断言**零明文 Token 落盘**。

---

## 2. 纯 Docker 隔离运行拓扑

```text
独立隔离网络: vellum-e2e-<run_id> (internal: true，零宿主机端口暴露)
├── postgres 容器（官方标准镜像 postgres:16-alpine，零自定义扩展）
│   └── 临时命名卷（支持真实 docker compose restart 持久化测试）
└── e2e-runner 容器（独立测试包，仅依赖 vellum 公开入口）
    ├── Pass A: driver=sqlite（挂载独立持久卷，支持跨进程重启复读）
    └── Pass B: driver=postgres（直连 postgres:5432，支持重启与多连接池并发）
```

---

## 3. 核心黑盒验收矩阵（双驱动全跑）

| 套件 | 覆盖的核心路径与必测边界 |
|---|---|
| **01. 双 API 完整读写删改与快照** | `EntryAPI`（多文件）与 `DocumentAPI`（单文件）完整闭环；`entries.revision` 与 `files.revision` 严格独立（改标题/标签/meta 不阻断并发写正文）；`meta` 整换与 `metaMerge`（含 `null` 删键）；多条 `edits` 局部失败整次原子回滚；`EDIT_AMBIGUOUS` 精确 1-based 行号（含跨行）；行区间渐进读取（`startLine`/`endLine`/`maxBytes`/`hasMore`）；`atRevision` 历史快照（含软删后回溯）；空正文、Emoji、CRLF、NUL 字节与超上限拒写。 |
| **02. 写门不变量：`uniqueTitle`、`maintenance` 与 `INV-4`** | `uniqueTitle: true` 命名空间下同租户重名返 `TITLE_CONFLICT`，跨租户同名允许，软删后释放标题名额；`maintenance: true` 更新 `meta` 或 `body` 推进对应 `revision` 但**不刷新** `entries.updated_at` 与 `updated_by`；`archived: true` 记录写/改/删文件刷新 `updated_at` 但不取消归档；`metaFilter` 数组包含与等值精准过滤（含 `sources` / `collections` 场景）。 |
| **03. 真实高并发 CAS 与原子续号** | ≥16 并发客户端同 `expectedRevision` 更新同一 `entry` 或同一 `file` → **严格 1 胜 + N-1 `REVISION_CONFLICT`**（附准确 `current_revision`）；≥16 并发 `appendFile` → 全部成功且 `seq` **严格连续 `1..N` 无重号无跳号**；同 `entry` 下并发修改不同 `filename` 互不阻塞；SQLite 多进程并发 WAL + PG 多连接并发 MVCC 全部验证。 |
| **04. 多租户、命名空间与 Token 零泄漏** | 跨 `tenant` 与跨 `namespace` 的 `list / get / search / write / delete / atRevision` 100% 隔离；Token 缺省/错串/过期（`TOKEN_EXPIRED`）/吊销（`UNAUTHORIZED`）拒访；`scope=read` 禁写（`FORBIDDEN`）；`namespaces=['wiki']` 白名单 Token 越界访问 `case` 返 `FORBIDDEN`；物理存储字节与表内容扫描确认**零明文 Token**。 |
| **05. 中英文全文检索与双驱动等价** | 1–2 汉字短词、长中文词、中英混排、特殊 FTS 字符（`C++`、`"quote"`、`AND`、`*`、括号）均不崩且精确召回；标题命中排在正文命中之前；改标题/改标签/改正文/软删后同事务即时反映在检索结果中；归档默认不搜、`includeArchived: true` 可搜；SQLite 与 PG 对同一语料集的 Top-K 命中集合与 1-based 行号一致；模拟分词器失败时验证降级为 `substring` 且 `degraded: true` 如实上报。 |
| **06. 事务原子性与重启持久化** | `withTransaction` 内抛出业务异常时全量回滚（`entries` / `files` / `snapshots` / FTS 零脏留）；写入多版本数据与吊销特定 Token 后执行真实**容器/进程重启**（PG 执行 `docker compose restart postgres`，SQLite 关闭并重新打开库文件），验证最新正文、`atRevision=1` 快照、中文检索、已吊销 Token 仍失效，且继续 `appendFile` 严格从既有 `next_seq` 续接。 |

---

## 4. 状态机属性测试（Stateful PBT）与定点变异门禁

### 4.1 双驱动状态机模型对照（`fast-check`）
- 维护纯内存 Reference Oracle（模拟 `entries`、`files`、`snapshots`、`next_seq`、归档态、`maintenance` 与 `uniqueTitle`）；
- 生成 **80–200 步随机交错命令序列**，同时驱动 SQLite 驱动、PostgreSQL 驱动与内存 Oracle，每一步逐字段断言三者状态完全一致；
- 偏差自动 shrink 为最短复现序列并输出。

### 4.2 定点变异校验（Targeted Mutation Check）
针对以下高危防线执行自动化定点变异，要求变异体在双驱动上 **100% KILLED（0 survived）**：
1. 破坏 `entries` 或 `files` 的 `expectedRevision` CAS 校验；
2. 去掉查询、写入或检索中的 `tenant` 过滤条件；
3. 去掉 `namespace` 过滤或 `tokens.namespaces` 白名单检查；
4. 放开 `scope='read'` 的写拦截；
5. 破坏 `maintenance: true` 保留 `updated_at` 的逻辑，或破坏 `INV-4` 在文件写入时隐式取消归档；
6. 破坏 `uniqueTitle` 冲突拦截或软删释放逻辑。
