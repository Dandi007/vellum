import { afterEach, describe, expect, it } from "vitest";
import type { ExportRow } from "@dandi007/vellum";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  expectVellumError,
  type DriverContext,
} from "./helpers/harness.js";

async function collectRows(iter: AsyncIterable<ExportRow>): Promise<ExportRow[]> {
  const out: ExportRow[] = [];
  for await (const row of iter) out.push(row);
  return out;
}

if (activeDrivers().includes("sqlite") && activeDrivers().includes("postgres")) {
  describe("07. Lossless Cross-Driver Production Migration Roundtrip (SQLite <-> PostgreSQL 16)", () => {
    let srcSqlite: DriverContext | undefined;
    let dstPg: DriverContext | undefined;
    let rtSqlite: DriverContext | undefined;

    afterEach(async () => {
      if (srcSqlite) await srcSqlite.cleanup();
      if (dstPg) await dstPg.cleanup();
      if (rtSqlite) await rtSqlite.cleanup();
      srcSqlite = undefined;
      dstPg = undefined;
      rtSqlite = undefined;
    });

    it("migrates multi-tenant Cases, Memory Cards, Wiki pages, snapshots, deleted files, next_seq, and tokens with 100% SHA-256 parity", async () => {
      srcSqlite = await createIsolatedDriver("sqlite", { prefix: "mig_src" });
      dstPg = await createIsolatedDriver("postgres", { prefix: "mig_pg" });
      rtSqlite = await createIsolatedDriver("sqlite", { prefix: "mig_rt" });

      const src = srcSqlite.vellum;
      const acme = actorOf("acme", "human:alice", "write");
      const beta = actorOf("beta", "human:bob", "write");

      // Issue live & revoked tokens
      const liveTok = await src.tokens.issue({
        tenant: "acme",
        actor: "human:alice",
        scope: "write",
        namespaces: ["case", "memory", "wiki"],
        label: "Primary",
      });
      const revTok = await src.tokens.issue({
        tenant: "acme",
        actor: "old:bot",
        scope: "read",
      });
      await src.tokens.revoke(revTok.id);

      // Seed Case with multi-revision files, deleted file snapshot, and ledger next_seq=3
      const { entry: c1 } = await src.entries("case").createEntry(acme, {
        id: "c-mig001",
        title: "跨库迁移验证案件",
        tags: ["migration", "prod"],
        meta: { owner: "alice" },
        initialFiles: [
          { filename: "index.md", body: "# 封面 v1" },
          { filename: "history.md", body: "# History" },
          { filename: "draft.md", body: "临时草稿内容" },
        ],
      });
      await src.entries("case").writeFile(acme, c1.id, "index.md", {
        expectedRevision: 1,
        body: "# 封面 v2\n包含中文检索关键词：无损原子迁移",
      });
      await src.entries("case").appendFile(acme, c1.id, "history.md", {
        format: (seq) => `### #${seq} 初始里程碑`,
      });
      await src.entries("case").appendFile(acme, c1.id, "history.md", {
        format: (seq) => `### #${seq} 二次里程碑`,
      });
      await src.entries("case").deleteFile(acme, c1.id, "draft.md", { expectedRevision: 1 });

      // Seed Memory Card
      await src.docs("memory").createDoc(acme, {
        id: "m-mig001",
        title: "db-connection-fact",
        body: "## Fact\nPostgreSQL 16 is primary.",
        meta: { pinned: true, description: "DB primary fact" },
      });

      // Seed Wiki pages across 2 tenants (same title across tenants!)
      await src.docs("wiki").createDoc(acme, {
        id: "w-mig001",
        title: "知识库迁移指南",
        body: "第一版正文",
        tags: ["wiki", "原始材料"],
        meta: { summary: "完整步骤", type: "架构", sources: ["https://example.com/guide"], collections: ["default"] },
      });
      await src.docs("wiki").writeDocBody(acme, "w-mig001", {
        expectedRevision: 1,
        body: "第二版正文：支持全量多租户切换与字节级校验",
      });
      await src.docs("wiki").createDoc(beta, {
        id: "w-mig002",
        title: "知识库迁移指南",
        body: "租户 Beta 的独立同名文档",
      });

      const exported = await collectRows(src.exportRows({ includeTokens: true }));
      const srcDigests = await src.computeDigests();

      // 1. Dry-run import into PG writes ZERO rows
      const dryReport = await dstPg.vellum.importRows(exported, { dryRun: true });
      expect(dryReport.dryRun).toBe(true);
      expect(dryReport.entriesImported).toBe(4);
      expect((await dstPg.vellum.computeDigests()).entries).toBe(0);

      // 2. Real import into PostgreSQL 16
      const pgReport = await dstPg.vellum.importRows(exported);
      expect(pgReport.dryRun).toBe(false);
      expect(pgReport.entriesImported).toBe(4);
      expect(pgReport.tokensImported).toBe(2);

      // 3. Re-running import with skipExisting is idempotent
      const idemReport = await dstPg.vellum.importRows(exported, { skipExisting: true });
      expect(idemReport.entriesImported).toBe(0);
      expect(idemReport.entriesSkipped).toBe(4);
      expect(idemReport.tokensImported).toBe(0);
      expect(idemReport.tokensSkipped).toBe(2);

      // 4. Byte-level SHA-256 digest equality between SQLite source and PG16 target!
      const pgDigests = await dstPg.vellum.computeDigests();
      expect(pgDigests).toEqual(srcDigests);

      // 5. Verify tokens, deleted file snapshot, CJK search, metaFilter, and contiguous next_seq in PG16
      const pgActor = await dstPg.vellum.tokens.resolve(liveTok.token);
      expect(pgActor.tenant).toBe("acme");
      await expectVellumError(dstPg.vellum.tokens.resolve(revTok.token), "UNAUTHORIZED");

      const pgDeletedSnap = await dstPg.vellum.entries("case").readFile(pgActor, c1.id, "draft.md", { atRevision: 1 });
      expect(pgDeletedSnap.body).toBe("临时草稿内容");

      const pgSearch = await dstPg.vellum.search(pgActor, { namespace: "wiki", query: "字节级校验" });
      expect(pgSearch.items.map((h) => h.entryId)).toEqual(["w-mig001"]);
      expect((await dstPg.vellum.search(beta, { namespace: "wiki", query: "字节级校验" })).items).toHaveLength(0);

      const pgNext = await dstPg.vellum.entries("case").appendFile(pgActor, c1.id, "history.md", {
        format: (seq) => `### #${seq} PG 接续写入`,
      });
      expect(pgNext.seq).toBe(3);

      // 6. Roundtrip export from PG16 back into a clean SQLite DB -> 100% SHA-256 parity
      const pgExported = await collectRows(dstPg.vellum.exportRows({ includeTokens: true }));
      await rtSqlite.vellum.importRows(pgExported);
      expect(await rtSqlite.vellum.computeDigests()).toEqual(await dstPg.vellum.computeDigests());

      // 7. Malformed import row (invalid filename / bad snapshot revision) rejects with INVALID_INPUT and rolls back atomically
      const badCtx = await createIsolatedDriver("postgres", { prefix: "mig_bad" });
      try {
        const badRows: ExportRow[] = [
          pgExported[0]!,
          {
            kind: "entry",
            tenant: "acme",
            namespace: "case",
            id: "c-bad001",
            title: "Bad Export",
            archived: false,
            tags: [],
            meta: {},
            revision: 1,
            deletedAt: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            createdBy: "agent:bad",
            updatedBy: "agent:bad",
            files: [
              {
                filename: "../escape.md",
                body: "malicious",
                revision: 1,
                lines: 1,
                bytes: 9,
                nextSeq: 1,
                deletedAt: null,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
                createdBy: "agent:bad",
                updatedBy: "agent:bad",
                snapshots: [],
              },
            ],
          },
        ];
        await expectVellumError(badCtx.vellum.importRows(badRows), "INVALID_INPUT");
        expect((await badCtx.vellum.computeDigests()).entries).toBe(0);
      } finally {
        await badCtx.cleanup();
      }
    });
  });
}
