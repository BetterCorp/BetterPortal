# Private combined registry. Build from the reviewed checkout in CI only.
ARG BSB_IMAGE_TAG=node-9.10.0@sha256:8706e0d22d2e12cea4d1fa2fca417b8e65d0fec9115ed7811ba235be0ead03ff
FROM code.bettercorp.dev/bettercorp/service-base:${BSB_IMAGE_TAG} AS manifests
WORKDIR /workspace
COPY package.json package-lock.json ./
COPY framework/nodejs/package.json framework/nodejs/
COPY services/nodejs/registry/package.json services/nodejs/registry/

FROM manifests AS builder
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund -w @betterportal/framework -w @betterportal/registry
COPY framework/nodejs/ framework/nodejs/
COPY services/nodejs/registry/ services/nodejs/registry/
RUN npm run build -w @betterportal/framework && npm run build -w @betterportal/registry

FROM manifests AS runtime
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund -w @betterportal/framework -w @betterportal/registry \
 && node -e "const v=require('/home/bsb/node_modules/@bsb/base/package.json').version; for(const p of ['base','registry']) require('node:assert/strict').equal(require('./node_modules/@bsb/'+p+'/package.json').version,v)"
# Materialize the two workspace links as packages for BSB discovery.
RUN unlink node_modules/@betterportal/framework && unlink node_modules/@betterportal/registry \
 && mv framework/nodejs node_modules/@betterportal/framework && mv services/nodejs/registry node_modules/@betterportal/registry
COPY --from=builder /workspace/framework/nodejs/lib/ node_modules/@betterportal/framework/lib/
COPY --from=builder /workspace/framework/nodejs/bsb/ node_modules/@betterportal/framework/bsb/
COPY --from=builder /workspace/framework/nodejs/LICENSE node_modules/@betterportal/framework/
COPY --from=builder /workspace/services/nodejs/registry/lib/ node_modules/@betterportal/registry/lib/
COPY --from=builder /workspace/services/nodejs/registry/bsb-plugin.json /workspace/services/nodejs/registry/LICENSE node_modules/@betterportal/registry/

FROM code.bettercorp.dev/bettercorp/service-base:${BSB_IMAGE_TAG}
WORKDIR /home/bsb
ENV BSB_PLUGIN_DIRS="" BSB_PLUGINS=""
# Do not merge the parent dependency tree into the locked runtime.
RUN rm -rf /home/bsb/node_modules
COPY --from=runtime /workspace/node_modules/ node_modules/
COPY services/nodejs/registry/sec-config.yaml services/nodejs/registry/health.mjs services/nodejs/registry/prepare-config.mjs services/nodejs/registry/start.sh ./
ENTRYPOINT ["/bin/sh", "/home/bsb/start.sh"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 CMD ["node","health.mjs"]
EXPOSE 3210 3211
