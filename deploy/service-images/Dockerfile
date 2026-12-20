FROM code.bettercorp.dev/bettercorp/service-base@sha256:eeb2f5d15c389557fc71554a8ea8400999a43e4575e0e4ce2b5db29cf333211a
WORKDIR /home/bsb
ENV BSB_PLUGIN_DIRS=""
COPY package.json package-lock.json ./
RUN chmod 0644 package.json package-lock.json && npm ci --omit=dev --strict-peer-deps --no-audit --no-fund \
 && npm ls --all --omit=dev > /dev/null
RUN sed -i -e '/^chown -R node:node \/home\/bsb$/d' -e '/^find \/home\/bsb -type d /d' -e '/^find \/home\/bsb -type f /d' /home/bsb/entrypoint.sh
COPY docs/ ./docs/
RUN chmod -R a+rX ./docs
ARG SOURCE
ARG VERSION
LABEL org.opencontainers.image.source="https://code.bettercorp.dev/BetterCorp/BetterPortal" \
      org.opencontainers.image.revision="${SOURCE}" \
      org.opencontainers.image.version="${VERSION}"
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 CMD node -e "fetch('http://127.0.0.1:80/.well-known/bp/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
