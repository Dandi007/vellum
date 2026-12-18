import { afterEach, describe, expect, it } from "vitest";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  expectVellumError,
  type DriverContext,
} from "./helpers/harness.js";

for (const driver of activeDrivers()) {
  describe(`[${driver}] 01. Dual-API CRUD, Independent CAS & Snapshots`, () => {
    let ctx: DriverContext | undefined;

    afterEach(async () => {
      if (ctx) {
        await ctx.cleanup();
        ctx = undefined;
      }
    });

    it("exercises full EntryAPI lifecycle, independent revisions, metaMerge, atomic edits, slicing, and snapshots", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "crud_entry" });
      const v = ctx.vellum;
      const a1 = actorOf("acme", "agent:alpha", "write");
      const a2 = actorOf("acme", "agent:beta", "write");
      const cases = v.entries("case");

      // Create entry with initial files + tags lowercased & deduplicated
      const created = await cases.createEntry(a1, {
        id: "c-100001",
        title: "Architecture Migration Plan",
        tags: ["Backend", "  backend ", "Postgres"],
        meta: { priority: "p0", owners: ["alpha"] },
        initialFiles: [
          { filename: "index.md", body: "# Plan\nLine 2\nLine 3" },
          { filename: "notes.md", body: "alpha\nbeta\ngamma\ndelta" },
        ],
      });

      expect(created.entry.id).toBe("c-100001");
      expect(created.entry.revision).toBe(1);
      expect(created.entry.tags).toEqual(["backend", "postgres"]);
      expect(created.entry.meta).toEqual({ priority: "p0", owners: ["alpha"] });
      expect(created.files).toHaveLength(2);

      // Update entry metadata independently (does NOT touch file revisions)
      const updatedMeta = await cases.updateEntry(a2, "c-100001", {
        expectedRevision: 1,
        title: "Architecture Migration Plan v2",
        metaMerge: { priority: "p1", reviewer: "beta", owners: null },
      });
      expect(updatedMeta.revision).toBe(2);
      expect(updatedMeta.meta).toEqual({ priority: "p1", reviewer: "beta" });
      expect(updatedMeta.updatedBy).toBe("agent:beta");

      // Stale entry expectedRevision fails with REVISION_CONFLICT + current_revision
      const entryConflict = await expectVellumError(
        cases.updateEntry(a1, "c-100001", { expectedRevision: 1, title: "Stale" }),
        "REVISION_CONFLICT",
      );
      expect(entryConflict.details?.current_revision).toBe(2);

      // Full meta replace + metaMerge mutual exclusion
      await expectVellumError(
        cases.updateEntry(a1, "c-100001", {
          expectedRevision: 2,
          meta: { fresh: true },
          metaMerge: { extra: 1 },
        }),
        "INVALID_INPUT",
      );

      // File revision is STILL 1 despite entry revision advancing to 2!
      const idxRead = await cases.readFile(a1, "c-100001", "index.md");
      expect(idxRead.revision).toBe(1);
      expect(idxRead.totalLines).toBe(3);

      // Writing an existing file without expectedRevision MUST fail with REVISION_CONFLICT
      const dupCreateErr = await expectVellumError(
        cases.writeFile(a1, "c-100001", "index.md", { body: "overwrite without cas" }),
        "REVISION_CONFLICT",
      );
      expect(dupCreateErr.details?.current_revision).toBe(1);

      // Write new file + chained edits reusing receipt revision without re-reading
      const r1 = await cases.writeFile(a1, "c-100001", "draft.md", {
        body: "line1: hello\nline2: duplicate\nline3: keep\nline4: duplicate\nline5: world 🌍",
      });
      expect(r1.revision).toBe(1);

      // Multi-op edit with second op failing -> ENTIRE edit must roll back atomically!
      await expectVellumError(
        cases.editFile(a1, "c-100001", "draft.md", {
          expectedRevision: 1,
          edits: [
            { old: "line1: hello", new: "line1: mutated" },
            { old: "non-existent-text", new: "boom" },
          ],
        }),
        "EDIT_NOT_FOUND",
      );
      const afterRollback = await cases.readFile(a1, "c-100001", "draft.md");
      expect(afterRollback.revision).toBe(1);
      expect(afterRollback.body).toContain("line1: hello");

      // Ambiguous edit returns exact 1-based matching_lines
      const ambig = await expectVellumError(
        cases.editFile(a1, "c-100001", "draft.md", {
          expectedRevision: 1,
          edits: [{ old: "duplicate", new: "unique" }],
        }),
        "EDIT_AMBIGUOUS",
      );
      expect(ambig.details?.matching_lines).toEqual([2, 4]);

      // Valid atomic multi-edit advances revision 1 -> 2
      const r2 = await cases.editFile(a2, "c-100001", "draft.md", {
        expectedRevision: 1,
        edits: [
          { old: "line1: hello", new: "line1: hello v2" },
          { old: "line5: world 🌍", new: "line5: vellum 🚀" },
        ],
      });
      expect(r2.revision).toBe(2);

      // Line range slicing & maxBytes truncation
      const slice = await cases.readFile(a1, "c-100001", "draft.md", { startLine: 2, endLine: 4 });
      expect(slice.startLine).toBe(2);
      expect(slice.endLine).toBe(4);
      expect(slice.totalLines).toBe(5);
      expect(slice.hasMore).toBe(true);
      expect(slice.body).toBe("line2: duplicate\nline3: keep\nline4: duplicate");

      const byteSlice = await cases.readFile(a1, "c-100001", "draft.md", { maxBytes: 25 });
      expect(byteSlice.hasMore).toBe(true);
      expect(Buffer.byteLength(byteSlice.body, "utf8")).toBeLessThanOrEqual(25);

      // Delete file -> hidden from listFiles, readFile returns NOT_FOUND, but atRevision=1 and 2 remain readable!
      await cases.deleteFile(a1, "c-100001", "draft.md", { expectedRevision: 2 });
      const fileList = await cases.listFiles(a1, "c-100001");
      expect(fileList.map((f) => f.filename)).not.toContain("draft.md");
      await expectVellumError(cases.readFile(a1, "c-100001", "draft.md"), "NOT_FOUND");

      const snap1 = await cases.readFile(a1, "c-100001", "draft.md", { atRevision: 1 });
      expect(snap1.revision).toBe(1);
      expect(snap1.body).toContain("line1: hello");
      const snap2 = await cases.readFile(a1, "c-100001", "draft.md", { atRevision: 2 });
      expect(snap2.revision).toBe(2);
      expect(snap2.body).toContain("vellum 🚀");
      expect(snap2.updatedBy).toBe("agent:beta");

      const snaps = await cases.listSnapshots(a1, "c-100001", "draft.md");
      expect(snaps.map((s) => s.revision)).toEqual([2, 1]);
    });

    it("exercises DocumentAPI single-file facade with independent metaRevision & bodyRevision", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "crud_doc" });
      const docs = ctx.vellum.docs("wiki");
      const actor = actorOf("acme", "human:alice", "write");

      const created = await docs.createDoc(actor, {
        id: "w-abcdef",
        title: "PostgreSQL JSONB Guide",
        body: "# Intro\nLine A\nLine B",
        tags: ["PG", "Database"],
        meta: { summary: "Using JSONB", collections: [] },
      });
      expect(created.metaRevision).toBe(1);
      expect(created.bodyRevision).toBe(1);

      // Update body -> bodyRevision becomes 2, metaRevision stays 1
      const bodyReceipt = await docs.editDocBody(actor, "w-abcdef", {
        expectedRevision: 1,
        edits: [{ old: "Line A", new: "Line A updated" }],
      });
      expect(bodyReceipt.bodyRevision).toBe(2);

      // Update meta using stale-looking bodyRevision? No, metaRevision is still 1!
      const metaReceipt = await docs.updateDocMeta(actor, "w-abcdef", {
        expectedRevision: 1,
        metaMerge: { collections: ["default"] },
      });
      expect(metaReceipt.metaRevision).toBe(2);
      expect(metaReceipt.meta).toEqual({ summary: "Using JSONB", collections: ["default"] });

      // Resolve by title
      const byTitle = await docs.getDocByTitle(actor, "PostgreSQL JSONB Guide");
      expect(byTitle?.id).toBe("w-abcdef");
      expect(byTitle?.metaRevision).toBe(2);
      expect(byTitle?.bodyRevision).toBe(2);
      expect(byTitle?.body).toContain("Line A updated");

      // Snapshot history preserved after soft delete
      await docs.deleteDoc(actor, "w-abcdef", { expectedMetaRevision: 2 });
      expect(await docs.getDoc(actor, "w-abcdef")).toBeNull();
      expect(await docs.getDocByTitle(actor, "PostgreSQL JSONB Guide")).toBeNull();
      const historical = await docs.getDoc(actor, "w-abcdef", { atRevision: 1 });
      expect(historical?.body).toContain("Line A\nLine B");
    });

    it("rejects invalid inputs: filenames, empty title, NUL bytes, CRLF/empty body edge cases, maxBodyBytes", async () => {
      ctx = await createIsolatedDriver(driver, {
        prefix: "crud_val",
        namespaces: {
          tiny: { maxBodyBytes: 64 },
        },
      });
      const tiny = ctx.vellum.entries("tiny");
      const actor = actorOf("acme", "agent:alpha", "write");

      await expectVellumError(tiny.createEntry(actor, { title: "   " }), "INVALID_INPUT");
      await expectVellumError(tiny.createEntry(actor, { title: "bad\0title" }), "INVALID_INPUT");
      await expectVellumError(
        tiny.createEntry(actor, {
          title: "Duplicate Initial Files",
          initialFiles: [
            { filename: "dup.md", body: "first" },
            { filename: "dup.md", body: "second" },
          ],
        }),
        "INVALID_INPUT",
      );

      const { entry } = await tiny.createEntry(actor, { title: "Validation Entry" });

      // Invalid filenames (v0.2 allows normalized relative '/' paths, still rejects traversal/empty/leading/trailing/backslash)
      for (const badName of [
        "",
        ".",
        "..",
        "/abs.md",
        "dir/",
        "a//b.md",
        "a/./b.md",
        "a/../b.md",
        "a\\b.md",
        "bad\nname.md",
        "a".repeat(256),
        `${"a/".repeat(256)}x.md`,
      ]) {
        await expectVellumError(
          tiny.writeFile(actor, entry.id, badName, { body: "ok" }),
          "INVALID_INPUT",
        );
      }

      // NUL byte in body & body exceeding maxBodyBytes
      await expectVellumError(
        tiny.writeFile(actor, entry.id, "nul.md", { body: "abc\0def" }),
        "INVALID_INPUT",
      );
      await expectVellumError(
        tiny.writeFile(actor, entry.id, "big.md", { body: "x".repeat(65) }),
        "INVALID_INPUT",
      );

      // Empty body & CRLF are valid
      const emptyReceipt = await tiny.writeFile(actor, entry.id, "empty.md", { body: "" });
      expect(emptyReceipt.lines).toBe(0);
      expect(emptyReceipt.bytes).toBe(0);

      const crlfReceipt = await tiny.writeFile(actor, entry.id, "crlf.md", { body: "a\r\nb\r\n" });
      expect(crlfReceipt.bytes).toBe(6);

      // Delete + recreate by a second actor must refresh createdBy/createdAt to match snapshot
      const actor2 = actorOf("acme", "agent:beta", "write");
      await tiny.writeFile(actor, entry.id, "reborn.md", { body: "v1" });
      await tiny.deleteFile(actor, entry.id, "reborn.md", { expectedRevision: 1 });
      const r2 = await tiny.writeFile(actor2, entry.id, "reborn.md", { body: "v2" });
      expect(r2.revision).toBe(2);
      const liveReborn = await tiny.readFile(actor2, entry.id, "reborn.md");
      const snapReborn = await tiny.readFile(actor2, entry.id, "reborn.md", { atRevision: 2 });
      expect(liveReborn.createdBy).toBe("agent:beta");
      expect(liveReborn.createdBy).toBe(snapReborn.createdBy);
      expect(liveReborn.createdAt).toBe(snapReborn.createdAt);

      // Oversized body (> 1 MiB when namespace allows it) must store losslessly and not overflow PostgreSQL tsvector
      const bigCtx = await createIsolatedDriver(driver, {
        prefix: "big_tsv",
        namespaces: { big: { maxBodyBytes: 4 * 1024 * 1024 } },
      });
      try {
        const bigNs = bigCtx.vellum.entries("big");
        const { entry: bigEntry } = await bigNs.createEntry(actor, { title: "Large Document" });
        const largeBody = "凤凰架构关键词\n" + "分布式系统设计日志条目内容重复片段 ".repeat(60_000);
        expect(Buffer.byteLength(largeBody, "utf8")).toBeGreaterThan(1_500_000);
        const bigReceipt = await bigNs.writeFile(actor, bigEntry.id, "dump.log", { body: largeBody });
        expect(bigReceipt.bytes).toBe(Buffer.byteLength(largeBody, "utf8"));
        const readBig = await bigNs.readFile(actor, bigEntry.id, "dump.log", { maxLines: 1e9, maxBytes: 1e9 });
        expect(readBig.body).toBe(largeBody);
        const bigHits = await bigCtx.vellum.search(actor, { namespace: "big", query: "凤凰架构关键词" });
        expect(bigHits.items.some((h) => h.entryId === bigEntry.id)).toBe(true);
      } finally {
        await bigCtx.cleanup();
      }
      const readCrlf = await tiny.readFile(actor, entry.id, "crlf.md");
      expect(readCrlf.body).toBe("a\r\nb\r\n");
    });
  });
}
