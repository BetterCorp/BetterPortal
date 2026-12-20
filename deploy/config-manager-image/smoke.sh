#!/usr/bin/env bash
# Use the shipped entrypoint and health endpoint with no production configuration.
set -euo pipefail
image=${1:?expected tested image ID}
inventory=${2:?expected signed service inventory}
docker image inspect "$image" --format '{{json .Config.Labels}}' |
  jq -e --arg sha "${SOURCE:?missing verified release SHA}" '
    .["org.opencontainers.image.source"] == "https://code.bettercorp.dev/BetterCorp/BetterPortal" and
    .["org.opencontainers.image.revision"] == $sha and .["org.opencontainers.image.version"] == "11.0.25"'
network="bp-manager-test-$(openssl rand -hex 8)"
db="$network-pg"
app="$network-service"
work=$(mktemp -d)
docker network create --internal "$network" >/dev/null
cleanup() {
  docker rm -fv "$app" "$db" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null
  rm -rf "$work"
}
trap cleanup EXIT
docker run -d --name "$db" --network "$network" --network-alias postgres \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  postgres@sha256:4ef4dbc939d61acea57712655ddb4b4ab27419c913f94cca0cd57cb3ea3c2280 >/dev/null
for i in {1..45}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres
cat > "$work/sec-config.yaml" <<'YAML'
default:
  observable:
    observable-default: {plugin: observable-default, enabled: true, config: {}}
  events:
    events-default: {plugin: events-default, enabled: true}
  services:
    service-betterportal-config-manager:
      plugin: service-betterportal-config-manager
      package: "@betterportal/config-manager"
      enabled: true
      config:
        betterportal: {bootstrapStatePath: /data/bootstrap/state.enc}
        cpIssuer: http://127.0.0.1:80
        cpKeyStorePath: /data/keys.json
        host: 127.0.0.1
        port: 80
        storage:
          backend: postgres
          connectionString: postgresql://postgres@postgres:5432/postgres
YAML
chmod 644 "$work/sec-config.yaml"
docker create --name "$app" --network "$network" --log-driver none \
  --tmpfs /data:rw,noexec,nosuid,uid=1000,gid=1000,mode=0700 "$image" >/dev/null
docker cp "$work/sec-config.yaml" "$app:/home/bsb/sec-config.yaml"
docker start "$app" >/dev/null
docker exec -i "$app" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
const expected = JSON.parse(readFileSync('package.json')).dependencies;
for (const name of ['@betterportal/framework', '@betterportal/plugin-bsb', '@betterportal/config-manager']) {
  expected[name] = '11.0.25';
}
for (const [name, version] of Object.entries(expected)) {
  assert.equal(JSON.parse(readFileSync('node_modules/' + name + '/package.json')).version, version, name);
}
const get = async key => {
  const res = await fetch('http://127.0.0.1/.well-known/bp/' + key, {signal: AbortSignal.timeout(3000), redirect:'error'});
  assert.equal(res.status, 200);
  return res.json();
};
let consecutive = 0;
for (let i = 0; i < 45 && consecutive < 3; i++) {
  await sleep(1000);
  const ok = await get('health').then(data => data.ok === true, () => false);
  consecutive = ok ? consecutive + 1 : 0;
}
assert.equal(consecutive, 3);
const manifest = await get('manifest');
assert.equal(manifest.pluginId, 'org.betterportal.config-manager');
assert.equal(manifest.version, '11.0.25');
console.log('Config Manager 11.0.25 healthy');
JS
docker exec "$db" psql -U postgres -Atc 'SELECT count(*) FROM bp_platform_config_migrations' | grep -Ex '[1-9][0-9]*'
docker exec "$app" npm ls --all >/dev/null

# Only public manifest reads leave the runner. The app and database have no external network.
jq -er '[.[] | select(.name != "config-manager") | .origin] | unique | select(length == 6) | .[]' "$inventory" > "$work/peers"
while read -r origin; do
  curl -fsS --proto '=https' --max-time 20 --retry 2 "$origin/.well-known/bp/manifest" |
    docker exec -i "$app" node --input-type=module -e '
      import { PluginManifestSchema } from "@betterportal/framework";
      import { readFileSync } from "node:fs";
      const m = JSON.parse(readFileSync(0));
      if (m.version !== "11.0.24" || !PluginManifestSchema.safeParse(m).success) process.exit(1);
      console.log("Accepted", m.pluginId, m.version);'
done < "$work/peers"
