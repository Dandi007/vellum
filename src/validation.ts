import { randomBytes } from "node:crypto";
import { VellumError, type ActorContext, type EditOp, type NamespaceConfig } from "./types.js";

const KEBAB_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENTRY_ID_RE = /^[^\s\x00-\x1f\x7f]{1,128}$/;
const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const FILENAME_CONTROL_RE = /[\x00-\x1f\x7f/\\]/;

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_SINGLE_FILENAME = "content.md";
export const DEFAULT_READ_MAX_LINES = 400;
export const DEFAULT_READ_MAX_BYTES = 32 * 1024;

export function assertNoNul(value: string, field: string): void {
  if (value.includes("\0")) {
    throw new VellumError("INVALID_INPUT", `${field} must not contain NUL bytes`, { field });
  }
}

export function validateTenant(tenant: unknown): string {
  if (typeof tenant !== "string" || !KEBAB_RE.test(tenant)) {
    throw new VellumError("INVALID_INPUT", "tenant must be lowercase kebab-case (1-64 chars)", { field: "tenant" });
  }
  return tenant;
}

export function validateNamespace(namespace: unknown): string {
  if (typeof namespace !== "string" || !KEBAB_RE.test(namespace)) {
    throw new VellumError("INVALID_INPUT", "namespace must be lowercase kebab-case (1-64 chars)", { field: "namespace" });
  }
  return namespace;
}

export function validatePgSchema(schema: string): string {
  if (!PG_IDENT_RE.test(schema)) {
    throw new VellumError("INVALID_INPUT", `Invalid PostgreSQL schema identifier: '${schema}'`, { field: "schema" });
  }
  return schema;
}

export function validateActorName(actor: unknown): string {
  if (typeof actor !== "string" || actor.trim().length === 0 || actor.length > 128) {
    throw new VellumError("INVALID_INPUT", "actor must be a non-empty string (<= 128 chars)", { field: "actor" });
  }
  assertNoNul(actor, "actor");
  return actor.trim();
}

export function validateActorContext(actor: ActorContext): ActorContext {
  if (!actor || typeof actor !== "object") {
    throw new VellumError("INVALID_INPUT", "actor context is required", { field: "actor" });
  }
  validateTenant(actor.tenant);
  validateActorName(actor.actor);
  if (actor.scope !== "read" && actor.scope !== "write") {
    throw new VellumError("INVALID_INPUT", "actor.scope must be 'read' or 'write'", { field: "scope" });
  }
  if (actor.namespaces !== undefined) {
    if (!Array.isArray(actor.namespaces)) {
      throw new VellumError("INVALID_INPUT", "actor.namespaces must be an array", { field: "namespaces" });
    }
    for (const ns of actor.namespaces) validateNamespace(ns);
  }
  return actor;
}

export function validateEntryId(id: unknown): string {
  if (typeof id !== "string" || !ENTRY_ID_RE.test(id)) {
    throw new VellumError("INVALID_INPUT", "id must be 1-128 non-whitespace characters", { field: "id" });
  }
  return id;
}

export function generateEntryId(namespace: string): string {
  const prefix = namespace[0] ?? "e";
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export function validateTitle(title: unknown): string {
  if (typeof title !== "string") {
    throw new VellumError("INVALID_INPUT", "title must be a string", { field: "title" });
  }
  assertNoNul(title, "title");
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed.length > 300) {
    throw new VellumError("INVALID_INPUT", "title must be 1-300 characters", { field: "title" });
  }
  return trimmed;
}

export function validateFilename(filename: unknown): string {
  if (typeof filename !== "string" || filename.length === 0 || filename.length > 255) {
    throw new VellumError("INVALID_INPUT", "filename must be 1-255 characters", { field: "filename" });
  }
  if (filename === "." || filename === ".." || FILENAME_CONTROL_RE.test(filename)) {
    throw new VellumError("INVALID_INPUT", "filename must be a flat single-level name without /, \\, or control chars", {
      field: "filename",
    });
  }
  return filename;
}

export function validateBody(body: unknown, nsConfig?: NamespaceConfig): { body: string; lines: number; bytes: number } {
  if (typeof body !== "string") {
    throw new VellumError("INVALID_INPUT", "body must be a string", { field: "body" });
  }
  assertNoNul(body, "body");
  const bytes = Buffer.byteLength(body, "utf8");
  const limit = nsConfig?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (bytes > limit) {
    throw new VellumError("INVALID_INPUT", `body exceeds maximum size of ${limit} bytes (got ${bytes})`, {
      field: "body",
    });
  }
  const lines = body.length === 0 ? 0 : body.split("\n").length;
  return { body, lines, bytes };
}

export function normalizeTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) {
    throw new VellumError("INVALID_INPUT", "tags must be an array of strings", { field: "tags" });
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of tags) {
    if (typeof item !== "string") {
      throw new VellumError("INVALID_INPUT", "each tag must be a string", { field: "tags" });
    }
    assertNoNul(item, "tags");
    const norm = item.trim().toLowerCase();
    if (norm.length === 0) continue;
    if (norm.length > 100) {
      throw new VellumError("INVALID_INPUT", "tag exceeds 100 characters", { field: "tags" });
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function validateMetaObject(meta: unknown, field = "meta"): Record<string, unknown> {
  if (meta === undefined) return {};
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw new VellumError("INVALID_INPUT", `${field} must be a plain JSON object`, { field });
  }
  const serialized = JSON.stringify(meta);
  assertNoNul(serialized, field);
  return JSON.parse(serialized) as Record<string, unknown>;
}

export function mergeMeta(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (v === null) {
      delete next[k];
    } else {
      next[k] = v;
    }
  }
  return next;
}

export function validateExpectedRevision(rev: unknown, field = "expectedRevision"): number {
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1) {
    throw new VellumError("INVALID_INPUT", `${field} must be a positive integer`, { field });
  }
  return rev;
}

export function applyAtomicEdits(body: string, edits: EditOp[]): string {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new VellumError("INVALID_INPUT", "edits must be a non-empty array", { field: "edits" });
  }
  let current = body;
  for (let i = 0; i < edits.length; i++) {
    const op = edits[i];
    if (!op || typeof op.old !== "string" || typeof op.new !== "string") {
      throw new VellumError("INVALID_INPUT", `edits[${i}] must have string 'old' and 'new'`, {
        field: "edits",
        edit_index: i,
      });
    }
    if (op.old.length === 0) {
      throw new VellumError("INVALID_INPUT", `edits[${i}].old must be non-empty`, {
        field: "edits",
        edit_index: i,
      });
    }
    assertNoNul(op.new, "edits");

    const positions: number[] = [];
    let from = 0;
    while (from <= current.length) {
      const idx = current.indexOf(op.old, from);
      if (idx === -1) break;
      positions.push(idx);
      from = idx + 1;
    }

    if (positions.length === 0) {
      throw new VellumError("EDIT_NOT_FOUND", `edits[${i}].old not found in file`, { edit_index: i });
    }
    if (positions.length > 1) {
      const matchingLines = positions.map((pos) => current.slice(0, pos).split("\n").length);
      throw new VellumError("EDIT_AMBIGUOUS", `edits[${i}].old matched ${positions.length} locations`, {
        edit_index: i,
        matching_lines: matchingLines,
      });
    }

    const pos = positions[0]!;
    current = current.slice(0, pos) + op.new + current.slice(pos + op.old.length);
  }
  return current;
}

export function sliceLineRange(
  body: string,
  opts?: { startLine?: number; endLine?: number; maxLines?: number; maxBytes?: number },
): { body: string; lines: number; totalLines: number; startLine: number; endLine: number; hasMore: boolean } {
  if (body.length === 0) {
    return { body: "", lines: 0, totalLines: 0, startLine: 1, endLine: 0, hasMore: false };
  }
  const allLines = body.split("\n");
  const totalLines = allLines.length;
  const startLine = Math.max(1, opts?.startLine ?? 1);
  if (opts?.startLine !== undefined && (!Number.isInteger(opts.startLine) || opts.startLine < 1)) {
    throw new VellumError("INVALID_INPUT", "startLine must be a positive integer", { field: "startLine" });
  }
  if (opts?.endLine !== undefined && (!Number.isInteger(opts.endLine) || opts.endLine < startLine)) {
    throw new VellumError("INVALID_INPUT", "endLine must be an integer >= startLine", { field: "endLine" });
  }
  if (startLine > totalLines) {
    return { body: "", lines: 0, totalLines, startLine, endLine: startLine - 1, hasMore: false };
  }

  const maxLines = opts?.maxLines ?? (opts?.endLine !== undefined ? opts.endLine - startLine + 1 : DEFAULT_READ_MAX_LINES);
  const maxBytes = opts?.maxBytes ?? (opts?.endLine !== undefined ? Number.MAX_SAFE_INTEGER : DEFAULT_READ_MAX_BYTES);
  const targetEnd = Math.min(totalLines, opts?.endLine ?? totalLines, startLine + maxLines - 1);

  const chosen: string[] = [];
  let usedBytes = 0;
  let truncatedByBytes = false;

  for (let lineNo = startLine; lineNo <= targetEnd; lineNo++) {
    const lineText = allLines[lineNo - 1] ?? "";
    const sepBytes = chosen.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(lineText, "utf8");
    if (usedBytes + sepBytes + lineBytes > maxBytes) {
      if (chosen.length === 0) {
        // Fit as many complete UTF-8 characters from first line as allowed
        let acc = "";
        let accBytes = 0;
        for (const ch of lineText) {
          const cb = Buffer.byteLength(ch, "utf8");
          if (accBytes + cb > maxBytes) break;
          acc += ch;
          accBytes += cb;
        }
        chosen.push(acc);
      }
      truncatedByBytes = true;
      break;
    }
    chosen.push(lineText);
    usedBytes += sepBytes + lineBytes;
  }

  const actualEnd = startLine + chosen.length - 1;
  const hasMore = truncatedByBytes || actualEnd < totalLines;
  return {
    body: chosen.join("\n"),
    lines: chosen.length,
    totalLines,
    startLine,
    endLine: actualEnd,
    hasMore,
  };
}

/** PostgreSQL JSONB @> containment semantics in JS (used by SQLite driver for 100% parity) */
export function jsonbContains(container: unknown, needle: unknown): boolean {
  if (needle === null || typeof needle !== "object") {
    return container === needle;
  }
  if (Array.isArray(needle)) {
    if (!Array.isArray(container)) return false;
    return needle.every((nItem) => container.some((cItem) => jsonbContains(cItem, nItem)));
  }
  if (container === null || typeof container !== "object" || Array.isArray(container)) {
    return false;
  }
  const cObj = container as Record<string, unknown>;
  for (const [k, v] of Object.entries(needle as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(cObj, k)) return false;
    if (!jsonbContains(cObj[k], v)) return false;
  }
  return true;
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function validateIsoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_TIMESTAMP_RE.test(value)) {
    throw new VellumError("INVALID_INPUT", `${field} must be a valid ISO-8601 UTC timestamp`, { field });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new VellumError("INVALID_INPUT", `${field} is not a valid calendar timestamp`, { field });
  }
  return new Date(ms).toISOString();
}

export function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { u?: unknown; i?: unknown };
    if (typeof parsed.u !== "string" || typeof parsed.i !== "string") {
      throw new Error("bad cursor");
    }
    const updatedAt = validateIsoTimestamp(parsed.u, "cursor");
    const id = validateEntryId(parsed.i);
    return { updatedAt, id };
  } catch (err) {
    if (err instanceof VellumError) throw err;
    throw new VellumError("INVALID_INPUT", "Invalid pagination cursor", { field: "cursor" });
  }
}

export function validateExportRow(
  row: unknown,
  namespaces: Record<string, NamespaceConfig>,
): import("./types.js").ExportRow {
  if (!row || typeof row !== "object") {
    throw new VellumError("INVALID_INPUT", "Export row must be an object", { field: "row" });
  }
  const r = row as Record<string, unknown>;
  if (r["kind"] === "entry") {
    const tenant = validateTenant(r["tenant"]);
    const namespace = validateNamespace(r["namespace"]);
    const id = validateEntryId(r["id"]);
    const title = validateTitle(r["title"]);
    const archived = Boolean(r["archived"]);
    const tags = normalizeTags(r["tags"]);
    const meta = validateMetaObject(r["meta"], "meta");
    const revision = validateExpectedRevision(r["revision"], "revision");
    const deletedAt = r["deletedAt"] === null || r["deletedAt"] === undefined ? null : validateIsoTimestamp(r["deletedAt"], "deletedAt");
    const createdAt = validateIsoTimestamp(r["createdAt"], "createdAt");
    const updatedAt = validateIsoTimestamp(r["updatedAt"], "updatedAt");
    const createdBy = validateActorName(r["createdBy"]);
    const updatedBy = validateActorName(r["updatedBy"]);

    if (!Array.isArray(r["files"])) {
      throw new VellumError("INVALID_INPUT", "entry.files must be an array", { field: "files" });
    }
    const nsConfig = namespaces[namespace];
    const seenFiles = new Set<string>();
    const files: import("./types.js").ExportFileRow[] = [];

    for (const rawFile of r["files"]) {
      if (!rawFile || typeof rawFile !== "object") {
        throw new VellumError("INVALID_INPUT", "file row must be an object", { field: "files" });
      }
      const f = rawFile as Record<string, unknown>;
      const filename = validateFilename(f["filename"]);
      if (seenFiles.has(filename)) {
        throw new VellumError("INVALID_INPUT", `Duplicate filename '${filename}' in export entry '${id}'`, {
          field: "files",
        });
      }
      seenFiles.add(filename);
      const checked = validateBody(f["body"], nsConfig);
      const fRev = validateExpectedRevision(f["revision"], "file.revision");
      const nextSeq = validateExpectedRevision(f["nextSeq"], "file.nextSeq");
      const fDel = f["deletedAt"] === null || f["deletedAt"] === undefined ? null : validateIsoTimestamp(f["deletedAt"], "file.deletedAt");
      const fCreatedAt = validateIsoTimestamp(f["createdAt"], "file.createdAt");
      const fUpdatedAt = validateIsoTimestamp(f["updatedAt"], "file.updatedAt");
      const fCreatedBy = validateActorName(f["createdBy"]);
      const fUpdatedBy = validateActorName(f["updatedBy"]);

      if (!Array.isArray(f["snapshots"])) {
        throw new VellumError("INVALID_INPUT", "file.snapshots must be an array", { field: "snapshots" });
      }
      const seenRevs = new Set<number>();
      const snapshots: import("./types.js").ExportSnapshotRow[] = [];
      for (const rawSnap of f["snapshots"]) {
        if (!rawSnap || typeof rawSnap !== "object") {
          throw new VellumError("INVALID_INPUT", "snapshot row must be an object", { field: "snapshots" });
        }
        const s = rawSnap as Record<string, unknown>;
        const sRev = validateExpectedRevision(s["revision"], "snapshot.revision");
        if (sRev > fRev) {
          throw new VellumError(
            "INVALID_INPUT",
            `Snapshot revision ${sRev} exceeds file revision ${fRev} for '${filename}'`,
            { field: "snapshots" },
          );
        }
        if (seenRevs.has(sRev)) {
          throw new VellumError("INVALID_INPUT", `Duplicate snapshot revision ${sRev} for '${filename}'`, {
            field: "snapshots",
          });
        }
        seenRevs.add(sRev);
        const sChecked = validateBody(s["body"], nsConfig);
        snapshots.push({
          revision: sRev,
          body: sChecked.body,
          lines: sChecked.lines,
          bytes: sChecked.bytes,
          createdAt: validateIsoTimestamp(s["createdAt"], "snapshot.createdAt"),
          updatedAt: validateIsoTimestamp(s["updatedAt"], "snapshot.updatedAt"),
          createdBy: validateActorName(s["createdBy"]),
          updatedBy: validateActorName(s["updatedBy"]),
        });
      }

      files.push({
        filename,
        body: checked.body,
        revision: fRev,
        lines: checked.lines,
        bytes: checked.bytes,
        nextSeq,
        deletedAt: fDel,
        createdAt: fCreatedAt,
        updatedAt: fUpdatedAt,
        createdBy: fCreatedBy,
        updatedBy: fUpdatedBy,
        snapshots,
      });
    }

    return {
      kind: "entry",
      tenant,
      namespace,
      id,
      title,
      archived,
      tags,
      meta,
      revision,
      deletedAt,
      createdAt,
      updatedAt,
      createdBy,
      updatedBy,
      files,
    };
  }

  if (r["kind"] === "token") {
    const id = validateEntryId(r["id"]);
    if (typeof r["tokenHash"] !== "string" || !SHA256_HEX_RE.test(r["tokenHash"])) {
      throw new VellumError("INVALID_INPUT", "token.tokenHash must be a 64-char lowercase SHA-256 hex digest", {
        field: "tokenHash",
      });
    }
    const tenant = validateTenant(r["tenant"]);
    const actor = validateActorName(r["actor"]);
    if (r["scope"] !== "read" && r["scope"] !== "write") {
      throw new VellumError("INVALID_INPUT", "token.scope must be 'read' or 'write'", { field: "scope" });
    }
    let nsList: string[] | null = null;
    if (r["namespaces"] !== null && r["namespaces"] !== undefined) {
      if (!Array.isArray(r["namespaces"]) || r["namespaces"].length === 0) {
        throw new VellumError("INVALID_INPUT", "token.namespaces must be null or a non-empty array", {
          field: "namespaces",
        });
      }
      nsList = [...new Set(r["namespaces"].map((n) => validateNamespace(n)))];
    }
    const label = typeof r["label"] === "string" ? r["label"] : "";
    assertNoNul(label, "label");
    return {
      kind: "token",
      id,
      tokenHash: r["tokenHash"],
      tenant,
      actor,
      scope: r["scope"],
      namespaces: nsList,
      label,
      createdAt: validateIsoTimestamp(r["createdAt"], "token.createdAt"),
      expiresAt: r["expiresAt"] === null || r["expiresAt"] === undefined ? null : validateIsoTimestamp(r["expiresAt"], "token.expiresAt"),
      revokedAt: r["revokedAt"] === null || r["revokedAt"] === undefined ? null : validateIsoTimestamp(r["revokedAt"], "token.revokedAt"),
    };
  }

  throw new VellumError("INVALID_INPUT", `Unknown export row kind: '${String(r["kind"])}'`, { field: "kind" });
}
