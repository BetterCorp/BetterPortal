import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { image, targets } from './catalog.mjs';

const version = process.env.VERSION;
const names = targets(version);
const previous = '11.0.25';
const managerTag = '11.0.25-50677480280-1';
const managerDigest = 'sha256:838b9dca4f009185eeced6478ad337a2e6d1f70ecf05a8c5414106dcfdde2d00';

async function verify(name, tag) {
  const repo = image(name).repository;
  const res = await fetch('https://code.bettercorp.dev/api/v1/packages/bettercorp/container/betterportal-' + name + '/' + tag,
    { redirect:'error', signal:AbortSignal.timeout(15000) });
  assert.equal(res.status, 200, 'Missing prior Forgejo package ' + name);
  const pkg = await res.json();
  assert.equal(pkg.version, tag);
  assert.equal(pkg.repository?.full_name, 'BetterCorp/BetterPortal');
  const bytes = execFileSync('skopeo', ['inspect', '--no-creds', '--raw', 'docker://' + repo + ':' + tag]);
  assert(JSON.parse(bytes).schemaVersion === 2);
  return bytes;
}

if (process.env.PUBLISH === 'true' && [previous, '11.1.0'].includes(version)) {
  const raw = await verify('config-manager', managerTag);
  assert.equal('sha256:' + createHash('sha256').update(raw).digest('hex'), managerDigest);
  if (version === '11.1.0') {
    for (const name of targets(previous)) await verify(name, previous);
  }
}
console.log('services=' + JSON.stringify(names.filter(name => name !== 'config-manager')));
