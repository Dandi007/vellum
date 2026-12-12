import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { expect } from "vitest";
import {
  openVellum,
  VellumError,
  type ActorContext,
  type NamespaceConfig,
  type SearchBackend,
  type Vellum,
  type VellumDriverConfig,
  type VellumErrorCode,
} from "@dandi007/vellum";

const execFileAsync = promisify(execFile);

export type DriverKind = "sqlite" | "postgres";

export function activeDrivers(): DriverKind[] {
  const raw = process.env["VELLUM_E2E_DRIVERS"] ?? "sqlite,postgres";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is DriverKind => s === "sqlite" || s === "postgres");
}

export function pgUrl(): string {
  const url = process.env["VELLUM_E2E_PG_URL"];
  if (!url) throw new Error("VELLUM_E2E_PG_URL is required for postgres E2E tests");
  return url;
}

export function dataDir(): string {
  const dir = process.env["VELLUM_E2E_DATA_DIR"] ?? "/tmp/vellum-e2e-data";
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function stateDir(): string {
  const dir = process.env["VELLUM_E2E_STATE_DIR"] ?? "/tmp/vellum-e2e-state";
  mkdirSync(dir, { recursive: true });
  return dir;
}

export const DEFAULT_NAMESPACES: Record<string, NamespaceConfig> = {
  case: { uniqueTitle: false, defaultFilename: "index.md", maxBodyBytes: 1024 * 1024 },
  memory: { uniqueTitle: false, defaultFilename: "content.md", maxBodyBytes: 1024 * 1024 },
  wiki: { uniqueTitle: true, defaultFilename: "content.md", maxBodyBytes: 8 * 1024 * 1024 },
};

export interface DriverContext {
  driver: DriverKind;
  storage: VellumDriverConfig;
  dbPath?: string;
  pgSchema?: string;
  vellum: Vellum;
  reopen(opts?: { namespaces?: Record<string, NamespaceConfig>; search?: SearchBackend; clock?: () => Date }): Promise<Vellum>;
  cleanup(): Promise<void>;
}

export async function createIsolatedDriver(
  driver: DriverKind,
  opts?: {
    prefix?: string;
    namespaces?: Record<string, NamespaceConfig>;
    search?: SearchBackend;
    clock?: () => Date;
    fixedSqlitePath?: string;
    fixedPgSchema?: string;
    keepOnCleanup?: boolean;
  },
): Promise<DriverContext> {
  const suffix = randomBytes(5).toString("hex");
  const tag = (opts?.prefix ?? "t").replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  const namespaces = opts?.namespaces ?? DEFAULT_NAMESPACES;

  let storage: VellumDriverConfig;
  let dbPath: string | undefined;
  let pgSchema: string | undefined;

  if (driver === "sqlite") {
    dbPath = opts?.fixedSqlitePath ?? join(dataDir(), `vellum_${tag}_${suffix}.db`);
    storage = { driver: "sqlite", path: dbPath };
  } else {
    pgSchema = opts?.fixedPgSchema ?? `e2e_${tag}_${suffix}`;
    storage = { driver: "postgres", connectionString: pgUrl(), schema: pgSchema, poolMax: 24 };
  }

  let current = await openVellum({
    storage,
    namespaces,
    search: opts?.search,
    clock: opts?.clock,
  });

  const ctx: DriverContext = {
    driver,
    storage,
    dbPath,
    pgSchema,
    get vellum() {
      return current;
    },
    async reopen(reopenOpts) {
      await current.close();
      current = await openVellum({
        storage,
        namespaces: reopenOpts?.namespaces ?? namespaces,
        search: reopenOpts?.search ?? opts?.search,
        clock: reopenOpts?.clock ?? opts?.clock,
      });
      return current;
    },
    async cleanup() {
      await current.close();
      if (opts?.keepOnCleanup) return;
      if (driver === "sqlite" && dbPath) {
        for (const ext of ["", "-wal", "-shm"]) {
          const p = `${dbPath}${ext}`;
          if (existsSync(p)) rmSync(p, { force: true });
        }
      } else if (driver === "postgres" && pgSchema) {
        const client = new Client({ connectionString: pgUrl() });
        await client.connect();
        try {
          await client.query(`DROP SCHEMA IF EXISTS "${pgSchema}" CASCADE;`);
        } finally {
          await client.end();
        }
      }
    },
  };

  return ctx;
}

export function actorOf(
  tenant: string,
  actor = "agent:alpha",
  scope: "read" | "write" = "write",
  namespaces?: readonly string[],
): ActorContext {
  return { tenant, actor, scope, ...(namespaces ? { namespaces } : {}) };
}

export async function expectVellumError(
  promise: Promise<unknown>,
  expectedCode: VellumErrorCode,
): Promise<VellumError> {
  try {
    await promise;
    throw new Error(`Expected VellumError(${expectedCode}), but resolved cleanly`);
  } catch (err) {
    expect(err).toBeInstanceOf(VellumError);
    const ve = err as VellumError;
    expect(ve.code).toBe(expectedCode);
    return ve;
  }
}

export function scanSqliteFilesForPlaintext(dbPath: string, secret: string): boolean {
  const needle = Buffer.from(secret, "utf8");
  for (const ext of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${ext}`;
    if (!existsSync(p)) continue;
    const raw = readFileSync(p);
    if (raw.includes(needle)) return true;
  }
  return false;
}

export async function scanPostgresTokensForPlaintext(schema: string, secret: string): Promise<boolean> {
  const client = new Client({ connectionString: pgUrl() });
  await client.connect();
  try {
    const res = await client.query(`SELECT * FROM "${schema}".tokens`);
    const dump = JSON.stringify(res.rows);
    return dump.includes(secret);
  } finally {
    await client.end();
  }
}

export async function runNodeWorker(code: string, env: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...env },
    timeout: 30000,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}
