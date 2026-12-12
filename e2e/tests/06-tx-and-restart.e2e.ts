import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  dataDir,
  expectVellumError,
  stateDir,
} from "./helpers/harness.js";

const PHASE = process.env["VELLUM_RESTART_PHASE"] ?? "single";
const STATE_FILE = join(stateDir(), "restart-state.json");
const FIXED_SQLITE_PATH = join(dataDir(), "restart_durability.db");
const FIXED_PG_SCHEMA = "e2e_restart_durability";

interface RestartSeedState {
  entryId: string;
  docId: string;
  activeToken: string;
  revokedToken: string;
}

describe(`06. Transaction Atomicity & Real Restart Durability (phase=${PHASE})`, () => {
  if (PHASE === "seed" || PHASE === "single") {
    for (const driver of activeDrivers()) {
      it(`[${driver}] rolls back all writes, snapshots, and search indexes on withTransaction failure`, async () => {
        const ctx = await createIsolatedDriver(driver, { prefix: "tx_rb" });
        try {
          const actor = actorOf("acme", "agent:tx", "write");
          const cases = ctx.vellum.entries("case");
          const { entry } = await cases.createEntry(actor, {
            title: "Committed Base",
            initialFiles: [{ filename: "index.md", body: "baseline-token-xyz" }],
          });

          await expect(
            ctx.vellum.withTransaction(async (tx) => {
              await tx.entries("case").writeFile(actor, entry.id, "index.md", {
                expectedRevision: 1,
                body: "uncommitted-ghost-999",
              });
              await tx.entries("case").writeFile(actor, entry.id, "temp.md", {
                body: "should-never-exist",
              });
              throw new Error("boom inside tx");
            }),
          ).rejects.toThrow("boom inside tx");

          // Verify zero partial state leaked
          const read = await cases.readFile(actor, entry.id, "index.md");
          expect(read.revision).toBe(1);
          expect(read.body).toBe("baseline-token-xyz");
          await expectVellumError(cases.readFile(actor, entry.id, "temp.md"), "NOT_FOUND");
          expect((await ctx.vellum.search(actor, { namespace: "case", query: "uncommitted-ghost-999" })).items).toHaveLength(0);
        } finally {
          await ctx.cleanup();
        }
      });
    }

    it("seeds durable multi-revision data, revoked token, and next_seq before real restart", async () => {
      const stateByDriver: Record<string, RestartSeedState> = {};

      for (const driver of activeDrivers()) {
        const ctx = await createIsolatedDriver(driver, {
          prefix: "restart",
          fixedSqlitePath: FIXED_SQLITE_PATH,
          fixedPgSchema: FIXED_PG_SCHEMA,
          keepOnCleanup: true,
        });
        try {
          const v = ctx.vellum;
          const activeTok = await v.tokens.issue({
            tenant: "acme",
            actor: "agent:survivor",
            scope: "write",
          });
          const revokedTok = await v.tokens.issue({
            tenant: "acme",
            actor: "agent:revoked",
            scope: "write",
          });
          await v.tokens.revoke(revokedTok.id);

          const actor = await v.tokens.resolve(activeTok.token);
          const { entry } = await v.entries("case").createEntry(actor, {
            title: "持久化重启验收",
            initialFiles: [{ filename: "history.md", body: "# History" }],
          });
          const a1 = await v.entries("case").appendFile(actor, entry.id, "history.md", {
            format: (seq) => `### #${seq} 重启前记录一`,
          });
          const a2 = await v.entries("case").appendFile(actor, entry.id, "history.md", {
            format: (seq) => `### #${seq} 重启前记录二`,
          });
          expect([a1.seq, a2.seq]).toEqual([1, 2]);

          const doc = await v.docs("wiki").createDoc(actor, {
            title: "重启快照验证页",
            body: "版本一：原始正文",
          });
          await v.docs("wiki").writeDocBody(actor, doc.id, {
            expectedRevision: 1,
            body: "版本二：重启前更新后的中文检索锚点",
          });

          stateByDriver[driver] = {
            entryId: entry.id,
            docId: doc.id,
            activeToken: activeTok.token,
            revokedToken: revokedTok.token,
          };
        } finally {
          await ctx.cleanup();
        }
      }

      writeFileSync(STATE_FILE, JSON.stringify(stateByDriver, null, 2), "utf8");
    });
  }

  if (PHASE === "verify" || PHASE === "single") {
    it("verifies snapshots, CJK search, revoked tokens, and contiguous next_seq after real restart", async () => {
      expect(existsSync(STATE_FILE)).toBe(true);
      const stateByDriver = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Record<string, RestartSeedState>;

      for (const driver of activeDrivers()) {
        const seeded = stateByDriver[driver];
        expect(seeded).toBeDefined();

        const ctx = await createIsolatedDriver(driver, {
          prefix: "restart_verify",
          fixedSqlitePath: FIXED_SQLITE_PATH,
          fixedPgSchema: FIXED_PG_SCHEMA,
          keepOnCleanup: false,
        });
        try {
          const v = ctx.vellum;
          // Revoked token MUST still fail after restart
          await expectVellumError(v.tokens.resolve(seeded!.revokedToken), "UNAUTHORIZED");

          // Active token still resolves
          const actor = await v.tokens.resolve(seeded!.activeToken);

          // Latest body & atRevision=1 snapshot survived restart intact
          const latestDoc = await v.docs("wiki").getDoc(actor, seeded!.docId);
          expect(latestDoc?.bodyRevision).toBe(2);
          expect(latestDoc?.body).toContain("中文检索锚点");

          const snap1 = await v.docs("wiki").getDoc(actor, seeded!.docId, { atRevision: 1 });
          expect(snap1?.body).toBe("版本一：原始正文");

          // CJK full-text search survived restart
          const hits = await v.search(actor, { namespace: "wiki", query: "中文检索锚点" });
          expect(hits.items.map((h) => h.entryId)).toEqual([seeded!.docId]);

          // Appending to ledger strictly continues from seq #3!
          const a3 = await v.entries("case").appendFile(actor, seeded!.entryId, "history.md", {
            format: (seq) => `### #${seq} 重启后续写`,
          });
          expect(a3.seq).toBe(3);
        } finally {
          await ctx.cleanup();
        }
      }
    });
  }
});
