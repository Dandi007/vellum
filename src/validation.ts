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

export function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { u?: unknown; i?: unknown };
    if (typeof parsed.u !== "string" || typeof parsed.i !== "string") {
      throw new Error("bad cursor");
    }
    return { updatedAt: parsed.u, id: parsed.i };
  } catch {
    throw new VellumError("INVALID_INPUT", "Invalid pagination cursor", { field: "cursor" });
  }
}
