import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { openVellum, VellumError, type BlobStore, type ExportRow } from "@dandi007/vellum";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  dataDir,
  ensureE2eS3Bucket,
  expectVellumError,
  pgUrl,
  readStreamToBuffer,
  s3BlobConfig,
  type DriverContext,
} from "./helpers/harness.js";

function sha256Buf(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function* chunkedStream(buf: Uint8Array, chunkSize: number): AsyncIterable<Uint8Array> {
  for (let off = 0; off < buf.byteLength; off += chunkSize) {
    yield buf.subarray(off, Math.min(buf.byteLength, off + chunkSize));
  }
}

for (const driver of activeDrivers()) {
  describe(`[${driver}] 09. Virtual Relative Paths & S3 Binary Blobs`, () => {
    let ctx: DriverContext | undefined;

    afterEach(async () => {
      if (ctx) {
        await ctx.cleanup();
        ctx = undefined;
      }
    });

    it("supports S3-style relative paths, exact prefix filtering (with % and _), and rejects invalid paths/prefixes", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "vpaths" });
      const cases = ctx.vellum.entries("case");
      const actor = actorOf("acme", "agent:path", "write");

      const { entry } = await cases.createEntry(actor, {
        title: "Virtual Paths Case",
        initialFiles: [
          { filename: "index.md", body: "# Root" },
          { filename: "phase4/inputs/C1.md", body: "input c1" },
          { filename: "phase4/draft/C1.md", body: "draft c1" },
          { filename: "100%_raw/a_b/note.md", body: "literal wildcards" },
          { filename: "1000_raw/other.md", body: "must not match 100%_" },
          { filename: "中文目录/2026/架构记录.md", body: "多级中文路径" },
          { filename: "📷/image.txt", body: "astral unicode prefix" },
        ],
      });

      const all = await cases.listFiles(actor, entry.id);
      expect(all.map((f) => f.filename)).toEqual([
        "100%_raw/a_b/note.md",
        "1000_raw/other.md",
        "index.md",
        "phase4/draft/C1.md",
        "phase4/inputs/C1.md",
        "中文目录/2026/架构记录.md",
        "📷/image.txt",
      ]);

      const phase4 = await cases.listFiles(actor, entry.id, { prefix: "phase4/" });
      expect(phase4.map((f) => f.filename)).toEqual(["phase4/draft/C1.md", "phase4/inputs/C1.md"]);

      // '%' and '_' in prefix MUST match literally, NOT as SQL LIKE wildcards
      const pct = await cases.listFiles(actor, entry.id, { prefix: "100%_" });
      expect(pct.map((f) => f.filename)).toEqual(["100%_raw/a_b/note.md"]);

      // Astral-plane Unicode (surrogate pair in UTF-16) prefix MUST match identically on SQLite & PostgreSQL
      const emojiPrefix = await cases.listFiles(actor, entry.id, { prefix: "📷/" });
      expect(emojiPrefix.map((f) => f.filename)).toEqual(["📷/image.txt"]);

      // Entry IDs containing '/' (legacy v0.1.4 compatibility) MUST NOT collide with nested filenames in computeDigests
      await cases.createEntry(actor, {
        id: "a/b",
        title: "Legacy Slash ID",
        initialFiles: [{ filename: "c", body: "entry-ab-file-c" }],
      });
      await cases.createEntry(actor, {
        id: "a",
        title: "Nested File Entry",
        initialFiles: [{ filename: "b/c", body: "entry-a-file-bc" }],
      });
      const beforeDigest = await ctx.vellum.computeDigests({ tenant: "acme", namespace: "case" });
      expect(beforeDigest.fileDigests["acme/case/a%2Fb/c"]?.revision).toBe(1);
      expect(beforeDigest.fileDigests["acme/case/a/b/c"]?.revision).toBe(1);
      expect(beforeDigest.snapshotDigests["acme/case/a%2Fb/c@1"]).toBeDefined();
      expect(beforeDigest.snapshotDigests["acme/case/a/b/c@1"]).toBeDefined();
      expect(beforeDigest.snapshotDigests["acme/case/a%2Fb/c@1"]).not.toBe(
        beforeDigest.snapshotDigests["acme/case/a/b/c@1"],
      );
      await cases.writeFile(actor, "a/b", "c", { body: "entry-ab-file-c-v2", expectedRevision: 1 });
      const afterDigest = await ctx.vellum.computeDigests({ tenant: "acme", namespace: "case" });
      expect(afterDigest).not.toEqual(beforeDigest);

      // Nested edits & reads work identically to root files
      const edited = await cases.editFile(actor, entry.id, "phase4/inputs/C1.md", {
        expectedRevision: 1,
        edits: [{ old: "input c1", new: "input c1 updated" }],
      });
      expect(edited.revision).toBe(2);
      expect((await cases.readFile(actor, entry.id, "phase4/inputs/C1.md")).body).toBe("input c1 updated");

      // Invalid prefixes rejected
      for (const badPrefix of ["", "/", "/phase4", "phase4//inputs", "../escape", "a\\b"]) {
        await expectVellumError(cases.listFiles(actor, entry.id, { prefix: badPrefix }), "INVALID_INPUT");
      }
    });

    it("handles full S3 binary lifecycle: upload (buffer & stream), CAS, snapshots, delete, search, auth, and tenant isolation", async () => {
      const s3Prefix = `test-bin-${randomBytes(4).toString("hex")}`;
      const bucketInit = await ensureE2eS3Bucket(s3Prefix);
      await bucketInit.close();

      ctx = await createIsolatedDriver(driver, {
        prefix: "s3bin",
        blobs: s3BlobConfig(s3Prefix),
        namespaces: {
          case: { maxBodyBytes: 1024 * 1024, maxBinaryBytes: 64 * 1024 },
        },
      });
      const v = ctx.vellum;
      const cases = v.entries("case");
      const aliceWrite = actorOf("acme", "user:alice", "write");
      const aliceRead = actorOf("acme", "user:alice-ro", "read");
      const bobWrite = actorOf("other-org", "user:bob", "write");

      const { entry } = await cases.createEntry(aliceWrite, {
        title: "Blender Render Artifacts",
        tags: ["render", "visual"],
        initialFiles: [{ filename: "index.md", body: "# Overview" }],
      });

      // 1. Upload binary rev 1 via Uint8Array (with NUL bytes!)
      const pngV1 = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
        randomBytes(4096),
      ]);
      const sha1 = sha256Buf(pngV1);
      const r1 = await cases.writeBinaryFile(aliceWrite, entry.id, "phase4/inputs/C1.png", {
        data: pngV1,
        mimeType: "image/png",
      });
      expect(r1.contentKind).toBe("binary");
      expect(r1.mimeType).toBe("image/png");
      expect(r1.bytes).toBe(pngV1.byteLength);
      expect(r1.lines).toBe(0);
      expect(r1.revision).toBe(1);
      expect(r1.sha256).toBe(sha1);

      // 2. getFileMeta & listFiles reflect binary metadata
      const meta = await cases.getFileMeta(aliceRead, entry.id, "phase4/inputs/C1.png");
      expect(meta?.contentKind).toBe("binary");
      expect(meta?.mimeType).toBe("image/png");
      expect(meta?.sha256).toBe(sha1);
      expect(meta?.bytes).toBe(pngV1.byteLength);

      // 3. Read-only actor can readBinaryFile, cannot writeBinaryFile or deleteFile
      const read1 = await cases.readBinaryFile(aliceRead, entry.id, "phase4/inputs/C1.png");
      expect(read1.sha256).toBe(sha1);
      expect(read1.mimeType).toBe("image/png");
      expect(await readStreamToBuffer(read1.stream)).toEqual(pngV1);

      await expectVellumError(
        cases.writeBinaryFile(aliceRead, entry.id, "phase4/inputs/denied.png", { data: pngV1 }),
        "FORBIDDEN",
      );

      // 4. Cross-tenant actor cannot read or overwrite
      await expectVellumError(cases.readBinaryFile(bobWrite, entry.id, "phase4/inputs/C1.png"), "NOT_FOUND");
      await expectVellumError(
        cases.writeBinaryFile(bobWrite, entry.id, "phase4/inputs/C1.png", { data: pngV1 }),
        "NOT_FOUND",
      );

      // 5. Type safety: text APIs reject binary file, binary API rejects live text file
      const binReadErr = await expectVellumError(
        cases.readFile(aliceRead, entry.id, "phase4/inputs/C1.png"),
        "BINARY_FILE",
      );
      expect(binReadErr.details?.["sha256"]).toBe(sha1);
      await expectVellumError(
        cases.writeFile(aliceWrite, entry.id, "phase4/inputs/C1.png", { body: "text", expectedRevision: 1 }),
        "CONTENT_KIND_MISMATCH",
      );
      await expectVellumError(
        cases.editFile(aliceWrite, entry.id, "phase4/inputs/C1.png", {
          expectedRevision: 1,
          edits: [{ old: "a", new: "b" }],
        }),
        "BINARY_FILE",
      );
      await expectVellumError(
        cases.appendFile(aliceWrite, entry.id, "phase4/inputs/C1.png", { format: () => "x" }),
        "BINARY_FILE",
      );
      await expectVellumError(
        cases.writeBinaryFile(aliceWrite, entry.id, "index.md", { data: pngV1, expectedRevision: 1 }),
        "CONTENT_KIND_MISMATCH",
      );
      await expectVellumError(cases.readBinaryFile(aliceRead, entry.id, "index.md"), "CONTENT_KIND_MISMATCH");

      // 6. CAS enforcement & streaming overwrite rev 1 -> rev 2
      const stale = await expectVellumError(
        cases.writeBinaryFile(aliceWrite, entry.id, "phase4/inputs/C1.png", { data: pngV1 }),
        "REVISION_CONFLICT",
      );
      expect(stale.details?.current_revision).toBe(1);

      const pngV2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), randomBytes(8192)]);
      const sha2 = sha256Buf(pngV2);
      const r2 = await cases.writeBinaryFile(aliceWrite, entry.id, "phase4/inputs/C1.png", {
        data: chunkedStream(pngV2, 1024),
        mimeType: "image/png",
        expectedRevision: 1,
      });
      expect(r2.revision).toBe(2);
      expect(r2.sha256).toBe(sha2);

      // 7. Max binary size limit enforced before DB mutation
      await expectVellumError(
        cases.writeBinaryFile(aliceWrite, entry.id, "phase4/inputs/too-big.bin", {
          data: randomBytes(64 * 1024 + 1),
        }),
        "INVALID_INPUT",
      );

      // 8. Full-text search locates binary file by filename without crashing
      const searchHits = await v.search(aliceRead, { namespace: "case", query: "C1.png" });
      expect(searchHits.items.some((h) => h.filename === "phase4/inputs/C1.png")).toBe(true);

      // 9. Delete binary file -> hidden from listFiles & live read, both rev 1 & rev 2 snapshots remain readable!
      await cases.deleteFile(aliceWrite, entry.id, "phase4/inputs/C1.png", { expectedRevision: 2 });
      await expectVellumError(cases.readBinaryFile(aliceRead, entry.id, "phase4/inputs/C1.png"), "NOT_FOUND");
      const snap1 = await cases.readBinaryFile(aliceRead, entry.id, "phase4/inputs/C1.png", { atRevision: 1 });
      expect(await readStreamToBuffer(snap1.stream)).toEqual(pngV1);
      const snap2 = await cases.readBinaryFile(aliceRead, entry.id, "phase4/inputs/C1.png", { atRevision: 2 });
      expect(await readStreamToBuffer(snap2.stream)).toEqual(pngV2);

      // 10. listReferencedBlobKeys tracks both rev1 and rev2 tenant-scoped blob keys
      const refs = await v.listReferencedBlobKeys({ tenant: "acme" });
      expect(refs.has(`acme/sha256/${sha1.slice(0, 2)}/${sha1.slice(2, 4)}/${sha1}`)).toBe(true);
      expect(refs.has(`acme/sha256/${sha2.slice(0, 2)}/${sha2.slice(2, 4)}/${sha2}`)).toBe(true);
      expect((await v.listReferencedBlobKeys({ tenant: "other-org" })).size).toBe(0);

      // 11. Export / Import / computeDigests parity with binary + virtual path files
      const exported: ExportRow[] = [];
      for await (const row of v.exportRows()) {
        exported.push(row);
      }
      const srcDigest = await v.computeDigests();
      expect(srcDigest.fileDigests[`acme/case/${entry.id}/phase4/inputs/C1.png`]?.sha256).toBe(sha2);
      expect(srcDigest.snapshotDigests[`acme/case/${entry.id}/phase4/inputs/C1.png@1`]).toBe(sha1);

      // Tampered import row where blobKey != buildTenantBlobKey(tenant, sha256) MUST be rejected
      const tampered = structuredClone(exported);
      const entryRow = tampered.find((r) => r.kind === "entry");
      if (entryRow && entryRow.kind === "entry") {
        const binFile = entryRow.files.find((f) => f.filename === "phase4/inputs/C1.png");
        if (binFile) {
          binFile.blobKey = `other-org/sha256/${sha2.slice(0, 2)}/${sha2.slice(2, 4)}/${sha2}`;
        }
      }
      const tamperDst = await createIsolatedDriver(driver, { prefix: "s3bin_tamper", blobs: s3BlobConfig(s3Prefix) });
      try {
        await expectVellumError(tamperDst.vellum.importRows(tampered), "INVALID_INPUT");
      } finally {
        await tamperDst.cleanup();
      }

      // Tampered import row where snapshot rev === file.revision disagrees with file content MUST be rejected
      const mismatchedSnap = structuredClone(exported);
      const mismatchEntry = mismatchedSnap.find((r) => r.kind === "entry");
      if (mismatchEntry && mismatchEntry.kind === "entry") {
        const binFile = mismatchEntry.files.find((f) => f.filename === "phase4/inputs/C1.png");
        const snapRev2 = binFile?.snapshots.find((s) => s.revision === 2);
        if (snapRev2) {
          snapRev2.sha256 = sha1;
          snapRev2.blobKey = `acme/sha256/${sha1.slice(0, 2)}/${sha1.slice(2, 4)}/${sha1}`;
          snapRev2.bytes = pngV1.byteLength;
        }
      }
      const mismatchDst = await createIsolatedDriver(driver, { prefix: "s3bin_mismatch", blobs: s3BlobConfig(s3Prefix) });
      try {
        await expectVellumError(mismatchDst.vellum.importRows(mismatchedSnap), "INVALID_INPUT");
      } finally {
        await mismatchDst.cleanup();
      }

      const dstCtx = await createIsolatedDriver(driver, { prefix: "s3bin_dst", blobs: s3BlobConfig(s3Prefix) });
      try {
        const rep = await dstCtx.vellum.importRows(exported);
        expect(rep.entriesImported).toBe(1);
        expect(rep.filesImported).toBe(2);
        const dstDigest = await dstCtx.vellum.computeDigests();
        expect(dstDigest).toEqual(srcDigest);
        const importedSnap1 = await dstCtx.vellum
          .entries("case")
          .readBinaryFile(aliceRead, entry.id, "phase4/inputs/C1.png", { atRevision: 1 });
        expect(await readStreamToBuffer(importedSnap1.stream)).toEqual(pngV1);
      } finally {
        await dstCtx.cleanup();
      }
    });

    it("guards streaming buffer reuse, intra-tx concurrent CAS, non-tx read isolation, and short-read integrity", async () => {
      const storeMap = new Map<string, { bytes: Buffer; contentType: string }>();
      let barrierCount = 0;
      let releaseBarrier: (() => void) | null = null;
      let barrierEnabled = false;
      let holdHeadPromise: Promise<void> | null = null;
      let simulateShortRead = false;

      const controlledStore: BlobStore = {
        kind: "memory-controlled",
        async head(key) {
          if (holdHeadPromise) {
            await holdHeadPromise;
          }
          if (barrierEnabled) {
            barrierCount += 1;
            if (barrierCount === 1) {
              await new Promise<void>((resolve) => {
                releaseBarrier = resolve;
              });
            } else if (releaseBarrier) {
              releaseBarrier();
              releaseBarrier = null;
            }
          }
          const hit = storeMap.get(key);
          return hit ? { exists: true, bytes: hit.bytes.byteLength } : { exists: false };
        },
        async put(input) {
          storeMap.set(input.key, { bytes: Buffer.from(input.body), contentType: input.contentType });
        },
        async get(key) {
          const hit = storeMap.get(key);
          if (!hit) return null;
          if (simulateShortRead) {
            // Return an empty stream while claiming -1 (unknown) length to test streaming byte/sha256 check
            return {
              bytes: -1,
              contentType: hit.contentType,
              stream: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close();
                },
              }),
            };
          }
          return {
            bytes: hit.bytes.byteLength,
            contentType: hit.contentType,
            stream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(Buffer.from(hit.bytes));
                controller.close();
              },
            }),
          };
        },
        async delete(key) {
          storeMap.delete(key);
        },
      };

      ctx = await createIsolatedDriver(driver, { prefix: "regress7", blobs: controlledStore });
      const v = ctx.vellum;
      const cases = v.entries("case");
      const actor = actorOf("acme", "agent:rigor", "write");
      const { entry } = await cases.createEntry(actor, { title: "Adversarial Regressions" });

      // Regression 1: Reusable mutable buffer in AsyncIterable MUST NOT corrupt stored bytes/digest
      async function* reusedBufferStream(): AsyncIterable<Uint8Array> {
        const scratch = Buffer.alloc(1);
        scratch[0] = 0x41; // 'A'
        yield scratch;
        scratch[0] = 0x42; // 'B' (mutates same underlying buffer!)
        yield scratch;
      }
      const rReuse = await cases.writeBinaryFile(actor, entry.id, "reuse.bin", {
        data: reusedBufferStream(),
        mimeType: "application/octet-stream",
      });
      expect(rReuse.sha256).toBe(sha256Buf(Buffer.from("AB")));
      const readReuse = await cases.readBinaryFile(actor, entry.id, "reuse.bin");
      expect((await readStreamToBuffer(readReuse.stream)).toString("utf8")).toBe("AB");

      // Regression 2: Two concurrent CAS writes inside the SAME withTransaction MUST NOT both succeed
      barrierEnabled = true;
      barrierCount = 0;
      const results = await v.withTransaction(async (tx) => {
        const txCases = tx.entries("case");
        return Promise.allSettled([
          txCases.writeBinaryFile(actor, entry.id, "reuse.bin", {
            data: Buffer.from("branch-one"),
            expectedRevision: 1,
          }),
          txCases.writeBinaryFile(actor, entry.id, "reuse.bin", {
            data: Buffer.from("branch-two"),
            expectedRevision: 1,
          }),
        ]);
      });
      barrierEnabled = false;
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      if (rejected[0]?.status === "rejected") {
        expect(rejected[0].reason).toBeInstanceOf(VellumError);
        expect((rejected[0].reason as VellumError).code).toBe("REVISION_CONFLICT");
      }
      const snaps = await cases.listSnapshots(actor, entry.id, "reuse.bin");
      expect(snaps.map((s) => s.revision)).toEqual([2, 1]);

      // Regression 4: Outside non-tx read AND exportRows MUST NOT see uncommitted writes from an open transaction that rolls back
      await expect(
        v.withTransaction(async (tx) => {
          await tx.entries("case").writeBinaryFile(actor, entry.id, "uncommitted.bin", {
            data: Buffer.from("pending"),
          });
          // Root API (outside tx) must NOT see uncommitted row on EITHER SQLite or PostgreSQL
          await expectVellumError(cases.readBinaryFile(actor, entry.id, "uncommitted.bin"), "NOT_FOUND");
          const leakedFiles: string[] = [];
          for await (const row of v.exportRows({ tenant: "acme", namespace: "case" })) {
            if (row.kind === "entry" && row.id === entry.id) {
              leakedFiles.push(...row.files.map((f) => f.filename));
            }
          }
          expect(leakedFiles).not.toContain("uncommitted.bin");
          throw new Error("abort-tx");
        }),
      ).rejects.toThrow("abort-tx");
      await expectVellumError(cases.readBinaryFile(actor, entry.id, "uncommitted.bin"), "NOT_FOUND");

      // Regression 4b (SQLite :memory:): root reads & exportRows during active tx MUST reject instead of dirty-reading
      if (driver === "sqlite") {
        const memVellum = await openVellum({ storage: { driver: "sqlite", path: ":memory:" } });
        try {
          const memCases = memVellum.entries("case");
          const { entry: memEntry } = await memCases.createEntry(actor, { title: "Mem Tx Isolation" });
          await expect(
            memVellum.withTransaction(async (tx) => {
              await tx.entries("case").writeFile(actor, memEntry.id, "dirty.md", { body: "uncommitted" });
              await expectVellumError(memCases.readFile(actor, memEntry.id, "dirty.md"), "INVALID_INPUT");
              const exportAttempt = (async () => {
                for await (const _row of memVellum.exportRows()) {
                  // should not yield
                }
              })();
              await expectVellumError(exportAttempt, "INVALID_INPUT");
              throw new Error("abort-mem");
            }),
          ).rejects.toThrow("abort-mem");
          await expectVellumError(memCases.readFile(actor, memEntry.id, "dirty.md"), "NOT_FOUND");
        } finally {
          await memVellum.close();
        }
      }

      // Regression 6: Short read / truncated stream MUST fail with STORAGE_UNAVAILABLE instead of returning 0 bytes
      simulateShortRead = true;
      const shortRes = await cases.readBinaryFile(actor, entry.id, "reuse.bin");
      await expect(readStreamToBuffer(shortRes.stream)).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
      const shortSnap = await cases.readBinaryFile(actor, entry.id, "reuse.bin", { atRevision: 1 });
      await expect(readStreamToBuffer(shortSnap.stream)).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
      simulateShortRead = false;

      // Regression 8 (P1-1): Promise.all early failure inside withTransaction MUST NOT allow queued text or delayed binary writes to escape after rollback
      await cases.writeFile(actor, entry.id, "base.md", { body: "v1" });
      let pendingBinaryPromise: Promise<unknown> | undefined;
      let releaseHead!: () => void;
      holdHeadPromise = new Promise<void>((resolve) => {
        releaseHead = resolve;
      });
      await expectVellumError(
        v.withTransaction(async (tx) => {
          const txCases = tx.entries("case");
          pendingBinaryPromise = txCases.writeBinaryFile(actor, entry.id, "escaped.bin", {
            data: Buffer.from("delayed-escape"),
          });
          await Promise.all([
            txCases.writeFile(actor, entry.id, "base.md", { expectedRevision: 99, body: "stale" }),
            txCases.writeFile(actor, entry.id, "escaped1.md", { body: "1" }),
            txCases.writeFile(actor, entry.id, "escaped2.md", { body: "2" }),
            pendingBinaryPromise,
          ]);
        }),
        "REVISION_CONFLICT",
      );
      // Release delayed head() AFTER rollback and ensure the orphaned promise rejects and commits nothing
      releaseHead();
      holdHeadPromise = null;
      await Promise.allSettled([pendingBinaryPromise]);
      await expectVellumError(cases.readFile(actor, entry.id, "escaped1.md"), "NOT_FOUND");
      await expectVellumError(cases.readFile(actor, entry.id, "escaped2.md"), "NOT_FOUND");
      await expectVellumError(cases.readBinaryFile(actor, entry.id, "escaped.bin"), "NOT_FOUND");

      // Regression 9 (P1-5): writeBinaryFile MUST reject when existing content-addressed blob head() reports mismatched byte length
      const payloadZ = Buffer.from("Z");
      const shaZ = sha256Buf(payloadZ);
      const keyZ = `acme/sha256/${shaZ.slice(0, 2)}/${shaZ.slice(2, 4)}/${shaZ}`;
      storeMap.set(keyZ, { bytes: Buffer.alloc(0), contentType: "application/octet-stream" });
      await expectVellumError(
        cases.writeBinaryFile(actor, entry.id, "corrupt-existing.bin", { data: payloadZ }),
        "STORAGE_UNAVAILABLE",
      );
      await expectVellumError(cases.readBinaryFile(actor, entry.id, "corrupt-existing.bin"), "NOT_FOUND");

      // Regression 10 (R3 P1-1): Caught Promise.all inside withTransaction MUST drain in-flight createEntry atomically (5/5 files) without partial commit
      const initialFiles = Array.from({ length: 5 }, (_, i) => ({
        filename: `batch/f${i + 1}.md`,
        body: `file-${i + 1}`,
      }));
      let batchEntryId = "";
      await v.withTransaction(async (tx) => {
        const txCases = tx.entries("case");
        const createPromise = txCases.createEntry(actor, {
          title: "Atomic Catch Drain",
          initialFiles,
        });
        try {
          await Promise.all([
            createPromise,
            txCases.writeFile(actor, entry.id, "../bad-path.md", { body: "invalid" }),
          ]);
        } catch {
          // Swallow Promise.all failure and return normally to commit
        }
        const created = await createPromise;
        batchEntryId = created.entry.id;
      });
      const batchFiles = await cases.listFiles(actor, batchEntryId);
      expect(batchFiles).toHaveLength(5);

      // Same scenario where caller does NOT await createPromise before returning from withTransaction: MUST still commit full 5/5 files
      await v.withTransaction(async (tx) => {
        const txCases = tx.entries("case");
        try {
          await Promise.all([
            txCases.createEntry(actor, {
              id: "c-atomic-unawaited",
              title: "Atomic Unawaited Drain",
              initialFiles,
            }),
            txCases.writeFile(actor, entry.id, "../bad-path-2.md", { body: "invalid" }),
          ]);
        } catch {
          // Swallow and return normally
        }
      });
      const unawaitedFiles = await cases.listFiles(actor, "c-atomic-unawaited");
      expect(unawaitedFiles).toHaveLength(5);

      // Regression 11 (R3 P1-2b + R4 P1-3): Paused exportRows() iterator MUST NOT pin root reads (INV-6)
      // AND early iter.return() MUST cleanly end PG/SQLite export tx without poisoning the connection pool
      for (let round = 0; round < 3; round++) {
        const iter = v.exportRows({ tenant: "acme", namespace: "case" })[Symbol.asyncIterator]();
        const firstExported = await iter.next();
        expect(firstExported.done).toBe(false);
        try {
          const fname = `fresh-during-export-${round}.md`;
          const token = `limestone-unique-token-${round}`;
          await cases.writeFile(actor, entry.id, fname, { body: token });
          const freshRead = await cases.readFile(actor, entry.id, fname);
          expect(freshRead.body).toBe(token);
          const freshSearch = await v.search(actor, { namespace: "case", query: token });
          expect(freshSearch.items.some((h) => h.filename === fname)).toBe(true);
          const freshDigests = await v.computeDigests({ tenant: "acme", namespace: "case" });
          expect(freshDigests.fileDigests[`acme/case/${entry.id}/${fname}`]?.revision).toBe(1);
        } finally {
          await iter.return?.();
        }
        // Subsequent writes & searches AFTER early iter.return() MUST NOT hit read-only transaction errors
        const afterName = `after-early-return-${round}.md`;
        await cases.writeFile(actor, entry.id, afterName, { body: `post-return-${round}` });
        expect((await cases.readFile(actor, entry.id, afterName)).body).toBe(`post-return-${round}`);
      }

      // Regression 12 (R4 P1-2): Late tx public read during seal("commit") drain MUST reject with INVALID_INPUT
      let lateReadOutcome: Promise<unknown> | undefined;
      await expect(
        v.withTransaction(async (tx) => {
          const txCases = tx.entries("case");
          const { entry: drainEntry } = await txCases.createEntry(actor, {
            id: "c-drain-read-guard",
            title: "Drain Read Guard",
          });
          // Start an in-flight append that fails during commit drain, leaving a brief drain window
          const failingDrainOp = txCases.appendFile(actor, drainEntry.id, "log.md", {
            format: () => {
              throw new Error("drain-boom");
            },
          });
          failingDrainOp.catch(() => {});
          lateReadOutcome = new Promise<unknown>((resolve) => {
            queueMicrotask(() => {
              queueMicrotask(() => {
                txCases.getEntry(actor, drainEntry.id).then(
                  (val) => resolve(val),
                  (err) => resolve(err),
                );
              });
            });
          });
        }),
      ).rejects.toThrow("drain-boom");
      const lateErr = await lateReadOutcome;
      expect(lateErr).toBeInstanceOf(VellumError);
      expect((lateErr as VellumError).code).toBe("INVALID_INPUT");
      expect(await cases.getEntry(actor, "c-drain-read-guard")).toBeNull();

      // Regression 13 (R4 P1-1): Relative SQLite path MUST bind to creation cwd even if process.chdir() happens before exportRows()
      if (driver === "sqlite") {
        const origCwd = process.cwd();
        const dirA = join(dataDir(), `rel_a_${randomBytes(4).toString("hex")}`);
        const dirB = join(dataDir(), `rel_b_${randomBytes(4).toString("hex")}`);
        mkdirSync(dirA, { recursive: true });
        mkdirSync(dirB, { recursive: true });
        let relA: Awaited<ReturnType<typeof openVellum>> | undefined;
        let relB: Awaited<ReturnType<typeof openVellum>> | undefined;
        try {
          process.chdir(dirA);
          relA = await openVellum({ storage: { driver: "sqlite", path: "relative.db" } });
          await relA.entries("case").createEntry(actor, { id: "c-from-a", title: "From Dir A" });

          process.chdir(dirB);
          relB = await openVellum({ storage: { driver: "sqlite", path: "relative.db" } });
          await relB.entries("case").createEntry(actor, { id: "c-from-b", title: "From Dir B" });

          // Still in dirB: exporting relA MUST export dirA's DB, NOT dirB's DB
          const exportedAIds: string[] = [];
          for await (const row of relA.exportRows()) {
            if (row.kind === "entry") exportedAIds.push(row.id);
          }
          expect(exportedAIds).toEqual(["c-from-a"]);
        } finally {
          process.chdir(origCwd);
          if (relA) await relA.close();
          if (relB) await relB.close();
        }
      }

      // Regression 12 (R3 P1-2a): Same-tick external root read racing an in-memory SQLite transaction MUST NEVER dirty-read uncommitted writes
      if (driver === "sqlite") {
        const memRace = await openVellum({ storage: { driver: "sqlite", path: ":memory:" } });
        try {
          const memCases = memRace.entries("case");
          let dirtyCount = 0;
          for (let i = 0; i < 10; i++) {
            const raceId = `c-race-${i}`;
            const txP = memRace
              .withTransaction(async (tx) => {
                await tx.entries("case").createEntry(actor, { id: raceId, title: `Race ${i}` });
                throw new Error("rollback-race");
              })
              .catch(() => {});
            const readP = memCases.getEntry(actor, raceId);
            const [, observed] = await Promise.all([txP, readP]);
            if (observed !== null) dirtyCount += 1;
          }
          expect(dirtyCount).toBe(0);
        } finally {
          await memRace.close();
        }
      }
    });

    it("returns STORAGE_UNAVAILABLE for binary ops when blobs is unconfigured while text ops keep working", async () => {
      ctx = await createIsolatedDriver(driver, { prefix: "nobin" });
      const cases = ctx.vellum.entries("case");
      const actor = actorOf("acme", "agent:text", "write");

      const { entry } = await cases.createEntry(actor, {
        title: "Text Only Works",
        initialFiles: [{ filename: "index.md", body: "hello" }],
      });
      await expectVellumError(
        cases.writeBinaryFile(actor, entry.id, "assets/pic.png", { data: Buffer.from([1, 2, 3]) }),
        "STORAGE_UNAVAILABLE",
      );
      expect((await cases.readFile(actor, entry.id, "index.md")).body).toBe("hello");
    });

    it("upgrades an existing v0.1.4 schema database seamlessly on openVellum()", async () => {
      const s3Prefix = `test-upg-${randomBytes(4).toString("hex")}`;
      const bucketInit = await ensureE2eS3Bucket(s3Prefix);
      await bucketInit.close();

      const now = "2026-12-12T00:00:00.000Z";
      const actor = actorOf("acme", "user:legacy", "write");

      if (driver === "sqlite") {
        const dbPath = join(dataDir(), `legacy_v014_${randomBytes(5).toString("hex")}.db`);
        const db = new DatabaseSync(dbPath);
        db.exec(`
          CREATE TABLE entries (
            tenant TEXT NOT NULL, namespace TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0, tags_json TEXT NOT NULL DEFAULT '[]',
            meta_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1,
            unique_title INTEGER NOT NULL DEFAULT 0, deleted_at TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
            PRIMARY KEY (tenant, namespace, id)
          );
          CREATE TABLE files (
            tenant TEXT NOT NULL, namespace TEXT NOT NULL, entry_id TEXT NOT NULL, filename TEXT NOT NULL,
            body TEXT NOT NULL, revision INTEGER NOT NULL, lines INTEGER NOT NULL, bytes INTEGER NOT NULL,
            next_seq INTEGER NOT NULL DEFAULT 1, deleted_at TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
            PRIMARY KEY (tenant, namespace, entry_id, filename)
          );
          CREATE TABLE snapshots (
            tenant TEXT NOT NULL, namespace TEXT NOT NULL, entry_id TEXT NOT NULL, filename TEXT NOT NULL,
            revision INTEGER NOT NULL, body TEXT NOT NULL, lines INTEGER NOT NULL, bytes INTEGER NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
            PRIMARY KEY (tenant, namespace, entry_id, filename, revision)
          );
          INSERT INTO entries VALUES ('acme','case','c-old','Legacy Case',0,'[]','{}',1,0,NULL,'${now}','${now}','user:legacy','user:legacy');
          INSERT INTO files VALUES ('acme','case','c-old','index.md','legacy body',1,1,11,1,NULL,'${now}','${now}','user:legacy','user:legacy');
          INSERT INTO snapshots VALUES ('acme','case','c-old','index.md',1,'legacy body',1,11,'${now}','${now}','user:legacy','user:legacy');
          INSERT INTO entries VALUES ('acme','case','a/b','Legacy Slash Entry',0,'[]','{}',1,0,NULL,'${now}','${now}','user:legacy','user:legacy');
          INSERT INTO files VALUES ('acme','case','a/b','c','slash body',1,1,10,1,NULL,'${now}','${now}','user:legacy','user:legacy');
          INSERT INTO snapshots VALUES ('acme','case','a/b','c',1,'slash body',1,10,'${now}','${now}','user:legacy','user:legacy');
        `);
        db.close();

        const upgraded = await openVellum({
          storage: { driver: "sqlite", path: dbPath },
          blobs: s3BlobConfig(s3Prefix),
        });
        try {
          const read = await upgraded.entries("case").readFile(actor, "c-old", "index.md");
          expect(read.body).toBe("legacy body");
          expect(read.contentKind).toBe("text");
          const readSlash = await upgraded.entries("case").readFile(actor, "a/b", "c");
          expect(readSlash.body).toBe("slash body");
          const bin = await upgraded.entries("case").writeBinaryFile(actor, "c-old", "legacy/asset.bin", {
            data: Buffer.from([9, 8, 7]),
          });
          expect(bin.contentKind).toBe("binary");
        } finally {
          await upgraded.close();
        }
      } else {
        const schema = `e2e_v014_${randomBytes(5).toString("hex")}`;
        const client = new Client({ connectionString: pgUrl() });
        await client.connect();
        try {
          await client.query(`CREATE SCHEMA "${schema}";`);
          await client.query(`
            CREATE TABLE "${schema}"."entries" (
              tenant TEXT NOT NULL, namespace TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
              archived BOOLEAN NOT NULL DEFAULT false, tags TEXT[] NOT NULL DEFAULT '{}',
              meta JSONB NOT NULL DEFAULT '{}'::jsonb, revision INTEGER NOT NULL DEFAULT 1,
              unique_title BOOLEAN NOT NULL DEFAULT false, deleted_at TIMESTAMPTZ,
              created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
              PRIMARY KEY (tenant, namespace, id)
            );
            CREATE TABLE "${schema}"."files" (
              tenant TEXT NOT NULL, namespace TEXT NOT NULL, entry_id TEXT NOT NULL, filename TEXT NOT NULL,
              body TEXT NOT NULL, revision INTEGER NOT NULL, lines INTEGER NOT NULL, bytes INTEGER NOT NULL,
              next_seq INTEGER NOT NULL DEFAULT 1, deleted_at TIMESTAMPTZ, search_tsv TSVECTOR,
              created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
              PRIMARY KEY (tenant, namespace, entry_id, filename)
            );
            CREATE TABLE "${schema}"."snapshots" (
              tenant TEXT NOT NULL, namespace TEXT NOT NULL, entry_id TEXT NOT NULL, filename TEXT NOT NULL,
              revision INTEGER NOT NULL, body TEXT NOT NULL, lines INTEGER NOT NULL, bytes INTEGER NOT NULL,
              created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, created_by TEXT NOT NULL, updated_by TEXT NOT NULL,
              PRIMARY KEY (tenant, namespace, entry_id, filename, revision)
            );
            INSERT INTO "${schema}"."entries" VALUES ('acme','case','c-old','Legacy Case',false,'{}','{}'::jsonb,1,false,NULL,'${now}','${now}','user:legacy','user:legacy');
            INSERT INTO "${schema}"."files" VALUES ('acme','case','c-old','index.md','legacy body',1,1,11,1,NULL,NULL,'${now}','${now}','user:legacy','user:legacy');
            INSERT INTO "${schema}"."snapshots" VALUES ('acme','case','c-old','index.md',1,'legacy body',1,11,'${now}','${now}','user:legacy','user:legacy');
            INSERT INTO "${schema}"."entries" VALUES ('acme','case','a/b','Legacy Slash Entry',false,'{}','{}'::jsonb,1,false,NULL,'${now}','${now}','user:legacy','user:legacy');
            INSERT INTO "${schema}"."files" VALUES ('acme','case','a/b','c','slash body',1,1,10,1,NULL,NULL,'${now}','${now}','user:legacy','user:legacy');
            INSERT INTO "${schema}"."snapshots" VALUES ('acme','case','a/b','c',1,'slash body',1,10,'${now}','${now}','user:legacy','user:legacy');
          `);
        } finally {
          await client.end();
        }

        const upgraded = await openVellum({
          storage: { driver: "postgres", connectionString: pgUrl(), schema },
          blobs: s3BlobConfig(s3Prefix),
        });
        try {
          const read = await upgraded.entries("case").readFile(actor, "c-old", "index.md");
          expect(read.body).toBe("legacy body");
          expect(read.contentKind).toBe("text");
          const readSlash = await upgraded.entries("case").readFile(actor, "a/b", "c");
          expect(readSlash.body).toBe("slash body");
          const bin = await upgraded.entries("case").writeBinaryFile(actor, "c-old", "legacy/asset.bin", {
            data: Buffer.from([9, 8, 7]),
          });
          expect(bin.contentKind).toBe("binary");
        } finally {
          await upgraded.close();
          const dropClient = new Client({ connectionString: pgUrl() });
          await dropClient.connect();
          try {
            await dropClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE;`);
          } finally {
            await dropClient.end();
          }
        }
      }
    });
  });
}
