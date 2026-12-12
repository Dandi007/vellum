# AGENTS.md

本仓库（Vellum）首先是一套存储哲学与契约，其次才是一个参考实现。

## 核心纪律

1. **文档为真源**：所有数据结构、写门不变量、检索语义与公共 API 以 [PHILOSOPHY.md](./PHILOSOPHY.md)、[spec/model.md](./spec/model.md)、[spec/api.md](./spec/api.md)、[spec/testing.md](./spec/testing.md) 与 [adr/](./adr/README.md) 为准。
2. **严格边界（零产品语义泄露）**：Vellum 是通用嵌入式文档引擎库，**严禁**将上层产品概念（如 Folio 一等公民、Wiki 收藏夹语义、MCP 协议或 Web 渲染逻辑）写进 Vellum 内核。
3. **双驱动等价与黑盒测试红线**：
   - SQLite 与 PostgreSQL 驱动必须通过**同一套**黑盒一致性测试（含并发 CAS、`fast-check` Stateful PBT 与定点变异校验）。
   - 迭代实现时，**严禁删除、跳过或放宽既有测试断言**来换取绿灯；只有经人类批准变更契约（同步更新 `spec/` 与新增 ADR）后，才可调整对应断言。
   - E2E 测试必须运行在纯 Docker `internal: true` 断网隔离环境中，不绑定宿主机固定端口，退出零残留。
4. **开发流程**：
   - 所有改动在独立 worktree 与分支上进行，走 PR 合并，不直接 commit 到 `main`。
   - 文档保持中英双语同步（默认简体中文）；`README` / `PHILOSOPHY` / `spec/` 只维护最终态，`adr/` 只增不改。
   - 公开仓库严禁写入任何个人敏感标识、内网 IP、私有主机名或生产凭据。
