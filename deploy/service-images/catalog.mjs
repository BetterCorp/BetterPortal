import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

// Public runnable workspaces only. Publish names are never supplied by workflow inputs.
export const images = {
  'config-manager': ['services/nodejs/admin/config-manager', 'config-manager', 'config-manager'],
  'auth-default': ['services/nodejs/auth-default', 'auth-default', 'auth.default'],
  'auth-authress-io': ['services/nodejs/auth-authress-io', 'auth-authress-io', 'auth.authress-io'],
  'auth-workos': ['services/nodejs/auth-workos', 'auth-workos', 'auth.workos'],
  bootstrap1: ['themes/nodejs/bootstrap1', 'theme-bootstrap1', 'theme.bootstrap1'],
  embedded: ['themes/nodejs/embedded', 'theme-embedded', 'theme.embedded'],
  'hello-view': ['services/nodejs/examples/hello-view', 'hello-view', 'hello-view'],
  'docs-site': ['services/nodejs/docs-site', 'docs-site', 'docs-site']
};

export function image(name) {
  assert(Object.hasOwn(images, name), 'Unknown or private image');
  const [workspace, suffix, id] = images[name];
  return { name, workspace, pkg: '@betterportal/' + suffix, plugin: 'service-betterportal-' + suffix,
    id: 'org.betterportal.' + id, repository: 'code.bettercorp.dev/bettercorp/betterportal-' + name };
}

export function git(source, path) {
  assert.match(source, /^[0-9a-f]{40}$/);
  return execFileSync('git', ['show', source + ':' + path], {encoding:'utf8'});
}

export function validateWorkspace(target, version, pkg) {
  assert.equal(pkg.name, target.pkg);
  assert.equal(pkg.version, version);
  assert(!pkg.private && pkg.publishConfig?.access === 'public', 'Public npm workspace required');
  assert.equal(pkg.scripts.start, 'bsb-plugin-cli start');
}

// A second SDK copy can pass schema extraction but break composed TypeScript types.
export function validateAnyVali(packages, expected) {
  const root = 'node_modules/anyvali';
  const copies = Object.keys(packages).filter(path => path === root || path.endsWith('/' + root));
  assert.deepEqual(copies, [root], 'Expected one top-level AnyVali installation');
  assert.equal(packages[root].version, expected, 'AnyVali must match the service image pin');
}

export function targets(version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  const [major, minor, patch] = version.split('.').map(Number);
  assert(major > 11 || (major === 11 && (minor > 0 || patch >= 25)), 'Unsupported historical release');
  const names = Object.keys(images);
  return version === '11.0.25' ? names.slice(1) : names;
}

export function copyDocs(source, dir) {
  // Historical tags predate the separate documentation license.
  const paths = execFileSync('git', ['ls-tree', '--full-tree', '-r', '--name-only', source, '--', 'docs'], {encoding:'utf8'});
  for (const path of paths.split('\n')) {
    if (path !== 'docs/LICENSE' && !/^docs\/(admin|building|getting-started|operations|platform|reference|releases)\/[\w.-]+\.md$/.test(path)) continue;
    mkdirSync(join(dir, dirname(path)), {recursive:true});
    writeFileSync(join(dir, path), git(source, path));
  }
}

// These immutable packages still declare preview paths in PluginConfig.
// Keep their last compatible parent, package pins and seed lock together.
export function recipeDirectory(version) {
  return ['11.0.25', '11.1.0'].includes(version) ? 'backfill' : '.';
}
