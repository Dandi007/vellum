import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { VellumError, type Vellum } from "@dandi007/vellum";
import {
  activeDrivers,
  actorOf,
  createIsolatedDriver,
  type DriverContext,
} from "./helpers/harness.js";

interface OracleFile {
  body: string;
  revision: number;
  deleted: boolean;
  nextSeq: number;
  snapshots: Map<number, string>;
}

interface OracleEntry {
  id: string;
  title: string;
  archived: boolean;
  tags: string[];
  meta: Record<string, unknown>;
  revision: number;
  deleted: boolean;
  files: Map<string, OracleFile>;
}

interface OracleModel {
  entries: Map<string, OracleEntry>;
  seq: number;
}

interface RealTargets {
  targets: Array<{ name: string; vellum: Vellum }>;
}

const actor = actorOf("acme", "agent:pbt", "write");

async function runOnAll<T>(
  targets: RealTargets["targets"],
  fn: (v: Vellum) => Promise<T>,
): Promise<Array<{ ok: true; value: T } | { ok: false; code: string }>> {
  return Promise.all(
    targets.map(async ({ vellum }) => {
      try {
        return { ok: true as const, value: await fn(vellum) };
      } catch (err) {
        if (err instanceof VellumError) return { ok: false as const, code: err.code };
        throw err;
      }
    }),
  );
}

class CreateEntryCmd implements fc.AsyncCommand<OracleModel, RealTargets> {
  constructor(
    readonly title: string,
    readonly archived: boolean,
    readonly initBody: string,
  ) {}
  check(): boolean {
    return true;
  }
  async run(m: OracleModel, r: RealTargets): Promise<void> {
    const id = `c-pbt-${++m.seq}`;
    const res = await runOnAll(r.targets, (v) =>
      v.entries("case").createEntry(actor, {
        id,
        title: this.title,
        archived: this.archived,
        initialFiles: [{ filename: "index.md", body: this.initBody }],
      }),
    );
    for (const item of res) {
      expect(item.ok).toBe(true);
      if (item.ok) {
        expect(item.value.entry.id).toBe(id);
        expect(item.value.entry.revision).toBe(1);
        expect(item.value.entry.archived).toBe(this.archived);
      }
    }
    const f: OracleFile = {
      body: this.initBody,
      revision: 1,
      deleted: false,
      nextSeq: 1,
      snapshots: new Map([[1, this.initBody]]),
    };
    m.entries.set(id, {
      id,
      title: this.title,
      archived: this.archived,
      tags: [],
      meta: {},
      revision: 1,
      deleted: false,
      files: new Map([["index.md", f]]),
    });
  }
  toString(): string {
    return `CreateEntry(${this.title}, archived=${this.archived})`;
  }
}

class UpdateEntryCmd implements fc.AsyncCommand<OracleModel, RealTargets> {
  constructor(
    readonly idx: number,
    readonly newTitle: string,
    readonly archived: boolean,
    readonly useStaleRev: boolean,
  ) {}
  check(m: OracleModel): boolean {
    return [...m.entries.values()].some((e) => !e.deleted);
  }
  async run(m: OracleModel, r: RealTargets): Promise<void> {
    const live = [...m.entries.values()].filter((e) => !e.deleted);
    const target = live[this.idx % live.length]!;
    const expectedRevision = this.useStaleRev ? target.revision + 5 : target.revision;
    const res = await runOnAll(r.targets, (v) =>
      v.entries("case").updateEntry(actor, target.id, {
        expectedRevision,
        title: this.newTitle,
        archived: this.archived,
      }),
    );
    if (this.useStaleRev) {
      for (const item of res) {
        expect(item.ok).toBe(false);
        if (!item.ok) expect(item.code).toBe("REVISION_CONFLICT");
      }
      return;
    }
    target.revision += 1;
    target.title = this.newTitle;
    target.archived = this.archived;
    for (const item of res) {
      expect(item.ok).toBe(true);
      if (item.ok) {
        expect(item.value.revision).toBe(target.revision);
        expect(item.value.archived).toBe(target.archived);
      }
    }
  }
  toString(): string {
    return `UpdateEntry(idx=${this.idx}, stale=${this.useStaleRev})`;
  }
}

class WriteFileCmd implements fc.AsyncCommand<OracleModel, RealTargets> {
  constructor(
    readonly idx: number,
    readonly filename: string,
    readonly body: string,
    readonly maintenance: boolean,
  ) {}
  check(m: OracleModel): boolean {
    return [...m.entries.values()].some((e) => !e.deleted);
  }
  async run(m: OracleModel, r: RealTargets): Promise<void> {
    const live = [...m.entries.values()].filter((e) => !e.deleted);
    const target = live[this.idx % live.length]!;
    const curFile = target.files.get(this.filename);
    const expectedRevision = curFile && !curFile.deleted ? curFile.revision : undefined;
    const res = await runOnAll(r.targets, (v) =>
      v.entries("case").writeFile(actor, target.id, this.filename, {
        body: this.body,
        expectedRevision,
        maintenance: this.maintenance,
      }),
    );
    const nextRev = curFile ? curFile.revision + 1 : 1;
    const snapshots = curFile ? curFile.snapshots : new Map<number, string>();
    snapshots.set(nextRev, this.body);
    target.files.set(this.filename, {
      body: this.body,
      revision: nextRev,
      deleted: false,
      nextSeq: curFile ? curFile.nextSeq : 1,
      snapshots,
    });
    for (const item of res) {
      expect(item.ok).toBe(true);
      if (item.ok) expect(item.value.revision).toBe(nextRev);
    }
  }
  toString(): string {
    return `WriteFile(idx=${this.idx}, file=${this.filename}, maint=${this.maintenance})`;
  }
}

class AppendFileCmd implements fc.AsyncCommand<OracleModel, RealTargets> {
  constructor(
    readonly idx: number,
    readonly note: string,
  ) {}
  check(m: OracleModel): boolean {
    return [...m.entries.values()].some((e) => !e.deleted);
  }
  async run(m: OracleModel, r: RealTargets): Promise<void> {
    const live = [...m.entries.values()].filter((e) => !e.deleted);
    const target = live[this.idx % live.length]!;
    const cur = target.files.get("history.md");
    const res = await runOnAll(r.targets, (v) =>
      v.entries("case").appendFile(actor, target.id, "history.md", {
        format: (seq) => `### #${seq} ${this.note}`,
      }),
    );
    const seq = cur && !cur.deleted ? cur.nextSeq : 1;
    const prevBody = cur && !cur.deleted ? cur.body : "";
    const block = `### #${seq} ${this.note}`;
    const newBody = prevBody.length === 0 ? block : `${prevBody}\n\n${block}`;
    const nextRev = cur ? cur.revision + 1 : 1;
    const snapshots = cur ? cur.snapshots : new Map<number, string>();
    snapshots.set(nextRev, newBody);
    target.files.set("history.md", {
      body: newBody,
      revision: nextRev,
      deleted: false,
      nextSeq: seq + 1,
      snapshots,
    });
    for (const item of res) {
      expect(item.ok).toBe(true);
      if (item.ok) {
        expect(item.value.seq).toBe(seq);
        expect(item.value.receipt.revision).toBe(nextRev);
      }
    }
  }
  toString(): string {
    return `AppendFile(idx=${this.idx})`;
  }
}

class DeleteAndCheckSnapshotCmd implements fc.AsyncCommand<OracleModel, RealTargets> {
  constructor(
    readonly idx: number,
    readonly filename: string,
  ) {}
  check(m: OracleModel): boolean {
    const live = [...m.entries.values()].filter((e) => !e.deleted);
    return live.some((e) => {
      const f = e.files.get(this.filename);
      return Boolean(f && !f.deleted);
    });
  }
  async run(m: OracleModel, r: RealTargets): Promise<void> {
    const eligible = [...m.entries.values()].filter((e) => {
      if (e.deleted) return false;
      const f = e.files.get(this.filename);
      return Boolean(f && !f.deleted);
    });
    const target = eligible[this.idx % eligible.length]!;
    const f = target.files.get(this.filename)!;
    const delRes = await runOnAll(r.targets, (v) =>
      v.entries("case").deleteFile(actor, target.id, this.filename, { expectedRevision: f.revision }),
    );
    for (const item of delRes) expect(item.ok).toBe(true);
    f.deleted = true;

    // Cross-check: normal read returns NOT_FOUND, snapshot atRevision=1 remains readable and matches oracle!
    const liveRead = await runOnAll(r.targets, (v) => v.entries("case").readFile(actor, target.id, this.filename));
    for (const item of liveRead) {
      expect(item.ok).toBe(false);
      if (!item.ok) expect(item.code).toBe("NOT_FOUND");
    }

    const snapRead = await runOnAll(r.targets, (v) =>
      v.entries("case").readFile(actor, target.id, this.filename, { atRevision: 1 }),
    );
    for (const item of snapRead) {
      expect(item.ok).toBe(true);
      if (item.ok) expect(item.value.body).toBe(f.snapshots.get(1));
    }
  }
  toString(): string {
    return `DeleteAndCheckSnapshot(idx=${this.idx}, file=${this.filename})`;
  }
}

describe("08. Dual-Driver Stateful Property-Based Verification (fast-check Oracle)", () => {
  const contexts: DriverContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()!.cleanup();
    }
  });

  it("matches reference oracle identically across active drivers under randomized command sequences", async () => {
    const drivers = activeDrivers();
    const fileNames = fc.constantFrom("index.md", "notes.md", "design.md");
    const safeText = fc.stringMatching(/^[A-Za-z0-9 _\u4e00-\u9fa5]{1,32}$/);
    const safeTitle = safeText.map((s) => s.trim()).filter((s) => s.length > 0);

    const cmds = fc.commands(
      [
        fc.tuple(safeTitle, fc.boolean(), safeText).map(([t, a, b]) => new CreateEntryCmd(t, a, b)),
        fc.tuple(fc.nat(10), safeTitle, fc.boolean(), fc.boolean()).map(([i, t, a, s]) => new UpdateEntryCmd(i, t, a, s)),
        fc.tuple(fc.nat(10), fileNames, safeText, fc.boolean()).map(([i, f, b, m]) => new WriteFileCmd(i, f, b, m)),
        fc.tuple(fc.nat(10), safeTitle).map(([i, n]) => new AppendFileCmd(i, n)),
        fc.tuple(fc.nat(10), fc.constantFrom("notes.md", "design.md")).map(([i, f]) => new DeleteAndCheckSnapshotCmd(i, f)),
      ],
      { maxCommands: 90 },
    );

    await fc.assert(
      fc.asyncProperty(cmds, async (seq) => {
        const targets: RealTargets["targets"] = [];
        const localCtxs: DriverContext[] = [];
        for (const d of drivers) {
          const c = await createIsolatedDriver(d, { prefix: "pbt" });
          localCtxs.push(c);
          targets.push({ name: d, vellum: c.vellum });
        }
        try {
          const model: OracleModel = { entries: new Map(), seq: 0 };
          await fc.asyncModelRun(() => ({ model, real: { targets } }), seq);

          // Deep final state cross-check: entries, meta, live/deleted files, nextSeq, and every snapshot!
          for (const entry of model.entries.values()) {
            const fetched = await runOnAll(targets, (v) => v.entries("case").getEntry(actor, entry.id));
            for (const item of fetched) {
              expect(item.ok).toBe(true);
              if (item.ok) {
                expect(item.value?.title).toBe(entry.title);
                expect(item.value?.archived).toBe(entry.archived);
                expect(item.value?.revision).toBe(entry.revision);
                expect(item.value?.meta).toEqual(entry.meta);
              }
            }

            const listedFiles = await runOnAll(targets, (v) => v.entries("case").listFiles(actor, entry.id));
            const expectedLiveNames = [...entry.files.entries()]
              .filter(([, f]) => !f.deleted)
              .map(([name]) => name)
              .sort();
            for (const item of listedFiles) {
              expect(item.ok).toBe(true);
              if (item.ok) {
                expect(item.value.map((f) => f.filename).sort()).toEqual(expectedLiveNames);
                for (const fm of item.value) {
                  const of = entry.files.get(fm.filename)!;
                  expect(fm.revision).toBe(of.revision);
                  expect(fm.nextSeq).toBe(of.nextSeq);
                }
              }
            }

            for (const [filename, of] of entry.files.entries()) {
              const liveRead = await runOnAll(targets, (v) => v.entries("case").readFile(actor, entry.id, filename));
              for (const item of liveRead) {
                if (of.deleted) {
                  expect(item.ok).toBe(false);
                  if (!item.ok) expect(item.code).toBe("NOT_FOUND");
                } else {
                  expect(item.ok).toBe(true);
                  if (item.ok) {
                    expect(item.value.body).toBe(of.body);
                    expect(item.value.revision).toBe(of.revision);
                  }
                }
              }

              for (const [rev, snapBody] of of.snapshots.entries()) {
                const snapRead = await runOnAll(targets, (v) =>
                  v.entries("case").readFile(actor, entry.id, filename, { atRevision: rev }),
                );
                for (const item of snapRead) {
                  expect(item.ok).toBe(true);
                  if (item.ok) expect(item.value.body).toBe(snapBody);
                }
              }
            }
          }
        } finally {
          for (const c of localCtxs) await c.cleanup();
        }
      }),
      { numRuns: 6 },
    );
  }, 120000);
});
