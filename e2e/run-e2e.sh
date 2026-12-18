#!/usr/bin/env bash
set -euo pipefail

# Pure Docker isolated dual-driver E2E orchestrator for Vellum.
# Usage:
#   bash e2e/run-e2e.sh [all|sqlite|postgres|restart|migration|pbt]
#
# Guarantees:
#   - Isolated Compose project & internal: true network per run (zero host ports).
#   - Stock postgres:16-alpine container with zero custom extensions.
#   - Captures diagnostic logs into $E2E_OUT on failure; zero Docker residue on exit.

MODE="${1:-all}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/e2e/docker-compose.e2e.yml"
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$-$RANDOM"
PROJECT_BASE="vellum-e2e-${RUN_ID}"
E2E_IMAGE="vellum-e2e-runner:e2e-${RUN_ID}"
E2E_OUT_BASE="${E2E_OUT:-/tmp/vellum-e2e}"
mkdir -p "${E2E_OUT_BASE}"
RUN_OUT="$(mktemp -d "${E2E_OUT_BASE%/}/run-${RUN_ID}-XXXXXX")"

ACTIVE_PROJECTS=()

cleanup() {
  local exit_code=$?
  for proj in "${ACTIVE_PROJECTS[@]:-}"; do
    if [[ -n "${proj}" ]]; then
      if [[ "${exit_code}" -ne 0 ]]; then
        docker compose -p "${proj}" -f "${COMPOSE_FILE}" logs --no-color > "${RUN_OUT}/${proj}.logs.txt" 2>&1 || true
      fi
      docker compose -p "${proj}" -f "${COMPOSE_FILE}" --profile runner down -v --remove-orphans >/dev/null 2>&1 || true
    fi
  done
  docker image rm -f "${E2E_IMAGE}" >/dev/null 2>&1 || true
  if [[ "${exit_code}" -ne 0 ]]; then
    echo ""
    echo "[e2e] FAILED (exit=${exit_code}). Diagnostic logs saved to: ${RUN_OUT}"
  else
    rm -rf "${RUN_OUT}"
    echo ""
    echo "[e2e] ALL SELECTED PHASES PASSED (${MODE})."
  fi
  exit "${exit_code}"
}
trap cleanup EXIT

export VELLUM_E2E_IMAGE="${E2E_IMAGE}"

# Forward optional proxy / npm registry to docker build ONLY (runtime containers stay on internal: true isolated network).
BUILD_ARGS=()
if [[ ${E2E_OFFLINE:-} == 1 ]]; then
  BUILD_ARGS+=(--network=none --pull=false --build-arg OFFLINE=1
    --build-arg MAIN_BASE=nucci/vellum-main:offline --build-arg TEST_BASE=nucci/vellum-tests:offline)
  export E2E_RUSTFS_IMAGE=nucci/rustfs:0f84a400345d
elif [[ -n "${NPM_REGISTRY:-}" ]]; then
  BUILD_ARGS+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
fi
if [[ ${E2E_OFFLINE:-} != 1 && ( -n "${HTTP_PROXY:-}" || -n "${HTTPS_PROXY:-}" ) ]]; then
  BUILD_ARGS+=(--network=host)
  [[ -n "${HTTP_PROXY:-}" ]] && BUILD_ARGS+=(--build-arg "HTTP_PROXY=${HTTP_PROXY}")
  [[ -n "${HTTPS_PROXY:-}" ]] && BUILD_ARGS+=(--build-arg "HTTPS_PROXY=${HTTPS_PROXY}")
  [[ -n "${NO_PROXY:-}" ]] && BUILD_ARGS+=(--build-arg "NO_PROXY=${NO_PROXY}")
fi

echo "[e2e] Building pure black-box dual-driver E2E image (${E2E_IMAGE})..."
docker build "${BUILD_ARGS[@]}" -t "${E2E_IMAGE}" -f "${REPO_ROOT}/e2e/Dockerfile" "${REPO_ROOT}"

dc() {
  local proj="$1"
  shift
  docker compose -p "${proj}" -f "${COMPOSE_FILE}" "$@"
}

run_vitest() {
  local proj="$1"
  local drivers="$2"
  local phase="$3"
  shift 3
  local test_files=("$@")

  local vitest_cmd=(npx vitest run "${test_files[@]}")
  if [[ -n "${E2E_VITEST_JSON_OUT:-}" ]]; then
    vitest_cmd+=(--reporter=default --reporter=json --outputFile=/state/vitest-report.json)
  fi

  local rc=0
  VELLUM_E2E_DRIVERS="${drivers}" VELLUM_RESTART_PHASE="${phase}" \
    dc "${proj}" run --rm e2e-runner "${vitest_cmd[@]}" || rc=$?

  if [[ -n "${E2E_VITEST_JSON_OUT:-}" ]]; then
    dc "${proj}" run --rm --no-deps --entrypoint cat e2e-runner /state/vitest-report.json > "${E2E_VITEST_JSON_OUT}" 2>/dev/null || true
  fi

  return "${rc}"
}

CORE_TESTS=(
  tests/01-dual-api-crud.e2e.ts
  tests/02-invariants-title-maintenance.e2e.ts
  tests/03-concurrency-cas-seq.e2e.ts
  tests/04-multitenant-namespace-tokens.e2e.ts
  tests/05-cjk-search-parity.e2e.ts
  tests/09-virtual-paths-and-s3-binary.e2e.ts
)

run_core_phase() {
  local drivers="$1"
  local proj="${PROJECT_BASE}-core-${drivers//,/-}"
  ACTIVE_PROJECTS+=("${proj}")
  echo "[e2e] Starting isolated postgres:16-alpine + rustfs stack (${proj}, drivers=${drivers})..."
  dc "${proj}" up -d --wait postgres rustfs

  # Verify typecheck inside black-box container against packed @dandi007/vellum types
  echo "[e2e] Running black-box TypeScript declaration check..."
  dc "${proj}" run --rm --no-deps e2e-runner npm run typecheck

  local selected=()
  if [[ -n "${E2E_ONLY_TESTS:-}" ]]; then
    read -r -a selected <<< "${E2E_ONLY_TESTS}"
  else
    selected=("${CORE_TESTS[@]}")
  fi

  echo "[e2e] Running suites [${selected[*]}] against drivers=${drivers}..."
  run_vitest "${proj}" "${drivers}" "" "${selected[@]}"
}

run_restart_phase() {
  local proj="${PROJECT_BASE}-restart"
  ACTIVE_PROJECTS+=("${proj}")
  echo "[e2e] Starting isolated stack for real restart durability (${proj})..."
  dc "${proj}" up -d --wait postgres rustfs

  echo "[e2e] Phase 1/2: Seed multi-revision data, binary blobs, revoked tokens, and tx rollback checks..."
  run_vitest "${proj}" "sqlite,postgres" "seed" tests/06-tx-and-restart.e2e.ts

  echo "[e2e] Executing REAL 'docker compose restart postgres rustfs'..."
  dc "${proj}" restart postgres rustfs
  dc "${proj}" up -d --wait postgres rustfs

  echo "[e2e] Phase 2/2: Verify snapshots, binary blobs, CJK search, revoked tokens, and contiguous next_seq after restart..."
  run_vitest "${proj}" "sqlite,postgres" "verify" tests/06-tx-and-restart.e2e.ts
}

run_migration_phase() {
  local proj="${PROJECT_BASE}-migration"
  ACTIVE_PROJECTS+=("${proj}")
  echo "[e2e] Starting isolated stack for cross-driver migration roundtrip (${proj})..."
  dc "${proj}" up -d --wait postgres rustfs
  run_vitest "${proj}" "sqlite,postgres" "" tests/07-migration-roundtrip.e2e.ts
}

run_pbt_phase() {
  local proj="${PROJECT_BASE}-pbt"
  ACTIVE_PROJECTS+=("${proj}")
  echo "[e2e] Starting isolated stack for dual-driver stateful oracle PBT (${proj})..."
  dc "${proj}" up -d --wait postgres rustfs
  run_vitest "${proj}" "sqlite,postgres" "" tests/08-stateful-pbt.e2e.ts
}

case "${MODE}" in
  sqlite)
    run_core_phase "sqlite"
    ;;
  postgres)
    run_core_phase "postgres"
    ;;
  restart)
    run_restart_phase
    ;;
  migration)
    run_migration_phase
    ;;
  pbt)
    run_pbt_phase
    ;;
  all)
    run_core_phase "sqlite,postgres"
    run_restart_phase
    run_migration_phase
    run_pbt_phase
    ;;
  *)
    echo "Unknown mode: ${MODE}. Expected: all|sqlite|postgres|restart|migration|pbt" >&2
    exit 2
    ;;
esac
