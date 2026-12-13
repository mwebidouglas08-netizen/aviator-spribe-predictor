# Local full-stack app image: server.js serving public/ plus the api/ handlers.
#
# In production the UI and API are deployed to Vercel (see vercel.json). This
# image exists so the whole stack — UI, API and worker — can be run and verified
# locally with docker compose, and so nothing in the repo depends on a host that
# cannot be reproduced.
#
# Note: server.js is the local runtime. Vercel ignores it and routes api/**/*.js
# as individual functions instead.

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

RUN groupadd --gid 10001 app \
 && useradd --uid 10001 --gid app --create-home --shell /usr/sbin/nologin app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server.js ./
COPY api ./api
COPY src ./src
COPY public ./public

# Only the local JSON store needs a writable directory, and only in dev.
# Production data lives in Supabase, so no volume is declared here.
RUN mkdir -p /app/data && chown -R app:app /app/data

USER app
EXPOSE 3000

# Bound to 0.0.0.0 so the port is reachable from outside the container.
ENV HOST=0.0.0.0 PORT=3000
CMD ["node", "server.js"]
