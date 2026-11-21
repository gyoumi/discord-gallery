FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY drizzle ./drizzle
COPY src ./src
USER node
# exec hands the bot PID 1, so the host's stop signal reaches its SIGTERM handler.
CMD ["sh", "-c", "node --import tsx src/migrate.ts && exec node --import tsx src/index.ts"]
