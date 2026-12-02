# One backend image, two entry points: the API (default CMD) and the NVMe staging worker (command override in compose).
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
# Run as an unprivileged user. Its uid/gid (1000) must own the host NVMe directory (see docs/NVME_STAGING.md).
USER node
CMD ["node", "src/server.js"]
