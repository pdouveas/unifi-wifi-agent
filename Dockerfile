FROM node:24-alpine

RUN apk add --no-cache tzdata
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

# Run as the unprivileged "node" user (uid 1000), never as root
RUN mkdir -p /data && chown node:node /data
USER node

VOLUME /data
EXPOSE 8088

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s \
  CMD wget -qO- http://127.0.0.1:${WEB_PORT:-8088}/healthz || exit 1

CMD ["node", "src/index.js"]
