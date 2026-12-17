FROM node:20-alpine
RUN corepack enable
WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY backend/package.json ./backend/
COPY shared/package.json ./shared/
RUN pnpm install --frozen-lockfile --filter backend --filter @todo/shared
COPY shared/ ./shared/
COPY backend/ ./backend/
EXPOSE 3301
CMD ["pnpm", "--filter", "backend", "exec", "tsx", "src/server.ts"]
