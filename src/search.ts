import { createRequire } from "node:module";
import type { SearchBackend, TokenizedDoc } from "./types.js";

const require = createRequire(import.meta.url);

interface JiebaInstance {
  cut(sentence: string, hmm?: boolean): string[];
  cutForSearch(sentence: string, hmm?: boolean): string[];
}

function loadJieba(): { jieba: JiebaInstance | null; error: string | null } {
  try {
    const mod = require("@node-rs/jieba") as { Jieba: { withDict(dict: Buffer): JiebaInstance } };
    const dictMod = require("@node-rs/jieba/dict") as { dict: Buffer };
    return { jieba: mod.Jieba.withDict(dictMod.dict), error: null };
  } catch (err) {
    return { jieba: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Filter out tokens that contain no letter/digit/CJK (punctuation-only tokens break FTS queries) */
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

export function sanitizeSearchTokens(rawTokens: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTokens) {
    // Split on punctuation that unicode61 / simple tsvector also split on
    const parts = raw
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((p) => p.length > 0 && WORD_CHAR_RE.test(p));
    for (const p of parts) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  return out;
}

export class JiebaSearchBackend implements SearchBackend {
  private readonly jieba: JiebaInstance | null;
  readonly mode: string;
  readonly degraded: boolean;
  readonly degradedReason: string | null;

  constructor() {
    const loaded = loadJieba();
    this.jieba = loaded.jieba;
    if (this.jieba) {
      this.mode = "fts+jieba";
      this.degraded = false;
      this.degradedReason = null;
    } else {
      this.mode = "substring";
      this.degraded = true;
      this.degradedReason = `jieba tokenizer unavailable, degraded to substring search: ${loaded.error}`;
    }
  }

  tokenizeForIndex(fields: { title: string; tags: string[]; body: string }): TokenizedDoc {
    if (!this.jieba) {
      return {
        title: fields.title,
        tags: fields.tags.join(" "),
        body: fields.body,
      };
    }
    return {
      title: this.jieba.cutForSearch(fields.title, false).join(" "),
      tags: this.jieba.cutForSearch(fields.tags.join(" "), false).join(" "),
      body: this.jieba.cutForSearch(fields.body, false).join(" "),
    };
  }

  tokenizeQuery(query: string): string[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    if (!this.jieba) {
      return trimmed.split(/\s+/).filter(Boolean);
    }
    return sanitizeSearchTokens(this.jieba.cut(trimmed, false));
  }
}

export function computeTitleBoost(title: string, query: string, tokens: string[]): number {
  const t = title.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  if (t === q) return 10;
  if (t.includes(q)) return 4 + 4 * (q.length / Math.max(1, t.length));
  if (tokens.length > 0 && tokens.every((tk) => t.includes(tk.toLowerCase()))) return 2.5;
  return 0;
}

export function locateHitLine(body: string, query: string, tokens: string[]): { line: number; snippet: string } {
  if (!body) return { line: 1, snippet: "" };
  const allLines = body.split("\n");
  const lowerBody = body.toLowerCase();
  const lowerQ = query.trim().toLowerCase();

  if (lowerQ) {
    const exactIdx = lowerBody.indexOf(lowerQ);
    if (exactIdx !== -1) {
      const lineNo = body.slice(0, exactIdx).split("\n").length;
      return { line: lineNo, snippet: (allLines[lineNo - 1] ?? "").slice(0, 200) };
    }
  }

  // Try finding a line containing the most query tokens
  let bestLine = 1;
  let bestHits = 0;
  for (let i = 0; i < allLines.length; i++) {
    const lowerLine = allLines[i]!.toLowerCase();
    let hits = 0;
    for (const tk of tokens) {
      if (lowerLine.includes(tk.toLowerCase())) hits += 1;
    }
    if (hits > bestHits) {
      bestHits = hits;
      bestLine = i + 1;
      if (bestHits === tokens.length) break;
    }
  }
  return { line: bestLine, snippet: (allLines[bestLine - 1] ?? "").slice(0, 200) };
}
