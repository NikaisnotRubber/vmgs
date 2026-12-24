FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN npm install --global pnpm@12.23.0 \
    && pnpm install --frozen-lockfile --prod

FROM oven/bun:1.5.0 AS web-builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.web.json ./
COPY src/api-contract.ts src/search-shared.ts ./src/
COPY web-src ./web-src
RUN bun run build:web

FROM oven/bun:1.5.0
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates smbclient samba-common-bin \
    && rm -r /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=web-builder /app/web/dist ./web/dist
COPY package.json ./
COPY db ./db
COPY src ./src
COPY web/index.html web/style.css ./web/
USER bun
EXPOSE 8787
CMD ["bun", "--smol", "--no-env-file", "src/main.ts"]
