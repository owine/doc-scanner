# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# The one Node reference: the build stages run on it, and the runtime stage
# copies only its `node` binary (no npm, npx or headers). The tag floats its
# Alpine line, as the shared :alpine preset prefers (an `-alpine3.24` suffix
# would never be bumped). The arm64 binary is compiled on that line, so if it
# gets ahead of the runtime's `alpine:` line, the binary may need a newer
# libstdc++ than the runtime has: CI's arm64 smoke step fails on that
# (manually reviewed) toolchain PR, and the fix is to move the runtime line.
# The stage is not named `node`: with a dropped `AS`, `FROM node` would quietly
# pull node:latest instead of failing.
FROM node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS node-toolchain

FROM node-toolchain AS deps
WORKDIR /app
# Node 25+ no longer bundles Corepack, so pnpm is installed with the bundled
# npm. PNPM_VERSION must equal package.json's `packageManager`; Renovate's
# `ARG PNPM_VERSION` manager moves both in the same toolchain-versions PR.
# The pnpm package's install script links the native pnpm 12 binary for this
# platform, so it is allowed by name (npm 11 warns that scripts outside
# `allowScripts` will be blocked); runs before .npmrc is copied.
ARG PNPM_VERSION=12.23.0
RUN npm install -g --allow-scripts=pnpm pnpm@${PNPM_VERSION} && pnpm --version
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY server/package.json ./server/
COPY pwa/package.json ./pwa/
# --ignore-scripts is also the .npmrc policy, but pass it explicitly here
# to match the prior posture and document intent at the install site.
RUN pnpm install --frozen-lockfile --ignore-scripts

# The runtime's packages: only the server's production dependencies. Reinstalled
# offline from the store `deps` already filled, into empty node_modules, so
# devDependencies (TypeScript's native tsc, vitest) and the PWA's build-only
# packages never reach the image. The layout is the same as in `deps`
# (server/node_modules links into the root node_modules/.pnpm), so
# `node --import tsx` resolves exactly as before.
# --offline relies on `trustLockfile: true` (see pnpm-workspace.yaml).
FROM deps AS prod-deps
RUN rm -rf node_modules server/node_modules pwa/node_modules \
 && pnpm install --frozen-lockfile --ignore-scripts --offline --prod --filter @doc-scanner/server

FROM deps AS build
COPY tsconfig.base.json ./
COPY server ./server
COPY pwa ./pwa
RUN pnpm --filter @doc-scanner/server run typecheck
# Browser error reporting is compiled into the bundle, so its DSN is a build
# arg (empty = off). A browser DSN is public by design — it ships in the JS —
# so an ARG is fine here. Declared after typecheck to keep that layer cached.
ARG SENTRY_BROWSER_DSN=
ARG SENTRY_ENVIRONMENT=
ARG GIT_SHA=dev
RUN VITE_SENTRY_DSN="$SENTRY_BROWSER_DSN" \
    VITE_SENTRY_ENVIRONMENT="$SENTRY_ENVIRONMENT" \
    VITE_SENTRY_RELEASE="$GIT_SHA" \
    pnpm --filter @doc-scanner/pwa run build

# Plain Alpine, not node:*-alpine: the runtime needs only the node binary
# (copied below), so npm and its bundled packages stay out of the shipped image.
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Static OCI labels — cached across builds since they never change
LABEL org.opencontainers.image.title="doc-scanner" \
      org.opencontainers.image.description="Self-hosted PWA for scanning paper documents to Proton Drive" \
      org.opencontainers.image.source="https://github.com/owine/doc-scanner" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="owine"

# tini pinned to its Alpine 3.24 repo version for deterministic builds; Renovate
# extracts this `apk add` pin natively (datasource `apk`) and looks it up against
# the registryUrls branch in renovate.json.
# NOTE: the Alpine line (3.24) is written in three places that move together
# by hand: the `alpine:` tag above, `branch=v3.24` in renovate.json and
# `alpine-branch: v3.24` in .github/workflows/apk-arch-rerun.yml. Renovate
# proposes the `alpine` minor (3.25) for manual review. The build fails loudly
# while the pins and `branch=` disagree with the base; a stale alpine-branch
# fails silently (arch-lag failures are just never rerun). The `node:` tag
# floats its own line (see node-toolchain); when it gets ahead of this one, the
# toolchain PR's arm64 smoke step is the signal to move this line too.
# libstdc++, libgcc and libatomic are what the copied node binary links
# against (ldd: libatomic on amd64 only, pinned on both so the RUN is the same
# everywhere); node:*-alpine installs them itself, plain Alpine does not.
# ocrmypdf, tesseract-ocr-data-eng, py3-img2pdf and ghostscript are slice 3's
# OCR tools (spec §4): searchable PDFs and first-page thumbnails before filing.
# They add about 319 MB (measured 2026-10-12). Their own dependencies
# (Tesseract, Python, qpdf, pikepdf, Pillow, jbig2enc, pngquant, unpaper) are
# pulled in unpinned, so they follow the pinned versions. Renovate's `apk`
# datasource bumps these pins too (renovate.json, `branch=v3.24`, `community`
# merged), and CI's smoke step runs every bump against the real tools.
#
# APK_CLOSURE is a cache key, not a setting: CI passes a hash of the package
# set this `apk add` resolves to today (about 190 packages from 8 pins), so the
# layer rebuilds when an unpinned dependency gets a new build instead of the
# gha cache shipping the old one until a pin or the base digest moves. Empty
# for local builds.
ARG APK_CLOSURE=
RUN apk add --no-cache \
  libstdc++=15.2.0-r5 \
  libgcc=15.2.0-r5 \
  libatomic=15.2.0-r5 \
  tini=0.19.0-r3 \
  ocrmypdf=16.11.1-r2 \
  tesseract-ocr-data-eng=5.5.2-r0 \
  py3-img2pdf=0.6.3-r1 \
  ghostscript=10.08.0-r0
# After the apk layer, so a Node bump doesn't reinstall the OCR tools.
COPY --from=node-toolchain /usr/local/bin/node /usr/local/bin/node
COPY --from=prod-deps /app/node_modules ./node_modules
# pnpm's workspace layout symlinks tsx (now a server runtime dep) into
# server/node_modules, not the root node_modules copied above — needed for
# `node --import tsx` to resolve it at container start.
COPY --from=prod-deps /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/src ./server/src
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/pwa/dist ./pwa/dist
COPY package.json ./
EXPOSE 3000
VOLUME ["/data"]
ENV DB_PATH=/data/app.db
ENTRYPOINT ["/sbin/tini", "--"]
# `--import tsx` resolves the bare "tsx" specifier relative to process.cwd(),
# and pnpm's workspace layout only symlinks tsx into server/node_modules (not
# an ancestor of /app) — so the process must start with cwd server/. DB_PATH
# and PWA_DIST_PATH are absolute (see compose.yml), so this cwd change is safe.
CMD ["sh", "-c", "cd server && exec node --import tsx src/index.ts"]

# Volatile OCI labels — placed last so they don't bust earlier layer cache.
# CI passes real values via --build-arg; standalone builds get the defaults.
# No version label: a release retags an image CI already built from main, so
# the build can't know its release number. The revision (GIT_SHA) is the
# identity; the GitHub Release maps it to X.Y.Z.
ARG GIT_SHA=dev
ARG BUILD_DATE=unknown
# Server-side Sentry release (observability/sentry.ts ignores the "dev"
# default). Deliberately not exported as SENTRY_RELEASE: the SDK reads that
# name on its own and would tag every local build "dev".
ENV GIT_SHA=${GIT_SHA}
LABEL org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.created="${BUILD_DATE}"
