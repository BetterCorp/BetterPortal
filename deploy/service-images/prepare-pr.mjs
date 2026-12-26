// PRs can exercise an unpublished, mutually dependent set of packages. Release
// images always use prepare.mjs, which requires signed public npm provenance.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyDocs, image, targets, validateAnyVali, validateWorkspace } from './catalog.mjs';

const { VERSION: version, SERVICE: name } = process.env;
assert.equal(process.env.GITHUB_EVENT_NAME, 'pull_request');
assert(!process.env.PUBLISH);
assert(targets(version).includes(name));
const target = image(name);
const dir = process.argv[2];
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const manifest = read('package.json');
const service = read('../../' + target.workspace + '/package.json');
validateWorkspace(target, version, service);
const packs = new Map();
mkdirSync(dir);
mkdirSync(join(dir, 'docs'));
if (name === 'docs-site') copyDocs(process.env.SOURCE, dir);
const workspaces = ['framework/nodejs', 'plugins/nodejs/betterportal-bsb', target.workspace];
if (service.dependencies['@betterportal/theme-runtime']) workspaces.push('themes/nodejs/runtime');
for (const workspace of workspaces) {
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir],
    { cwd: '../../' + workspace, encoding: 'utf8' }));
  assert.equal(pack.version, version);
  assert.match(pack.filename, /^betterportal-[\w.-]+\.tgz$/);
  assert.equal(pack.integrity, 'sha512-' + createHash('sha512').update(readFileSync(join(dir, pack.filename))).digest('base64'));
  manifest.dependencies[pack.name] = 'file:' + pack.filename;
  packs.set(pack.name, pack);
}
const file = join(dir, 'package.json');
const lock = join(dir, 'package-lock.json');
writeFileSync(file, JSON.stringify(manifest));
copyFileSync('seed-lock.json', lock);
execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--strict-peer-deps', '--no-audit', '--no-fund'],
  { cwd: dir, stdio: 'inherit' });
const { packages } = read(lock);
validateAnyVali(packages, manifest.dependencies.anyvali);
for (const [path, dep] of Object.entries(packages)) {
  const id = path.split('node_modules/').at(-1);
  if (id.startsWith('@bsb/')) {
    assert.equal(path, 'node_modules/' + id);
    assert.equal(dep.version, manifest.dependencies['@bsb/base']);
  }
  if (!id.startsWith('@betterportal/')) continue;
  const pack = packs.get(id);
  assert(pack && path === 'node_modules/' + id, path);
  assert.equal(dep.version, version);
  assert.equal(dep.resolved, 'file:' + pack.filename);
  assert.equal(dep.integrity, pack.integrity);
  packs.delete(id);
}
assert.equal(packs.size, 0);
const recipe = readFileSync('Dockerfile', 'utf8');
writeFileSync(join(dir, 'Dockerfile'), recipe.replace('COPY package.json', 'COPY *.tgz ./\nCOPY package.json'));
