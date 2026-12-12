# Pure black-box dual-driver E2E runner image for Vellum.
# Stage 1 compiles and packs @dandi007/vellum into a publishable tarball.
# Stage 2 installs ONLY that tarball into /e2e — src/ is physically absent in the runner,
# enforcing strict black-box isolation and verifying package exports + declarations.

FROM node:24.22.1-bookworm-slim AS pkg-builder

WORKDIR /build
ARG NPM_REGISTRY=""
COPY package.json package-lock.json* tsconfig.json ./
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
  && npm install --no-audit --no-fund
COPY src ./src
RUN npm run build \
  && mkdir -p /pack \
  && npm pack --pack-destination /pack \
  && mv /pack/*.tgz /pack/vellum.tgz

FROM node:24.22.1-bookworm-slim AS e2e-runner

WORKDIR /e2e
ARG NPM_REGISTRY=""
COPY --from=pkg-builder /pack/vellum.tgz /opt/vellum-pkg/vellum.tgz
COPY e2e/package.json e2e/package-lock.json* ./
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
  && npm install --no-audit --no-fund

COPY e2e/tsconfig.json e2e/vitest.config.ts ./
COPY e2e/tests ./tests

ENV NODE_ENV=test

CMD ["npx", "vitest", "run"]
