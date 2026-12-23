import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git, image, targets, validateWorkspace } from './catalog.mjs';

const { SOURCE: source, VERSION: version, SERVICE: name } = process.env;
const dir = process.argv[2];
const target = image(name);
assert(targets(version).includes(name), 'Already published manager');
validateWorkspace(target, version, JSON.parse(git(source, target.workspace + '/package.json')));
mkdirSync(dir, {recursive:false});
const pkg = JSON.parse(readFileSync('package.json'));
pkg.dependencies[target.pkg] = version;
writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
copyFileSync('seed-lock.json', join(dir, 'package-lock.json'));
copyFileSync('Dockerfile', join(dir, 'Dockerfile'));
mkdirSync(join(dir, 'docs'));
if (name === 'docs-site') {
  // Historical tags predate the separate documentation license.
  const paths = execFileSync('git', ['ls-tree', '--full-tree', '-r', '--name-only', source, '--', 'docs'], {encoding:'utf8'});
  for (const path of paths.split('\n')) {
    if (path !== 'docs/LICENSE' && !/^docs\/(admin|building|getting-started|operations|platform|reference|releases)\/[\w.-]+\.md$/.test(path)) continue;
    mkdirSync(join(dir, dirname(path)), {recursive:true});
    writeFileSync(join(dir, path), git(source, path));
  }
}
// Resolve in an empty context, then install exclusively with npm ci in the image.
execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--strict-peer-deps',
  '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'], {cwd:dir, stdio:'inherit'});
const {packages} = JSON.parse(readFileSync(join(dir, 'package-lock.json')));
for (const [path, dep] of Object.entries(packages)) {
  if (!path) continue;
  assert.match(dep.resolved, /^https:\/\/registry\.npmjs\.org\/[\w@./-]+$/);
  assert.match(dep.integrity, /^sha512-[\w+/]+=*$/);
  const fullName = path.split('node_modules/').at(-1);
  if (fullName.startsWith('@bsb/')) {
    assert.equal(dep.version, pkg.dependencies['@bsb/base'], fullName + ' must match the runtime');
    assert.equal(path, 'node_modules/' + fullName, 'Nested BSB dependency: ' + path);
  }
  if (!fullName.startsWith('@betterportal/')) continue;
  assert([target.pkg, '@betterportal/framework', '@betterportal/plugin-bsb', '@betterportal/theme-runtime'].includes(fullName));
  assert.equal(dep.version, version);
  const res = await fetch('https://registry.npmjs.org/' + fullName + '/' + version, {redirect:'error', signal:AbortSignal.timeout(20000)});
  assert.equal(res.status, 200);
  const published = await res.json();
  assert.equal(published.gitHead, source, fullName);
  assert.equal(published.dist.integrity, dep.integrity);
  assert.equal(published.dist.tarball, dep.resolved);
}
