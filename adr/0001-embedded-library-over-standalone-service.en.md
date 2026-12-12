[简体中文](./0001-embedded-library-over-standalone-service.md) | **English**

# ADR-0001: Ship Vellum as an Embedded TypeScript Library over a Standalone Service

- Status: Accepted
- Date: 2026-12-12

## Context
`folio` (work dossiers & memory cards) and `wiki` (knowledge base & multi-tenant reader) share nearly identical versioned document storage primitives while remaining separate open-source products. Two integration models were considered:
1. Run Vellum as a standalone HTTP/gRPC storage daemon consumed over the network;
2. Package Vellum as an in-process TypeScript library (with SQLite & PostgreSQL drivers) imported directly by upper-layer repos, sharing a single PostgreSQL instance in production.

## Decision
Ship Vellum as an **embedded TypeScript library** with no built-in network server or MCP transport.

## Rationale
1. **Zero-ops open-source adoption**: users trying `folio` or `wiki` run a single process backed by SQLite without deploying extra middleware.
2. **Intact transactional boundaries**: multi-file upper-layer invariants (e.g., scaffolding a Case, validating `supersedes` before atomic append) run inside a single DB transaction without leaking domain logic down into Vellum.
3. **No polling or mirror hacks**: a Wiki web reader queries storage directly in-process, eliminating full-dump mirrors and periodic sync lag.
4. **Shared production simplicity**: sibling services point `driver: "postgres"` at one standard PostgreSQL 16 cluster, cleanly isolated via `(tenant, namespace)`.

## Trade-offs
- Core upgrades propagate via package version bumps; Vellum keeps its contract small and stable to minimize churn.
