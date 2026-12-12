#!/usr/bin/env bash
set -euo pipefail

# Targeted Mutation Check for Vellum Write-Gate, Multi-Tenant & Dual-Driver Invariants (spec/testing.md §4.2).
# Injects controlled single-point faults into a disposable copy of the repo and verifies that
# pure-Docker E2E catches and kills 100% of mutants on EVERY applicable driver (SQLite AND PostgreSQL 16).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_BASE="$(mktemp -d /tmp/vellum-mutation-XXXXXX)"
trap 'rm -rf "${TMP_BASE}"' EXIT

if [[ ! -f "${REPO_ROOT}/src/vellum.ts" ]]; then
  echo "[mutation] src/vellum.ts not found yet (E2E harness stub). Mutation check requires full implementation." >&2
  exit 1
fi

MUTANTS_JSON="${TMP_BASE}/mutants.json"
cat > "${MUTANTS_JSON}" <<'JSON'
[
  {
    "name": "inv1-bypass-readonly-scope",
    "file": "src/vellum.ts",
    "pattern": "actor\\.scope !== \"write\"",
    "replace": "false",
    "drivers": ["sqlite", "postgres"],
    "test": "tests/04-multitenant-namespace-tokens.e2e.ts"
  },
  {
    "name": "inv1-bypass-namespace-allowlist",
    "file": "src/vellum.ts",
    "pattern": "!actor\\.namespaces\\.includes\\(namespace\\)",
    "replace": "false",
    "drivers": ["sqlite", "postgres"],
    "test": "tests/04-multitenant-namespace-tokens.e2e.ts"
  },
  {
    "name": "inv2-bypass-entry-cas",
    "file": "src/vellum.ts",
    "pattern": "existing\\.revision !== input\\.expectedRevision",
    "replace": "existing.revision !== existing.revision",
    "drivers": ["sqlite", "postgres"],
    "test": "tests/01-dual-api-crud.e2e.ts"
  },
  {
    "name": "inv2-bypass-file-cas",
    "file": "src/vellum.ts",
    "pattern": "input\\.expectedRevision === undefined \\|\\| existing\\.revision !== input\\.expectedRevision",
    "replace": "existing.revision !== existing.revision",
    "drivers": ["sqlite", "postgres"],
    "test": "tests/01-dual-api-crud.e2e.ts"
  },
  {
    "name": "inv2-bypass-unique-title",
    "file": "src/vellum.ts",
    "pattern": "const uniqueTitle = Boolean\\(nsConfig\\?\\.uniqueTitle\\);",
    "replace": "const uniqueTitle = false;",
    "drivers": ["sqlite", "postgres"],
    "test": "tests/02-invariants-title-maintenance.e2e.ts"
  },
  {
    "name": "inv4-maintenance-refreshes-updated-at",
    "file": "src/vellum.ts",
    "pattern": "if \\(!input\\.maintenance\\)",
    "replace": "if (true)",
    "drivers": ["sqlite", "postgres"],
    "test": "tests/02-invariants-title-maintenance.e2e.ts"
  },
  {
    "name": "inv4-sqlite-clear-archive-on-write",
    "file": "src/driver/sqlite.ts",
    "pattern": "SET updated_at = \\?, updated_by = \\? WHERE tenant = \\? AND namespace = \\? AND id = \\?",
    "replace": "SET updated_at = ?, updated_by = ?, archived = 0 WHERE tenant = ? AND namespace = ? AND id = ?",
    "drivers": ["sqlite"],
    "test": "tests/02-invariants-title-maintenance.e2e.ts"
  },
  {
    "name": "inv4-pg-clear-archive-on-write",
    "file": "src/driver/postgres.ts",
    "pattern": "SET updated_at = \\$1, updated_by = \\$2 WHERE tenant = \\$3 AND namespace = \\$4 AND id = \\$5",
    "replace": "SET updated_at = $1, updated_by = $2, archived = false WHERE tenant = $3 AND namespace = $4 AND id = $5",
    "drivers": ["postgres"],
    "test": "tests/02-invariants-title-maintenance.e2e.ts"
  },
  {
    "name": "tenant-drop-sqlite-search-filter",
    "file": "src/driver/sqlite.ts",
    "pattern": "AND f\\.tenant = \\?",
    "replace": "AND (f.tenant = ? OR 1 = 1)",
    "drivers": ["sqlite"],
    "test": "tests/04-multitenant-namespace-tokens.e2e.ts"
  },
  {
    "name": "tenant-drop-pg-search-filter",
    "file": "src/driver/postgres.ts",
    "pattern": "AND f\\.tenant = \\$1",
    "replace": "AND (f.tenant = $1 OR true)",
    "drivers": ["postgres"],
    "test": "tests/04-multitenant-namespace-tokens.e2e.ts"
  }
]
JSON

# Step 0: Verify unmutated baseline passes cleanly on BOTH drivers first
BASELINE_TESTS="tests/01-dual-api-crud.e2e.ts tests/02-invariants-title-maintenance.e2e.ts tests/04-multitenant-namespace-tokens.e2e.ts"
echo "[mutation] Running unmutated dual-driver baseline verification first..."
for base_driver in sqlite postgres; do
  BASE_JSON="${TMP_BASE}/baseline-${base_driver}.vitest.json"
  if ! E2E_ONLY_TESTS="${BASELINE_TESTS}" E2E_VITEST_JSON_OUT="${BASE_JSON}" bash "${REPO_ROOT}/e2e/run-e2e.sh" "${base_driver}" >/dev/null 2>&1; then
    echo "[mutation] ${base_driver} BASELINE FAILED — refusing to run mutation check." >&2
    exit 1
  fi
  node -e '
    const fs = require("node:fs");
    const [jsonPath, drv] = process.argv.slice(1);
    const r = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    if (!r.success || !(r.numPassedTests > 0) || r.numFailedTests !== 0) {
      console.error(`[mutation] Invalid ${drv} baseline vitest report:`, r);
      process.exit(1);
    }
    console.log(`[mutation] Baseline (${drv}) verified: ${r.numPassedTests}/${r.numTotalTests} tests passed.`);
  ' "${BASE_JSON}" "${base_driver}"
done

KILLED=0
SURVIVED=0
UNAPPLIED=0
INFRA_ERRORS=0
TOTAL_CHECKS=0

COUNT="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).length)' "${MUTANTS_JSON}")"

for ((idx = 0; idx < COUNT; idx++)); do
  name="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[Number(process.argv[2])].name)' "${MUTANTS_JSON}" "${idx}")"
  rel_file="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[Number(process.argv[2])].file)' "${MUTANTS_JSON}" "${idx}")"
  test_file="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[Number(process.argv[2])].test)' "${MUTANTS_JSON}" "${idx}")"
  drivers_csv="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[Number(process.argv[2])].drivers.join(","))' "${MUTANTS_JSON}" "${idx}")"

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
    const [jsonPath, iStr, file] = process.argv.slice(1);
    const m = JSON.parse(fs.readFileSync(jsonPath, "utf8"))[Number(iStr)];
    const src = fs.readFileSync(file, "utf8");
    const re = new RegExp(m.pattern);
    if (!re.test(src)) { process.stdout.write("0"); process.exit(0); }
    fs.writeFileSync(file, src.replace(re, () => m.replace), "utf8");
    process.stdout.write("1");
  ' "${MUTANTS_JSON}" "${idx}" "${target}")"

  if [[ "${APPLIED}" != "1" ]]; then
    echo "[mutation] UNAPPLIED ${name}: pattern not matched in ${rel_file}"
    UNAPPLIED=$((UNAPPLIED + 1))
    continue
  fi

  IFS=',' read -r -a drv_list <<< "${drivers_csv}"
  for drv in "${drv_list[@]}"; do
    TOTAL_CHECKS=$((TOTAL_CHECKS + 1))
    MUTANT_JSON="${TMP_BASE}/${name}.${drv}.vitest.json"
    MUTANT_LOG="${TMP_BASE}/${name}.${drv}.run.log"
    echo "[mutation] Testing mutant '${name}' on [${drv}] against ${test_file}..."
    if E2E_ONLY_TESTS="${test_file}" E2E_VITEST_JSON_OUT="${MUTANT_JSON}" bash "${work}/e2e/run-e2e.sh" "${drv}" >"${MUTANT_LOG}" 2>&1; then
      echo "[mutation] SURVIVED ❌ ${name} [${drv}] — E2E FAILED TO CATCH THIS MUTANT!"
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
        echo "[mutation] KILLED ✅ ${name} [${drv}]"
        KILLED=$((KILLED + 1))
      else
        echo "[mutation] INFRA_ERROR ⚠️  ${name} [${drv}] — exited non-zero without structured Vitest assertion failure!"
        tail -n 20 "${MUTANT_LOG}" >&2 || true
        INFRA_ERRORS=$((INFRA_ERRORS + 1))
      fi
    fi
  done
done

echo ""
echo "[mutation] Summary: killed=${KILLED} survived=${SURVIVED} unapplied=${UNAPPLIED} infra_errors=${INFRA_ERRORS} checks=${TOTAL_CHECKS}"
if [[ "${SURVIVED}" -gt 0 || "${UNAPPLIED}" -gt 0 || "${INFRA_ERRORS}" -gt 0 ]]; then
  exit 1
fi
