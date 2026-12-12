import { afterEach, describe, expect, it } from "vitest";
import { VellumError } from "@dandi007/vellum";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  runNodeWorker,
  type DriverContext,
} from "./helpers/harness.js";

for (const driver of activeDrivers()) {
  describe(`[${driver}] 03. High-Concurrency CAS & Contiguous Append Sequences`, () => {
    let ctx: DriverContext | undefined;

    afterEach(async () => {
      if (ctx) {
        await ctx.cleanup();
        ctx = undefined;
      }
    });

    it("allows strictly 1 winner and N-1 REVISION_CONFLICT under 16 concurrent CAS updates", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "conc_cas" });
      const cases = ctx.vellum.entries("case");
      const actor = actorOf("acme", "agent:pool", "write");

      const { entry } = await cases.createEntry(actor, {
        title: "Contended Case",
        initialFiles: [{ filename: "index.md", body: "v1" }],
      });

      // 16 concurrent entry metadata CAS updates at expectedRevision=1
      const entryResults = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) =>
          cases.updateEntry(actorOf("acme", `agent:e${i}`, "write"), entry.id, {
            expectedRevision: 1,
            title: `Winner ${i}`,
          }),
        ),
      );
      const entryOk = entryResults.filter((r) => r.status === "fulfilled");
      const entryErr = entryResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(entryOk).toHaveLength(1);
      expect(entryErr).toHaveLength(15);
      for (const rej of entryErr) {
        expect(rej.reason).toBeInstanceOf(VellumError);
        expect((rej.reason as VellumError).code).toBe("REVISION_CONFLICT");
        expect((rej.reason as VellumError).details?.current_revision).toBe(2);
      }

      // 16 concurrent file CAS updates at expectedRevision=1
      const fileResults = await Promise.allSettled(
        Array.from({ length: 16 }, (_, i) =>
          cases.writeFile(actorOf("acme", `agent:f${i}`, "write"), entry.id, "index.md", {
            expectedRevision: 1,
            body: `body from ${i}`,
          }),
        ),
      );
      const fileOk = fileResults.filter((r) => r.status === "fulfilled");
      const fileErr = fileResults.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(fileOk).toHaveLength(1);
      expect(fileErr).toHaveLength(15);
      for (const rej of fileErr) {
        expect(rej.reason).toBeInstanceOf(VellumError);
        expect((rej.reason as VellumError).code).toBe("REVISION_CONFLICT");
        expect((rej.reason as VellumError).details?.current_revision).toBe(2);
      }
    });

    it("serializes independent transactions triggered asynchronously while another transaction is suspended mid-flight", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "conc_interleave" });
      const cases = ctx.vellum.entries("case");
      const actorA = actorOf("acme", "agent:a", "write");
      const actorB = actorOf("acme", "agent:b", "write");

      const { entry } = await cases.createEntry(actorA, {
        title: "Interleaved CAS Case",
        initialFiles: [{ filename: "index.md", body: "v1" }],
      });

      let releaseA!: () => void;
      const aInFlight = new Promise<void>((resolve) => {
        releaseA = resolve;
      });

      const txA = ctx.vellum.withTransaction(async (tx) => {
        const cur = await tx.entries("case").readFile(actorA, entry.id, "index.md");
        expect(cur.revision).toBe(1);
        releaseA();
        // Suspend inside active write transaction so independent Request B starts mid-flight
        await new Promise((r) => setTimeout(r, 40));
        return tx.entries("case").writeFile(actorA, entry.id, "index.md", {
          expectedRevision: 1,
          body: "written by A",
        });
      });

      await aInFlight;
      // Independent request B arrives while A holds the transaction open
      const reqB = cases.writeFile(actorB, entry.id, "index.md", {
        expectedRevision: 1,
        body: "written by B",
      });

      const [resA, resB] = await Promise.allSettled([txA, reqB]);
      expect(resA.status).toBe("fulfilled");
      expect(resB.status).toBe("rejected");
      expect((resB as PromiseRejectedResult).reason).toBeInstanceOf(VellumError);
      expect(((resB as PromiseRejectedResult).reason as VellumError).code).toBe("REVISION_CONFLICT");

      const finalFile = await cases.readFile(actorA, entry.id, "index.md");
      expect(finalFile.revision).toBe(2);
      expect(finalFile.body).toBe("written by A");
    });

    it("allocates strictly contiguous 1..16 sequences under 16 concurrent appendFile calls", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "conc_seq" });
      const cases = ctx.vellum.entries("case");
      const actor = actorOf("acme", "agent:alpha", "write");

      const { entry } = await cases.createEntry(actor, {
        title: "Ledger Concurrency",
        initialFiles: [{ filename: "history.md", body: "# History" }],
      });

      const appends = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          cases.appendFile(actorOf("acme", `agent:w${i}`, "write"), entry.id, "history.md", {
            format: (seq) => `### Entry #${seq}\nWritten by worker ${i}`,
          }),
        ),
      );

      const seqs = appends.map((a) => a.seq).sort((a, b) => a - b);
      expect(seqs).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));

      const final = await cases.readFile(actor, entry.id, "history.md");
      expect(final.revision).toBe(17);
      for (let s = 1; s <= 16; s++) {
        expect(final.body).toContain(`### Entry #${s}`);
      }

      // Distinct files under the same entry succeed concurrently without blocking each other
      const distinct = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          cases.writeFile(actor, entry.id, `note-${i}.md`, { body: `content ${i}` }),
        ),
      );
      expect(distinct).toHaveLength(10);
      expect(distinct.every((d) => d.revision === 1)).toBe(true);
    });

    if (driver === "sqlite") {
      it("maintains contiguous appendFile sequences across 6 independent OS processes sharing one SQLite WAL file", async () => {
        ctx = await createIsolatedDriver("sqlite", { prefix: "conc_mp" });
        const cases = ctx.vellum.entries("case");
        const actor = actorOf("acme", "agent:main", "write");
        const { entry } = await cases.createEntry(actor, {
          title: "Multi-Process SQLite WAL",
          initialFiles: [{ filename: "ledger.md", body: "# Ledger" }],
        });

        const workerScript = `
          import { openVellum } from "@dandi007/vellum";
          const v = await openVellum({ storage: { driver: "sqlite", path: process.env.DB_PATH } });
          const cases = v.entries("case");
          const actor = { tenant: "acme", actor: process.env.ACTOR, scope: "write" };
          const seqs = [];
          for (let i = 0; i < 3; i++) {
            const r = await cases.appendFile(actor, process.env.ENTRY_ID, "ledger.md", {
              format: (seq) => "### #" + seq + " from " + process.env.ACTOR + "-" + i,
            });
            seqs.push(r.seq);
          }
          await v.close();
          process.stdout.write(JSON.stringify(seqs));
        `;

        const outputs = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            runNodeWorker(workerScript, {
              DB_PATH: ctx!.dbPath!,
              ENTRY_ID: entry.id,
              ACTOR: `proc:${i}`,
            }),
          ),
        );

        const allSeqs = outputs
          .flatMap((o) => JSON.parse(o.stdout) as number[])
          .sort((a, b) => a - b);
        expect(allSeqs).toEqual(Array.from({ length: 18 }, (_, i) => i + 1));
      });
    }
  });
}
