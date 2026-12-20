# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# The one Node reference: the build stages run on it, and the runtime stage
# copies only its `node` binary (no npm, npx or headers). The Alpine line is
# written into the tag (`-alpine3.25`), not left floating: the arm64 binary is
# compiled on that line and links the runtime's libstdc++, so it must never get
# ahead of the runtime's `alpine:` line. A floating `-alpine` tag let a node
# bump or a digest refresh move it unreviewed. With the suffix, node bumps and
# digest refreshes stay on 3.25, and the shared :alpine preset moves the line
# only in its manually reviewed `alpine line` PR, together with the runtime
# `FROM alpine:` minor (see the NOTE in the runtime stage).
# The stage is not named `node`: with a dropped `AS`, `FROM node` would quietly
# pull node:latest instead of failing.
FROM node:26.15.0-alpine3.25@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3 AS node-toolchain

FROM node-toolchain AS deps
WORKDIR /app
# Node 25+ no longer bundles Corepack, so pnpm is installed with the bundled
# npm. PNPM_VERSION must equal package.json's `packageManager`; Renovate's
# `ARG PNPM_VERSION` manager moves both in the same toolchain-versions PR.
# The pnpm package's install script links the native pnpm 12 binary for this
# platform, so it is allowed by name (npm 11 warns that scripts outside
# `allowScripts` will be blocked); runs before .npmrc is copied.
ARG PNPM_VERSION=12.29.0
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
FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Static OCI labels — cached across builds since they never change
LABEL org.opencontainers.image.title="doc-scanner" \
      org.opencontainers.image.description="Self-hosted PWA for scanning paper documents to Proton Drive" \
      org.opencontainers.image.source="https://github.com/owine/doc-scanner" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.vendor="owine"

# tini pinned to its Alpine 3.25 repo version for deterministic builds; Renovate
# extracts this `apk add` pin natively (datasource `apk`) and looks it up against
# the registryUrls branch in renovate.json.
# NOTE: the Alpine line (3.25) is written in three places that move together:
# the `alpine:` tag above, the `-alpine3.25` suffix on the node-toolchain tag
# and `branch=v3.25` in renovate.json. Renovate moves the first two in one
# manually reviewed `alpine line` PR (the shared :alpine preset); on that PR,
# bump `branch=` and the apk pins below by hand. The build fails loudly while
# the pins disagree with the base; a stale `branch=` doesn't break it. Renovate
# then looks the pins up on the old line, so their updates quietly stop, and it
# shows only when the base line drops a pinned build and the build fails.
# .github/workflows/apk-arch-rerun.yml reads the line from the `alpine:` tag
# above, so it needs no edit.
# libstdc++, libgcc and libatomic are what the copied node binary links
# against (ldd: libatomic on amd64 only, pinned on both so the RUN is the same
# everywhere); node:*-alpine installs them itself, plain Alpine does not.
# ocrmypdf, tesseract-ocr-data-eng, py3-img2pdf and ghostscript are slice 3's
# OCR tools (spec §4): searchable PDFs and first-page thumbnails before filing.
# They add about 319 MB (measured 2026-10-12). Their own dependencies
# (Tesseract, Python, qpdf, pikepdf, Pillow, jbig2enc, pngquant, unpaper) are
# pulled in unpinned, so they follow the pinned versions. Renovate's `apk`
# datasource bumps these pins too (renovate.json, `branch=v3.25`, `community`
# merged), and CI's smoke step runs every bump against the real tools.
#
# APK_CLOSURE is a cache key, not a setting: CI passes a hash of the package
# set this `apk add` resolves to today (about 190 packages from 11 pins), so
# the layer rebuilds when an unpinned dependency gets a new build instead of the
# gha cache shipping the old one until a pin or the base digest moves. Empty
# for local builds.
#
# busybox, busybox-binsh and ssl_client are TEMPORARY pull-forward pins for
# CVE-2026-124747 (HIGH, fixed in 1.38.0-r12): alpine:3.25.1 ships 1.38.0-r9.
# All three are pinned because busybox-binsh and ssl_client require the exact
# busybox version. Remove them once the base `alpine:` image ships >= r12.
# Nothing checks for that (no image scan, no pin-satisfied check), so removal
# is manual: on a base image bump, run
# `docker run --rm --entrypoint apk alpine:<tag> info -v | grep busybox`.
ARG APK_CLOSURE=
RUN apk add --no-cache \
  libstdc++=15.2.0-r9 \
  libgcc=15.2.0-r9 \
  libatomic=15.2.0-r9 \
  tini=0.19.0-r3 \
  ocrmypdf=16.11.1-r2 \
  tesseract-ocr-data-eng=5.5.5-r0 \
  py3-img2pdf=0.6.3-r1 \
  ghostscript=10.08.0-r0 \
  busybox=1.38.0-r13 \
  busybox-binsh=1.38.0-r13 \
  ssl_client=1.38.0-r13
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
