import { afterEach, describe, expect, it } from "vitest";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  expectVellumError,
  type DriverContext,
} from "./helpers/harness.js";

for (const driver of activeDrivers()) {
  describe(`[${driver}] 02. Invariants: uniqueTitle, maintenance, INV-4 & metaFilter`, () => {
    let ctx: DriverContext | undefined;

    afterEach(async () => {
      if (ctx) {
        await ctx.cleanup();
        ctx = undefined;
      }
    });

    it("enforces uniqueTitle per (tenant, namespace) and releases title on soft delete", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "inv_title" });
      const wiki = ctx.vellum.docs("wiki");
      const alice = actorOf("acme", "human:alice", "write");
      const bob = actorOf("beta", "human:bob", "write");

      const first = await wiki.createDoc(alice, { title: "Distributed Consensus", body: "v1" });
      // Duplicate live title in same tenant+namespace -> TITLE_CONFLICT
      const conflict = await expectVellumError(
        wiki.createDoc(alice, { title: "Distributed Consensus", body: "v2" }),
        "TITLE_CONFLICT",
      );
      expect(conflict.details?.existing_id).toBe(first.id);

      // Same title in different tenant is allowed
      const bobDoc = await wiki.createDoc(bob, { title: "Distributed Consensus", body: "bob's copy" });
      expect(bobDoc.id).not.toBe(first.id);

      // Renaming another page to an existing live title -> TITLE_CONFLICT
      const second = await wiki.createDoc(alice, { title: "Other Topic", body: "other" });
      await expectVellumError(
        wiki.updateDocMeta(alice, second.id, { expectedRevision: 1, title: "Distributed Consensus" }),
        "TITLE_CONFLICT",
      );

      // Soft deleting first page releases title for reuse!
      await wiki.deleteDoc(alice, first.id, { expectedMetaRevision: 1 });
      const recreated = await wiki.createDoc(alice, { title: "Distributed Consensus", body: "reborn" });
      expect(recreated.title).toBe("Distributed Consensus");
      expect(recreated.body).toBe("reborn");
    });

    it("preserves updated_at/updated_by on maintenance writes and enforces INV-4 archive preservation", async () => {
      let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
      ctx = await createIsolatedDriver(driver, {
        prefix: "inv_maint",
        clock: () => new Date(nowMs),
      });
      const wiki = ctx.vellum.docs("wiki");
      const cases = ctx.vellum.entries("case");
      const alice = actorOf("acme", "human:alice", "write");
      const bot = actorOf("acme", "agent:curator", "write");

      const doc = await wiki.createDoc(alice, {
        title: "Storage Engine Notes",
        body: "original",
        meta: { collections: [] },
      });
      const initialUpdatedAt = doc.updatedAt;

      // Advance clock by 1 hour and toggle favorite with maintenance: true
      nowMs += 3600_000;
      const fav = await wiki.updateDocMeta(bot, doc.id, {
        expectedRevision: 1,
        metaMerge: { collections: ["default"] },
        maintenance: true,
      });
      expect(fav.metaRevision).toBe(2);
      expect(fav.updatedAt).toBe(initialUpdatedAt);
      expect(fav.updatedBy).toBe("human:alice");

      // Body maintenance edit also preserves entries.updated_at & updated_by
      nowMs += 3600_000;
      await wiki.editDocBody(bot, doc.id, {
        expectedRevision: 1,
        edits: [{ old: "original", new: "original + backlink" }],
        maintenance: true,
      });
      const reloaded = await wiki.getDoc(alice, doc.id);
      expect(reloaded?.bodyRevision).toBe(2);
      expect(reloaded?.updatedAt).toBe(initialUpdatedAt);
      expect(reloaded?.updatedBy).toBe("human:alice");

      // Normal write (maintenance omitted/false) DOES advance updated_at & updated_by
      nowMs += 3600_000;
      await wiki.writeDocBody(bot, doc.id, { expectedRevision: 2, body: "real edit" });
      const afterReal = await wiki.getDoc(alice, doc.id);
      expect(afterReal?.updatedAt).toBe(new Date(nowMs).toISOString());
      expect(afterReal?.updatedBy).toBe("agent:curator");

      // INV-4: writing a file under an archived Case refreshes updated_at but NEVER unarchives it
      nowMs += 3600_000;
      const { entry: c } = await cases.createEntry(alice, {
        title: "Archived Investigation",
        archived: true,
        initialFiles: [{ filename: "index.md", body: "closed" }],
      });
      const archivedAt = c.updatedAt;

      nowMs += 3600_000;
      await cases.writeFile(bot, c.id, "addendum.md", { body: "post-mortem note" });
      const fetched = await cases.getEntry(alice, c.id);
      expect(fetched?.archived).toBe(true);
      expect(fetched?.updatedAt).toBe(new Date(nowMs).toISOString());
      expect(fetched?.updatedAt).not.toBe(archivedAt);
    });

    it("supports metaFilter (equality & array containment), archived filter, and stable cursor pagination", async () => {
      let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
      ctx = await createIsolatedDriver(driver, {
        prefix: "inv_list",
        clock: () => new Date((nowMs += 1000)),
      });
      const wiki = ctx.vellum.docs("wiki");
      const actor = actorOf("acme", "agent:ingest", "write");

      const d1 = await wiki.createDoc(actor, {
        title: "Paper A",
        body: "body a",
        tags: ["ml", "raw"],
        meta: { type: "paper", sources: ["https://example.com/a", "https://example.com/shared"], collections: ["default"] },
      });
      const d2 = await wiki.createDoc(actor, {
        title: "Note B",
        body: "body b",
        tags: ["ops"],
        meta: { type: "card", sources: ["https://example.com/b"], collections: [] },
      });
      const d3 = await wiki.createDoc(actor, {
        title: "Paper C",
        body: "body c",
        tags: ["ml"],
        meta: { type: "paper", sources: ["https://example.com/shared"], collections: ["default"] },
      });
      const d4 = await wiki.createDoc(actor, {
        title: "Archived D",
        body: "body d",
        archived: true,
        meta: { type: "paper", sources: ["https://example.com/shared"] },
      });

      // Default list hides archived and orders newest first
      const page1 = await wiki.listDocs(actor, { limit: 2 });
      expect(page1.items.map((x) => x.id)).toEqual([d3.id, d2.id]);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await wiki.listDocs(actor, { limit: 2, cursor: page1.nextCursor! });
      expect(page2.items.map((x) => x.id)).toEqual([d1.id]);
      expect(page2.nextCursor).toBeNull();

      // includeArchived surfaces d4
      const all = await wiki.listDocs(actor, { includeArchived: true, limit: 10 });
      expect(all.items.map((x) => x.id)).toEqual([d4.id, d3.id, d2.id, d1.id]);

      // metaFilter: exact scalar + array containment (capture-ingest-worker dedup pattern!)
      const sharedSources = await wiki.listDocs(actor, {
        metaFilter: { type: "paper", sources: ["https://example.com/shared"] },
      });
      expect(sharedSources.items.map((x) => x.id)).toEqual([d3.id, d1.id]);

      const favorites = await wiki.listDocs(actor, {
        metaFilter: { collections: ["default"] },
      });
      expect(favorites.items.map((x) => x.id)).toEqual([d3.id, d1.id]);

      // Invalid updatedSince & forged cursor timestamp must consistently reject with INVALID_INPUT on both drivers
      await expectVellumError(wiki.listDocs(actor, { updatedSince: "not-a-timestamp" }), "INVALID_INPUT");
      const forgedCursor = Buffer.from(JSON.stringify({ u: "garbage-date", i: "w-1" }), "utf8").toString("base64url");
      await expectVellumError(wiki.listDocs(actor, { cursor: forgedCursor }), "INVALID_INPUT");
    });
  });
}
