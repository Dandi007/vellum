[简体中文](./testing.md) | **English**

# Vellum Dual-Driver Black-Box Conformance & Verification Spec (v1)

> This specification defines Vellum's pure-Docker isolated black-box verification suite, proving **100% behavioral parity** between the **SQLite driver** and the **PostgreSQL 16 driver** across CRUD, concurrent CAS, multi-tenancy, CJK search, and crash/restart durability.

---

## 1. Four Testing Principles

1. **One Black-Box Suite Across Both Drivers**: Every conformance suite runs parameterized against both `driver=sqlite` (persistent file) and `driver=postgres` (stock `postgres:16-alpine` container). Any behavioral divergence fails the gate.
2. **Black-Box Isolation (Anti-Reward-Hacking)**:
   - The `e2e/` suite lives in an independent package and **only imports Vellum's public entry point (`openVellum`) and public types**—never internal driver internals;
   - Implementation PRs **must never delete, `.skip`, or weaken existing assertions** to get green builds; contract changes require explicit human approval with matching `spec/` and ADR updates first.
3. **Pure Docker Ephemeral Network Isolation**:
   - Runs under a unique Compose project (`vellum-e2e-<run_id>`) on an `internal: true` isolated network with zero fixed host ports, enabling safe parallel runs across worktrees;
   - `trap`-based cleanup removes all containers, networks, and volumes on exit with zero residue.
4. **Independent Cross-Verification**:
   - Soft deletion is cross-checked via four independent paths (`get`, `list`, `search`, `atRevision`);
   - Token hygiene scans raw SQLite database bytes and PostgreSQL `tokens` rows to assert **zero plaintext tokens at rest**.

---

## 2. Pure Docker Test Topology

```text
Isolated network: vellum-e2e-<run_id> (internal: true, zero host ports)
├── postgres container (stock postgres:16-alpine, zero custom extensions)
│   └── ephemeral named volume (supports real docker compose restart test)
└── e2e-runner container (independent test package, public API only)
    ├── Pass A: driver=sqlite (mounted volume, supports reopen durability checks)
    └── Pass B: driver=postgres (connects to postgres:5432, multi-connection concurrency)
```

---

## 3. Core Black-Box Conformance Matrix (Run on Both Drivers)

| Suite | Required Coverage & Edge Cases |
|---|---|
| **01. Dual-API CRUD & Snapshots** | Full lifecycle for `EntryAPI` (multi-file) and `DocumentAPI` (single-file); strict independence of `entries.revision` vs. `files.revision`; `meta` replace vs. `metaMerge` (`null` deletes key); atomic rollback of multi-op `edits`; exact 1-based `matching_lines` on `EDIT_AMBIGUOUS` (including multiline); line-range slicing (`startLine`/`endLine`/`maxBytes`/`hasMore`); lossless `atRevision` snapshots (including post-deletion); empty bodies, emoji, CRLF, NUL-byte rejection, and max-body enforcement. |
| **02. Invariants: `uniqueTitle`, `maintenance`, `INV-4`** | `uniqueTitle: true` namespaces reject duplicate live titles within `(tenant, namespace)` with `TITLE_CONFLICT`, allow same title across tenants, and release titles upon soft deletion; `maintenance: true` advances `revision` and snapshots while preserving `entries.updated_at` and `updated_by`; mutating files under `archived: true` refreshes `updated_at` without unarchiving; `metaFilter` equality and array-containment filtering (e.g., `sources`, `collections`). |
| **03. High-Concurrency CAS & Contiguous Sequences** | ≥16 concurrent clients updating the same `entry` or `file` with the same `expectedRevision` → **strictly 1 winner + N-1 `REVISION_CONFLICT`** (with exact `current_revision`); ≥16 concurrent `appendFile` calls → all succeed with strictly contiguous `1..N` sequences; concurrent writes to distinct files under one entry never block each other; tested on both SQLite WAL multi-process and PG MVCC multi-connection pools. |
| **04. Multi-Tenant, Namespace & Token Zero-Leak** | 100% isolation across `tenant` and `namespace` for `list / get / search / write / delete / atRevision`; missing/invalid/expired (`TOKEN_EXPIRED`)/revoked (`UNAUTHORIZED`) tokens rejected; `scope=read` writes return `FORBIDDEN`; `namespaces=['wiki']` token accessing `case` returns `FORBIDDEN`; raw storage byte scan confirms zero plaintext tokens. |
| **05. CJK Full-Text Search & Driver Parity** | 1–2 char CJK terms, longer CJK phrases, mixed CJK/ASCII, and FTS metacharacters (`C++`, `"quote"`, `AND`, `*`, parens) return accurate results without crashing; title matches outrank body-only matches; title/tag/body updates and soft deletions reflect immediately in search; archived entries hidden by default and searchable with `includeArchived: true`; SQLite and PG match on Top-K hits and 1-based line numbers; simulated tokenizer failure degrades cleanly to `substring` with `degraded: true`. |
| **06. Transaction Atomicity & Restart Durability** | Throwing inside `withTransaction` rolls back `entries`, `files`, `snapshots`, and search indexes completely; after writing multi-revision data and revoking a token, perform a real restart (`docker compose restart postgres` / close & reopen SQLite DB) and verify latest body, `atRevision=1` snapshot, CJK search, revoked token rejection, and contiguous `appendFile` continuation from `next_seq`. |

---

## 4. Stateful Property-Based Testing & Targeted Mutation Gates

### 4.1 Dual-Driver Stateful Oracle (`fast-check`)
- Maintain a pure in-memory reference oracle modeling `entries`, `files`, `snapshots`, `next_seq`, `archived`, `maintenance`, and `uniqueTitle`;
- Execute **80–200 randomized interleaved commands** against SQLite, PostgreSQL, and the oracle simultaneously, asserting exact state equality after every step;
- Any divergence shrinks automatically to the minimal failing command sequence.

### 4.2 Targeted Mutation Check
Automated mutation checks target critical guardrails and MUST achieve **100% KILLED (0 survived)** on both drivers:
1. Breaking `expectedRevision` CAS checks on `entries` or `files`;
2. Dropping `tenant` filters in reads, writes, or search;
3. Dropping `namespace` filters or `tokens.namespaces` allowlist enforcement;
4. Bypassing `scope='read'` write rejection;
5. Breaking `maintenance: true` timestamp preservation or violating `INV-4` archive preservation;
6. Breaking `uniqueTitle` conflict enforcement or soft-delete title release.
