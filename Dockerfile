FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN npm install --global pnpm@12.23.0 \
    && pnpm install --frozen-lockfile --prod

FROM oven/bun:1.4.5
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates smbclient \
    && rm -r /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY db ./db
COPY src ./src
COPY web ./web
USER bun
EXPOSE 8787
CMD ["bun", "--no-env-file", "src/main.ts"]
