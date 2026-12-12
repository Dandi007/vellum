import { afterEach, describe, expect, it } from "vitest";
import type { SearchBackend } from "@dandi007/vellum";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  type DriverContext,
} from "./helpers/harness.js";

const CORPUS = [
  {
    id: "w-000001",
    title: "架构演进与切片策略",
    tags: ["架构", "postgres"],
    body: "第一行介绍背景。\n第二行深入讨论分布式数据库架构与索引切片优化。\n第三行提到 C++ 与 \"quoted\" 以及 (AND * OR) 特殊语法。",
    archived: false,
  },
  {
    id: "w-000002",
    title: "日常运维记录",
    tags: ["ops"],
    body: "本文在正文末尾才偶尔提到一次架构两个字，主要讨论备份演练。",
    archived: false,
  },
  {
    id: "w-000003",
    title: "历史归档设计",
    tags: ["legacy"],
    body: "这篇已归档的文档也包含分布式架构与切片关键词。",
    archived: true,
  },
];

for (const driver of activeDrivers()) {
  describe(`[${driver}] 05. CJK Full-Text Search, Special Chars & Honest Degradation`, () => {
    let ctx: DriverContext | undefined;

    afterEach(async () => {
      if (ctx) {
        await ctx.cleanup();
        ctx = undefined;
      }
    });

    it("supports 1-2 char CJK terms, title boosting, metacharacters, transactional updates, and archive filtering", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "cjk_fts" });
      const v = ctx.vellum;
      const actor = actorOf("acme", "agent:search", "write");
      const wiki = v.docs("wiki");

      for (const item of CORPUS) {
        await wiki.createDoc(actor, item);
      }

      // 2-char CJK term: title match (w-000001) MUST outrank body-only match (w-000002); archived hidden!
      const resArch = await v.search(actor, { namespace: "wiki", query: "架构" });
      expect(resArch.mode).toBe("fts+jieba");
      expect(resArch.degraded).toBe(false);
      expect(resArch.degradedReason).toBeNull();
      expect(resArch.items.map((h) => h.entryId)).toEqual(["w-000001", "w-000002"]);
      expect(resArch.items[0]!.line).toBe(2);

      // 2-char CJK short word "切片"
      const resSlice = await v.search(actor, { namespace: "wiki", query: "切片" });
      expect(resSlice.items.map((h) => h.entryId)).toEqual(["w-000001"]);
      expect(resSlice.items[0]!.line).toBe(2);

      // includeArchived surfaces w-000003
      const resWithArch = await v.search(actor, { namespace: "wiki", query: "切片", includeArchived: true });
      expect(resWithArch.items.map((h) => h.entryId).sort()).toEqual(["w-000001", "w-000003"]);

      // FTS metacharacters never crash
      for (const tricky of ["C++", '"quoted"', "AND *", "(OR)", "架构 + 切片"]) {
        const r = await v.search(actor, { namespace: "wiki", query: tricky });
        expect(Array.isArray(r.items)).toBe(true);
      }
      const cppHit = await v.search(actor, { namespace: "wiki", query: "C++" });
      expect(cppHit.items.map((h) => h.entryId)).toContain("w-000001");

      // Title update & body edit reflect immediately in search
      await wiki.updateDocMeta(actor, "w-000002", {
        expectedRevision: 1,
        title: "全新量子容错指南",
      });
      const resRenamed = await v.search(actor, { namespace: "wiki", query: "量子容错" });
      expect(resRenamed.items.map((h) => h.entryId)).toEqual(["w-000002"]);

      // Soft delete removes document from search immediately
      await wiki.deleteDoc(actor, "w-000001", { expectedMetaRevision: 1 });
      const afterDel = await v.search(actor, { namespace: "wiki", query: "切片" });
      expect(afterDel.items).toHaveLength(0);
    });

    it("degrades honestly to substring mode when search backend reports degraded", async () => {
      const degradedBackend: SearchBackend = {
        mode: "substring",
        degraded: true,
        degradedReason: "Simulated jieba native addon unavailable",
        tokenizeForIndex: ({ title, tags, body }) => ({ title, tags: tags.join(" "), body }),
        tokenizeQuery: (q) => q.trim().split(/\s+/).filter(Boolean),
      };

      ctx = await createIsolatedDriver(driver, { prefix: "cjk_deg", search: degradedBackend });
      const actor = actorOf("acme", "agent:deg", "write");
      await ctx.vellum.docs("wiki").createDoc(actor, {
        id: "w-deg001",
        title: "中文降级测试",
        body: "第一行\n这里有精确子串微服务治理方案\n第三行",
      });

      const res = await ctx.vellum.search(actor, { namespace: "wiki", query: "微服务治理" });
      expect(res.mode).toBe("substring");
      expect(res.degraded).toBe(true);
      expect(res.degradedReason).toContain("Simulated jieba");
      expect(res.items.map((h) => h.entryId)).toEqual(["w-deg001"]);
      expect(res.items[0]!.line).toBe(2);
    });
  });
}

// Cross-driver parity check when both SQLite & PostgreSQL are active
if (activeDrivers().includes("sqlite") && activeDrivers().includes("postgres")) {
  describe("[parity] 05b. SQLite vs PostgreSQL 16 CJK Search Parity", () => {
    let sqliteCtx: DriverContext | undefined;
    let pgCtx: DriverContext | undefined;

    afterEach(async () => {
      if (sqliteCtx) await sqliteCtx.cleanup();
      if (pgCtx) await pgCtx.cleanup();
      sqliteCtx = undefined;
      pgCtx = undefined;
    });

    it("returns identical Top-K entry ordering and 1-based hit lines on both drivers", async () => {
      sqliteCtx = await createIsolatedDriver("sqlite", { prefix: "par_sq" });
      pgCtx = await createIsolatedDriver("postgres", { prefix: "par_pg" });
      const actor = actorOf("acme", "agent:parity", "write");

      for (const item of CORPUS) {
        await sqliteCtx.vellum.docs("wiki").createDoc(actor, item);
        await pgCtx.vellum.docs("wiki").createDoc(actor, item);
      }

      for (const q of ["架构", "切片", "分布式数据库", "备份演练", "postgres"]) {
        const rSq = await sqliteCtx.vellum.search(actor, { namespace: "wiki", query: q });
        const rPg = await pgCtx.vellum.search(actor, { namespace: "wiki", query: q });
        expect(rSq.items.map((h) => ({ id: h.entryId, line: h.line }))).toEqual(
          rPg.items.map((h) => ({ id: h.entryId, line: h.line })),
        );
      }
    });
  });
}
