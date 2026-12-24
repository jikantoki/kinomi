FROM node:22-alpine

WORKDIR /app
COPY server.js ./server.js

# データは volume (/data) に置く。非root (node) で動かす。
RUN mkdir -p /data && chown node:node /data /app
USER node

ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data \
    ALLOW_SIGNUP=true

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8787/healthz || exit 1

CMD ["node", "server.js"]
