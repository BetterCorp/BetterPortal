# Forgejo node-9.10.0 (plain Node, linux/amd64). Verify the parent before npm ci replaces it.
FROM code.bettercorp.dev/bettercorp/service-base@sha256:8706e0d22d2e12cea4d1fa2fca417b8e65d0fec9115ed7811ba235be0ead03ff
WORKDIR /home/bsb
ENV BSB_PLUGIN_DIRS=""
COPY package.json package-lock.json ./
RUN node -e "require('node:assert/strict').equal(require('./node_modules/@bsb/base/package.json').version, require('./package.json').dependencies['@bsb/base'])"
RUN chmod 0644 package.json package-lock.json && npm ci --omit=dev --strict-peer-deps --no-audit --no-fund \
 && npm ls --all --omit=dev > /dev/null
COPY docs/ ./docs/
RUN chmod -R a+rX ./docs
ARG SOURCE
ARG VERSION
LABEL org.opencontainers.image.source="https://code.bettercorp.dev/BetterCorp/BetterPortal" \
      org.opencontainers.image.revision="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}"
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 CMD node -e "fetch('http://127.0.0.1:80/.well-known/bp/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
