FROM node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df

WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --registry=https://registry.npmjs.org \
    && npm cache clean --force
COPY --chown=node:node src ./src

ENV NODE_ENV=production \
    REMOTE_ASSISTANCE_HOST=127.0.0.1 \
    REMOTE_ASSISTANCE_PORT=13011
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+process.env.REMOTE_ASSISTANCE_PORT+'/healthz').then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"
CMD ["node", "src/main.mjs"]
