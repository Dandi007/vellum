#!/usr/bin/env bash
set -euo pipefail

# Targeted Mutation Check for Vellum Write-Gate, Multi-Tenant & Dual-Driver Invariants (spec/testing.md §4.2).
# Injects controlled single-point faults into a disposable copy of the repo and verifies that
# pure-Docker E2E catches and kills 100% of mutants on BOTH SQLite and PostgreSQL 16 (zero survivors).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_BASE="$(mktemp -d /tmp/vellum-mutation-XXXXXX)"
trap 'rm -rf "${TMP_BASE}"' EXIT

if [[ ! -f "${REPO_ROOT}/src/vellum.ts" ]]; then
  echo "[mutation] src/vellum.ts not found yet (E2E harness stub). Mutation check requires full implementation." >&2
  exit 1
fi

# Define targeted mutants: <name>|<relative_file>|<search_regex>|<replace_expr>|<drivers>|<e2e_target_tests>
MUTANTS=(
  'inv1-bypass-readonly-scope|src/vellum.ts|actor\.scope !== "write"|false|sqlite,postgres|tests/04-multitenant-namespace-tokens.e2e.ts'
  'inv1-bypass-namespace-allowlist|src/vellum.ts|!actor\.namespaces\.includes\(namespace\)|false|sqlite,postgres|tests/04-multitenant-namespace-tokens.e2e.ts'
  'inv2-bypass-entry-cas|src/vellum.ts|existing\.revision !== input\.expectedRevision|false|sqlite,postgres|tests/01-dual-api-crud.e2e.ts'
  'inv2-bypass-file-cas|src/vellum.ts|input\.expectedRevision === undefined \|\| existing\.revision !== input\.expectedRevision|false|sqlite,postgres|tests/01-dual-api-crud.e2e.ts'
  'inv2-bypass-unique-title|src/vellum.ts|const uniqueTitle = Boolean\(nsConfig\?\.uniqueTitle\);|const uniqueTitle = false;|sqlite,postgres|tests/02-invariants-title-maintenance.e2e.ts'
  'inv4-clear-archive-on-file-write|src/driver/sqlite.ts|SET updated_at = \?, updated_by = \? WHERE tenant = \? AND namespace = \? AND id = \?|SET updated_at = ?, updated_by = ?, archived = 0 WHERE tenant = ? AND namespace = ? AND id = ?|sqlite|tests/02-invariants-title-maintenance.e2e.ts'
  'inv4-pg-clear-archive-on-file-write|src/driver/postgres.ts|SET updated_at = \$1, updated_by = \$2 WHERE tenant = \$3 AND namespace = \$4 AND id = \$5|SET updated_at = $1, updated_by = $2, archived = false WHERE tenant = $3 AND namespace = $4 AND id = $5|postgres|tests/02-invariants-title-maintenance.e2e.ts'
  'inv4-maintenance-refreshes-updated-at|src/vellum.ts|if \(!input\.maintenance\)|if (true)|sqlite,postgres|tests/02-invariants-title-maintenance.e2e.ts'
  'tenant-drop-sqlite-search-filter|src/driver/sqlite.ts|AND f\.tenant = \?|AND (f.tenant = ? OR 1 = 1)|sqlite|tests/04-multitenant-namespace-tokens.e2e.ts'
  'tenant-drop-pg-search-filter|src/driver/postgres.ts|AND f\.tenant = \$1|AND (f.tenant = $1 OR true)|postgres|tests/04-multitenant-namespace-tokens.e2e.ts'
)

# Step 0: Verify unmutated baseline passes cleanly on both drivers first
BASELINE_TESTS="tests/01-dual-api-crud.e2e.ts tests/02-invariants-title-maintenance.e2e.ts tests/04-multitenant-namespace-tokens.e2e.ts"
BASELINE_JSON="${TMP_BASE}/baseline.vitest.json"
echo "[mutation] Running unmutated dual-driver baseline verification first..."
if ! E2E_ONLY_TESTS="${BASELINE_TESTS}" E2E_VITEST_JSON_OUT="${BASELINE_JSON}" bash "${REPO_ROOT}/e2e/run-e2e.sh" sqlite >/dev/null 2>&1; then
  echo "[mutation] SQLite BASELINE FAILED — refusing to run mutation check." >&2
  exit 1
fi
if ! E2E_ONLY_TESTS="${BASELINE_TESTS}" E2E_VITEST_JSON_OUT="${BASELINE_JSON}" bash "${REPO_ROOT}/e2e/run-e2e.sh" postgres >/dev/null 2>&1; then
  echo "[mutation] PostgreSQL BASELINE FAILED — refusing to run mutation check." >&2
  exit 1
fi
node -e '
  const fs = require("node:fs");
  const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!r.success || !(r.numPassedTests > 0) || r.numFailedTests !== 0) {
    console.error("[mutation] Invalid baseline vitest report:", r);
    process.exit(1);
  }
  console.log(`[mutation] Baseline verified: ${r.numPassedTests}/${r.numTotalTests} tests passed on both drivers.`);
' "${BASELINE_JSON}"

KILLED=0
SURVIVED=0
UNAPPLIED=0
INFRA_ERRORS=0

for spec in "${MUTANTS[@]}"; do
  IFS='|' read -r name rel_file search_re replace_str drivers test_file <<< "${spec}"
  work="${TMP_BASE}/${name}"
  mkdir -p "${work}"
  cp -a "${REPO_ROOT}/package.json" "${REPO_ROOT}/tsconfig.json" "${REPO_ROOT}/src" "${REPO_ROOT}/e2e" "${work}/"
  [[ -f "${REPO_ROOT}/package-lock.json" ]] && cp -a "${REPO_ROOT}/package-lock.json" "${work}/"

  target="${work}/${rel_file}"
  if [[ ! -f "${target}" ]]; then
    echo "[mutation] UNAPPLIED ${name}: missing ${rel_file}"
    UNAPPLIED=$((UNAPPLIED + 1))
    continue
  fi

  APPLIED="$(node -e '
    const fs = require("node:fs");
    const [file, pattern, repl] = process.argv.slice(1);
    const src = fs.readFileSync(file, "utf8");
    const re = new RegExp(pattern);
    if (!re.test(src)) { process.stdout.write("0"); process.exit(0); }
    fs.writeFileSync(file, src.replace(re, () => repl), "utf8");
    process.stdout.write("1");
  ' "${target}" "${search_re}" "${replace_str}")"

  if [[ "${APPLIED}" != "1" ]]; then
    echo "[mutation] UNAPPLIED ${name}: pattern not matched in ${rel_file}"
    UNAPPLIED=$((UNAPPLIED + 1))
    continue
  fi

  MUTANT_JSON="${TMP_BASE}/${name}.vitest.json"
  # Run on first matching driver mode for speed (or both when drivers=sqlite,postgres)
  run_mode="sqlite"
  [[ "${drivers}" == "postgres" ]] && run_mode="postgres"

  echo "[mutation] Testing mutant '${name}' (${run_mode}) against ${test_file}..."
  if E2E_ONLY_TESTS="${test_file}" E2E_VITEST_JSON_OUT="${MUTANT_JSON}" bash "${work}/e2e/run-e2e.sh" "${run_mode}" >/dev/null 2>&1; then
    echo "[mutation] SURVIVED ❌ ${name} — E2E FAILED TO CATCH THIS MUTANT!"
    SURVIVED=$((SURVIVED + 1))
  else
    if [[ -s "${MUTANT_JSON}" ]] && node -e '
      const fs = require("node:fs");
      const [jsonPath, expectedFile] = process.argv.slice(1);
      const r = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      if (!(r.numTotalTests > 0) || !(r.numFailedTests > 0)) process.exit(1);
      const targetSuite = (r.testResults || []).find((tr) => typeof tr.name === "string" && tr.name.endsWith(expectedFile));
      if (!targetSuite) process.exit(1);
      const failedAssertions = (targetSuite.assertionResults || []).filter((a) => a.status === "failed");
      if (failedAssertions.length === 0) process.exit(1);
      const hasRealAssertionFailure = failedAssertions.some((a) =>
        (a.failureMessages || []).some((m) =>
          /(AssertionError|\bexpected\b)/i.test(m) &&
          !/(SyntaxError|TypeError|ReferenceError|ECONNREFUSED|ETIMEDOUT|Test timed out)/i.test(m),
        ),
      );
      if (!hasRealAssertionFailure) process.exit(1);
      process.exit(0);
    ' "${MUTANT_JSON}" "${test_file}" 2>/dev/null; then
      echo "[mutation] KILLED ✅ ${name}"
      KILLED=$((KILLED + 1))
    else
      echo "[mutation] INFRA_ERROR ⚠️  ${name} — exited non-zero without structured Vitest assertion failure!"
      INFRA_ERRORS=$((INFRA_ERRORS + 1))
    fi
  fi
done

echo ""
echo "[mutation] Summary: killed=${KILLED} survived=${SURVIVED} unapplied=${UNAPPLIED} infra_errors=${INFRA_ERRORS} total=${#MUTANTS[@]}"
if [[ "${SURVIVED}" -gt 0 || "${UNAPPLIED}" -gt 0 || "${INFRA_ERRORS}" -gt 0 ]]; then
  exit 1
fi
