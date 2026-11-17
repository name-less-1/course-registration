# syntax=docker/dockerfile:1

# The API image.
#
# Build from the REPOSITORY ROOT, not from this directory:
#
#   docker build -f apps/api/Dockerfile -t seatlock-api .
#
# The API imports @seatlock/shared, and that package's `main` is dist/index.js — a
# build artefact that is gitignored. There is no published package to install, so the
# workspace has to be built inside the image. On Render this means:
#   Dockerfile Path               apps/api/Dockerfile
#   Docker Build Context Directory  .            (the repo root)
# See docs/deploy.md.

# ---- build -------------------------------------------------------------------
# Dev dependencies stay in this stage only (nest cli, typescript). The runtime stage
# copies finished node_modules rather than reinstalling, so the lockfile resolves once.
FROM node:22-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# corepack fetches the pnpm version pinned in package.json → packageManager; without
# this the download asks for confirmation and a non-interactive build just hangs.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /repo

# Manifests first, so a source edit does not re-run the install layer.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
# Dependencies of the API and of what it imports — not Next, not the browser. pnpm still
# installs the root project's devDependencies, which is load-bearing: nest build compiles
# everything under src, including src/scripts, and those import `mongodb` from the root.
RUN pnpm install --frozen-lockfile --filter @seatlock/api...

COPY packages/shared packages/shared
COPY apps/api apps/api
# shared first: apps/api's imports resolve to packages/shared/dist at compile time.
RUN pnpm --filter @seatlock/shared build \
 && pnpm --filter @seatlock/api build

# ---- runtime -----------------------------------------------------------------
FROM node:22-slim AS runtime
# Production is load-bearing, not cosmetic: it makes the session cookies `secure`, and
# it is the mode the reconciler, the logs and the health check are all measured in.
ENV NODE_ENV=production
ENV PORT=3001
WORKDIR /repo

# pnpm's node_modules is a tree of symlinks into .pnpm — copy it as a whole rather than
# hand-picking packages, and copy the workspace package too because one of those
# symlinks (apps/api/node_modules/@seatlock/shared) points at it.
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /repo/packages/shared ./packages/shared
COPY --from=build /repo/apps/api/dist ./apps/api/dist
COPY --from=build /repo/apps/api/package.json ./apps/api/package.json

# Not root. The app writes nothing to disk, so read-only ownership is enough.
USER node
EXPOSE 3001
CMD ["node", "apps/api/dist/main"]
