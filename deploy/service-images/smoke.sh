#!/usr/bin/env bash
# Exercise the shipped entrypoint without credentials, deployment data or external network access.
set -euo pipefail
image=${1:?expected tested image ID}
identity=$(node --input-type=module -e 'import {image} from "./catalog.mjs";console.log(JSON.stringify(image(process.env.SERVICE)))')
docker image inspect "$image" --format '{{json .Config.Labels}}' |
  jq -e --arg sha "$SOURCE" --arg version "$VERSION" '
    .["org.opencontainers.image.source"] == "https://code.bettercorp.dev/BetterCorp/BetterPortal" and
    .["org.opencontainers.image.revision"] == $sha and .["org.opencontainers.image.version"] == $version'
network="bp-image-test-$(openssl rand -hex 8)"
db_mount=()
app="$network-service"
work=$(mktemp -d)
docker network create --internal "$network" >/dev/null
cleanup() {
  docker rm -fv "$app" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null
  if [[ -f "$work/db/postmaster.pid" ]]; then pg_ctl -D "$work/db" -m fast -w stop; fi
  rm -rf "$work"
}
trap cleanup EXIT
if [[ "$SERVICE" == config-manager ]]; then
  # Use an isolated Unix socket on the runner. No public database port or additional image.
  if ! command -v pg_ctl >/dev/null; then
    pg_bin=$(pg_config --bindir)
    export PATH="$pg_bin:$PATH"
  fi
  mkdir -m 755 "$work/socket"
  initdb -D "$work/db" -U postgres --auth-local=trust --auth-host=reject >/dev/null
  pg_ctl -D "$work/db" -l "$work/pg.log" -o "-c listen_addresses='' -k $work/socket" -w start
  db_mount=(--mount "type=bind,src=$work/socket,dst=/dbsock,readonly")
fi
node - "$identity" > "$work/sec-config.yaml" <<'JS'
const {name, plugin, pkg} = JSON.parse(process.argv[2]);
const serviceConfig = {
  'config-manager': {cpIssuer:'http://127.0.0.1:80', cpKeyStorePath:'/data/keys.json',
    storage:{backend:'postgres', connectionString:'postgresql://postgres@localhost:5432/postgres?host=%2Fdbsock'}},
  'auth-default': {userStorePath:'/data/users.json'},
  'auth-authress-io': {groupCachePath:'/data/groups.json'},
  'auth-workos': {workosStatePath:'/data/workos.json'}
};
const config = {host:'127.0.0.1', port:80, betterportal:{bootstrapStatePath:'/data/bootstrap/state.enc'}, ...serviceConfig[name]};
if (name.startsWith('auth-')) Object.assign(config, {issuer:'http://127.0.0.1', keyStorePath:'/data/keys.json'});
console.log(JSON.stringify({default:{
  observable:{'observable-default':{plugin:'observable-default',enabled:true,config:{}}},
  events:{'events-default':{plugin:'events-default',enabled:true}},
  services:{[plugin]:{plugin,package:pkg,enabled:true,config}}
}}));
JS
chmod 644 "$work/sec-config.yaml"
docker create "${db_mount[@]}" --name "$app" --network "$network" --log-driver local --log-opt max-size=1m --log-opt max-file=1 --log-opt compress=false \
  --tmpfs /data:rw,noexec,nosuid,uid=1000,gid=1000,mode=0700 "$image" >/dev/null
docker cp "$work/sec-config.yaml" "$app:/home/bsb/sec-config.yaml"
docker start "$app" >/dev/null
docker exec -i "$app" node --experimental-import-meta-resolve --input-type=module - "$identity" "$VERSION" "${GITHUB_EVENT_NAME:-}" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
const {name, pkg, id, plugin} = JSON.parse(process.argv[2]);
const version = process.argv[3];
const expected = JSON.parse(readFileSync('package.json')).dependencies;
if (process.argv[4] === 'pull_request') {
  for (const dep of Object.keys(expected).filter(key => key.startsWith('@betterportal/'))) {
    assert.equal(expected[dep], 'file:betterportal-' + dep.split('/')[1] + '-' + version + '.tgz');
    expected[dep] = version;
  }
}
assert.equal(expected[pkg], version);
for (const [dep, wanted] of Object.entries(expected)) {
  const root = 'node_modules/' + dep;
  assert.equal(JSON.parse(readFileSync(root + '/package.json')).version, wanted, dep);
  if (dep.startsWith('@bsb/')) {
    const {nodejs} = JSON.parse(readFileSync(root + '/bsb-plugin.json'));
    assert(Array.isArray(nodejs) && nodejs.length, dep + ' plugin list');
    for (const {id} of nodejs) {
      for (const suffix of ['.json', '.plugin.json']) {
        const file = root + '/lib/schemas/' + id + suffix;
        assert.equal(JSON.parse(readFileSync(file)).version, expected['@bsb/base'], file);
      }
    }
  }
}
// npm may install the framework and adapter under the service instead of hoisting them.
const service = pathToFileURL('node_modules/' + pkg + '/package.json').href;
const dependencies = ['@betterportal/framework', '@betterportal/plugin-bsb'];
if (name === 'bootstrap1' || name === 'embedded') dependencies.push('@betterportal/theme-runtime');
const parents = [service, pathToFileURL('node_modules/@bsb/base/package.json').href];
for (const dep of dependencies) {
  const parent = import.meta.resolve(dep + '/package.json', service);
  assert.equal(JSON.parse(readFileSync(new URL(parent))).version, version, dep);
  if (dep !== '@betterportal/theme-runtime') parents.push(parent);
}
// The adapter and service compose schemas. Both must import the same validator as BSB.
for (const parent of parents) {
  assert.equal(import.meta.resolve('anyvali', parent), import.meta.resolve('anyvali'), parent + ' uses a different AnyVali');
}
assert(JSON.parse(readFileSync('node_modules/' + pkg + '/bsb-plugin.json')).nodejs.some(p => p.id === plugin));
if (name === 'docs-site') assert(readdirSync('docs/getting-started').some(f => f.endsWith('.md')));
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
assert.equal(manifest.pluginId, id);
assert.equal(manifest.version, version);
console.log(id, version, 'healthy');
JS
# Read only the entrypoint marker. Never print service logs.
expected_bsb=$(docker exec "$app" node -p "require('./package.json').dependencies['@bsb/base']")
marker=$(docker logs "$app" 2>&1 | grep '^BSB runtime version: ')
test "$marker" = "BSB runtime version: $expected_bsb"
if [[ "$SERVICE" == config-manager ]]; then
  psql -h "$work/socket" -U postgres -Atc 'SELECT count(*) FROM bp_platform_config_migrations' | grep -Ex '[1-9][0-9]*'
fi
docker exec "$app" npm ls --all >/dev/null
