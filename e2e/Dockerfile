# Pure black-box dual-driver E2E runner image for Vellum.
# Stage 1 compiles and packs @dandi007/vellum into a publishable tarball.
# Stage 2 pre-installs external test/runtime dependencies in a cached layer,
# then installs ONLY the packed tarball offline — src/ is physically absent in the runner.

ARG MAIN_BASE=node:24.22.1-bookworm-slim
ARG TEST_BASE=node:24.22.1-bookworm-slim
FROM ${MAIN_BASE} AS pkg-builder

WORKDIR /build
ARG NPM_REGISTRY=""
ARG OFFLINE=0
COPY package.json package-lock.json* tsconfig.json ./
RUN if [ "$OFFLINE" = 1 ]; then test -d node_modules; else \
    if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
  && npm install --ignore-scripts --no-audit --no-fund; fi
COPY src ./src
RUN npm run build \
  && mkdir -p /pack \
  && npm pack --pack-destination /pack \
  && mv /pack/*.tgz /pack/vellum.tgz

FROM ${TEST_BASE} AS e2e-runner

WORKDIR /e2e
ARG NPM_REGISTRY=""
ARG OFFLINE=0
# Layer 1 (cached across src/ edits & mutants): external test & runtime deps only
COPY e2e/package.json e2e/package-lock.json* ./
RUN if [ "$OFFLINE" = 1 ]; then test -d node_modules; else \
    if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
  && npm install --ignore-scripts --no-audit --no-fund; fi

# Layer 2 (offline, <1s): unpack ONLY the built @dandi007/vellum tarball into node_modules
COPY --from=pkg-builder /pack/vellum.tgz /opt/vellum-pkg/vellum.tgz
RUN rm -rf node_modules/@dandi007/vellum \
  && mkdir -p node_modules/@dandi007/vellum \
  && tar -xzf /opt/vellum-pkg/vellum.tgz --strip-components=1 -C node_modules/@dandi007/vellum

COPY e2e/tsconfig.json e2e/vitest.config.ts ./
COPY e2e/tests ./tests

ENV NODE_ENV=test

CMD ["npx", "vitest", "run"]
