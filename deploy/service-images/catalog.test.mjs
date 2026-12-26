import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { git, image, images, recipeDirectory, targets, validateAnyVali, validateWorkspace } from './catalog.mjs';

test('matrix matches signed Easy1 inventory plus the public docs service', () => {
  const sha = '8cf001cb4dd1a77489b0de067574df460fc4c682';
  const services = JSON.parse(git(sha, 'deploy/easy1/services.json'));
  for (const {name, package: pkg} of services) assert.equal(image(name).pkg, pkg);
  assert.deepEqual(Object.keys(images), [...services.map(s => s.name), 'docs-site']);
  for (const name of Object.keys(images)) {
    const target = image(name);
    assert.equal(target.repository, 'code.bettercorp.dev/bettercorp/betterportal-' + name);
    validateWorkspace(target, '11.0.25', JSON.parse(git(sha, target.workspace + '/package.json')));
  }
});

test('reject private, package-only, mismatched and unlisted targets', () => {
  for (const name of ['registry', 'bootstrap2', 'framework', 'theme-runtime', 'constructor', '../example']) {
    assert.throws(() => image(name));
  }
  const target = image('auth-default');
  const pkg = {name:target.pkg, version:'11.0.25', scripts:{start:'bsb-plugin-cli start'}, publishConfig:{access:'public'}};
  for (const patch of [{private:true}, {publishConfig:{}}, {scripts:{}}, {version:'11.0.24'}, {name:'other'}]) {
    assert.throws(() => validateWorkspace(target, '11.0.25', {...pkg, ...patch}));
  }
});

test('existing manager excluded, future releases include it and preview tags fail closed', () => {
  assert.equal(targets('11.0.25').length, 7);
  assert(!targets('11.0.25').includes('config-manager'));
  for (const v of ['11.1.0', '11.1.1', '12.0.0']) assert.equal(targets(v)[0], 'config-manager');
  for (const v of ['11.0.24','11.1.0-beta.1','latest','v11.0.25','11.0.025','11.2.3\n']) assert.throws(() => targets(v));
});

test('release and image workflows never invoke the retired deployment path', () => {
  const workflow = name => readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
  const legacy = workflow('deploy-easy1');
  assert.match(legacy, /^on: workflow_dispatch$/m);
  assert.doesNotMatch(legacy, /workflow_run|contents: write|EASY1_DEPLOY_WEBHOOKS|easy1\.mjs/);
  for (const name of ['publish','publish-python','service-image','service-images']) {
    assert.doesNotMatch(workflow(name), /EASY1_(TOKEN|DEPLOY_WEBHOOKS)|scripts\/deploy\/easy1\.mjs|uses:.*deploy-easy1\.yml/);
  }
  assert.match(workflow('service-images'), /workflows: \[Release\]/);
});

test('AnyVali must resolve once at the exact image version', () => {
  const pin = '2.0.1';
  const root = { 'node_modules/anyvali': { version: pin } };
  validateAnyVali(root, pin);
  assert.throws(() => validateAnyVali({}, pin), /one top-level/);
  assert.throws(() => validateAnyVali(root, '2.0.0'), /image pin/);
  for (const version of [pin, '1.2.0']) {
    const nested = { ...root, 'node_modules/@bsb/base/node_modules/anyvali': { version } };
    assert.throws(() => validateAnyVali(nested, pin), /one top-level/);
  }
});

test('workspace and service image seed share a single AnyVali version', () => {
  const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const pin = read('package.json').dependencies.anyvali;
  for (const path of ['../../package-lock.json', 'seed-lock.json']) {
    validateAnyVali(read(path).packages, pin);
  }
});

test('only legacy backfills use the pre-marker runtime and matched lock', () => {
  for (const version of ['11.0.25', '11.1.0', '12.0.0', '12.1.0']) {
    const dir = recipeDirectory(version);
    const read = file => readFileSync(new URL(dir + '/' + file, import.meta.url), 'utf8');
    const deps = JSON.parse(read('package.json')).dependencies;
    const lock = JSON.parse(read('seed-lock.json')).packages;
    if (version.startsWith('11.')) assert.equal(deps['@bsb/base'], '9.8.0');
    else assert.equal(dir, '.');
    for (const name of Object.keys(deps).filter(key => key.startsWith('@bsb/'))) {
      assert.equal(deps[name], deps['@bsb/base']);
      assert.equal(lock['node_modules/' + name].version, deps[name]);
    }
    assert(read('Dockerfile').startsWith('# Forgejo node-' + deps['@bsb/base'] + ' '));
  }
});
