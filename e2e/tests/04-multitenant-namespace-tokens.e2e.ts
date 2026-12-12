import { afterEach, describe, expect, it } from "vitest";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  expectVellumError,
  scanPostgresTokensForPlaintext,
  scanSqliteFilesForPlaintext,
  type DriverContext,
} from "./helpers/harness.js";

for (const driver of activeDrivers()) {
  describe(`[${driver}] 04. Multi-Tenant, Namespace Isolation & Token Security`, () => {
    let ctx: DriverContext | undefined;

    afterEach(async () => {
      if (ctx) {
        await ctx.cleanup();
        ctx = undefined;
      }
    });

    it("enforces strict cross-tenant and cross-namespace isolation across read, list, search, write, and snapshots", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "iso_tenant" });
      const v = ctx.vellum;
      const acme = actorOf("acme", "agent:a", "write");
      const beta = actorOf("beta", "agent:b", "write");

      const { entry: acmeCase } = await v.entries("case").createEntry(acme, {
        title: "Acme Secret Roadmap",
        initialFiles: [{ filename: "index.md", body: "Confidential quantum blueprint alpha-99" }],
      });
      const acmeWiki = await v.docs("wiki").createDoc(acme, {
        title: "Acme Internal Runbook",
        body: "Confidential quantum blueprint alpha-99 in wiki",
      });

      // Beta cannot see, read, edit, delete, or search Acme's data even knowing exact IDs
      expect(await v.entries("case").getEntry(beta, acmeCase.id)).toBeNull();
      expect((await v.entries("case").listEntries(beta)).items).toHaveLength(0);
      await expectVellumError(v.entries("case").readFile(beta, acmeCase.id, "index.md"), "NOT_FOUND");
      await expectVellumError(
        v.entries("case").readFile(beta, acmeCase.id, "index.md", { atRevision: 1 }),
        "NOT_FOUND",
      );
      await expectVellumError(
        v.entries("case").writeFile(beta, acmeCase.id, "index.md", { expectedRevision: 1, body: "pwned" }),
        "NOT_FOUND",
      );
      await expectVellumError(
        v.entries("case").deleteEntry(beta, acmeCase.id, { expectedRevision: 1 }),
        "NOT_FOUND",
      );
      expect((await v.search(beta, { query: "quantum" })).items).toHaveLength(0);
      expect((await v.search(beta, { query: "alpha-99" })).items).toHaveLength(0);

      // Cross-namespace isolation within the SAME tenant
      expect(await v.entries("memory").getEntry(acme, acmeCase.id)).toBeNull();
      expect((await v.docs("memory").listDocs(acme)).items).toHaveLength(0);
      const caseOnlySearch = await v.search(acme, { namespace: "case", query: "quantum" });
      expect(caseOnlySearch.items.map((h) => h.entryId)).toEqual([acmeCase.id]);
      const wikiOnlySearch = await v.search(acme, { namespace: "wiki", query: "quantum" });
      expect(wikiOnlySearch.items.map((h) => h.entryId)).toEqual([acmeWiki.id]);

      // Verify Acme's original content untouched
      const check = await v.entries("case").readFile(acme, acmeCase.id, "index.md");
      expect(check.body).toBe("Confidential quantum blueprint alpha-99");
    });

    it("enforces token lifecycle, read-only scope, namespace allowlist, and zero plaintext at rest", async () => {
      let nowMs = Date.parse("2026-03-01T00:00:00.000Z");
      ctx = await createIsolatedDriver(driver, {
        prefix: "iso_tok",
        clock: () => new Date(nowMs),
      });
      const v = ctx.vellum;

      const writeTok = await v.tokens.issue({
        tenant: "acme",
        actor: "agent:writer",
        scope: "write",
        label: "Full tenant write",
      });
      const readTok = await v.tokens.issue({
        tenant: "acme",
        actor: "agent:reader",
        scope: "read",
        label: "Read only",
      });
      const wikiOnlyTok = await v.tokens.issue({
        tenant: "acme",
        actor: "worker:ingest",
        scope: "write",
        namespaces: ["wiki"],
        label: "Wiki-scoped worker",
      });
      const shortLivedTok = await v.tokens.issue({
        tenant: "acme",
        actor: "agent:temp",
        scope: "read",
        ttlMs: 60_000,
      });

      // Token list NEVER leaks plaintext or hashes
      const listed = await v.tokens.list({ tenant: "acme" });
      expect(listed).toHaveLength(4);
      const serializedList = JSON.stringify(listed);
      expect(serializedList).not.toContain(writeTok.token);
      expect(serializedList).not.toContain(wikiOnlyTok.token);

      // Raw storage zero-plaintext scan!
      if (driver === "sqlite") {
        expect(scanSqliteFilesForPlaintext(ctx.dbPath!, writeTok.token)).toBe(false);
        expect(scanSqliteFilesForPlaintext(ctx.dbPath!, wikiOnlyTok.token)).toBe(false);
      } else {
        expect(await scanPostgresTokensForPlaintext(ctx.pgSchema!, writeTok.token)).toBe(false);
        expect(await scanPostgresTokensForPlaintext(ctx.pgSchema!, wikiOnlyTok.token)).toBe(false);
      }

      // Resolve valid tokens and exercise scope + namespace allowlist enforcement
      const writer = await v.tokens.resolve(writeTok.token);
      const reader = await v.tokens.resolve(readTok.token);
      const wikiWorker = await v.tokens.resolve(wikiOnlyTok.token);

      const { entry } = await v.entries("case").createEntry(writer, {
        title: "Protected Case",
        initialFiles: [{ filename: "index.md", body: "hello" }],
      });

      // Read-only actor can read/list/search but cannot write
      expect((await v.entries("case").getEntry(reader, entry.id))?.title).toBe("Protected Case");
      await expectVellumError(
        v.entries("case").createEntry(reader, { title: "Denied" }),
        "FORBIDDEN",
      );
      await expectVellumError(
        v.entries("case").writeFile(reader, entry.id, "x.md", { body: "denied" }),
        "FORBIDDEN",
      );

      // Namespace-scoped token succeeds in 'wiki', FORBIDDEN in 'case' (both read and write!)
      const doc = await v.docs("wiki").createDoc(wikiWorker, { title: "Ingested Page", body: "ok" });
      expect(doc.title).toBe("Ingested Page");
      await expectVellumError(v.entries("case").getEntry(wikiWorker, entry.id), "FORBIDDEN");
      await expectVellumError(v.entries("case").listEntries(wikiWorker), "FORBIDDEN");
      await expectVellumError(v.entries("case").createEntry(wikiWorker, { title: "Nope" }), "FORBIDDEN");
      await expectVellumError(v.search(wikiWorker, { namespace: "case", query: "hello" }), "FORBIDDEN");
      // Empty namespace array MUST NOT bypass namespace allowlist
      await expectVellumError(v.search(wikiWorker, { namespace: [], query: "hello" }), "INVALID_INPUT");

      // Missing / bogus token -> UNAUTHORIZED
      await expectVellumError(v.tokens.resolve(null), "UNAUTHORIZED");
      await expectVellumError(v.tokens.resolve("vlm_bogus_token"), "UNAUTHORIZED");

      // Expired token -> TOKEN_EXPIRED
      nowMs += 120_000;
      await expectVellumError(v.tokens.resolve(shortLivedTok.token), "TOKEN_EXPIRED");

      // Revoked token -> UNAUTHORIZED immediately
      const rev = await v.tokens.revoke(writeTok.id);
      expect(rev.revoked).toBe(true);
      await expectVellumError(v.tokens.resolve(writeTok.token), "UNAUTHORIZED");
    });
  });
}
