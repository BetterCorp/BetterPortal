import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium } from "@playwright/test";
import { buildBetterPortalShellRuntimeAsset } from "@betterportal/theme-runtime";
import { authUserContract, authUserRequest, BetterPortalConfigSchema, createBetterPortalApp, uuidv7 } from "@betterportal/framework";
import { createPreviewGroup, provisionPreviewDeployment, reconcilePreviewService } from "../src/plugins/service-betterportal-config-manager/previewEnvironments.js";
import { buildPreviewConnections, PreviewConnectionsSchema, connectionActions } from "../src/plugins/service-betterportal-config-manager/previewConnections.js";
import { handleGet, handlePost, handleDelete } from "../src/plugins/service-betterportal-config-manager/previewConnections.js";
import { handleGet as handleList } from "../src/plugins/service-betterportal-config-manager/previewEnvironmentManagement.js";
import { registerAdminApiRoutes } from "../src/plugins/service-betterportal-config-manager/adminApi.js";
import { registry } from "../src/plugins/service-betterportal-config-manager/.bp-generated/registry.js";
import * as readRoute from "../src/plugins/service-betterportal-config-manager/bp-routes/preview-connections/GET.js";
import { reconcilePreviewConnectionRoutes } from "../src/plugins/service-betterportal-config-manager/previewConnectionRoutes.js";
import { reconcileCachedServiceRoutes, getCachedManifestForService, deriveRolePermissions, type CachedManifest } from "../src/plugins/service-betterportal-config-manager/syncApi.js";
import { auth as readAuth } from "../src/plugins/service-betterportal-config-manager/bp-routes/preview-connections/GET.js";
import { auth as approveAuth } from "../src/plugins/service-betterportal-config-manager/bp-routes/preview-connections/POST.js";
import { auth as revokeAuth } from "../src/plugins/service-betterportal-config-manager/bp-routes/preview-connections/DELETE.js";
import { setConfigManagerRouteContext } from "../src/plugins/service-betterportal-config-manager/routeContext.js";
import { approveM2MConnections, buildM2MConnectionModel, reconcilePreviewConnections, revokeM2MConnection } from "../src/plugins/service-betterportal-config-manager/m2mConnections.js";
import { render } from "../src/plugins/service-betterportal-config-manager/bp-routes/preview-connections/_renderer.bootstrap5/panel.GET.js";
import { render as renderList } from "../src/plugins/service-betterportal-config-manager/bp-routes/preview-environments/_renderer.bootstrap5/GET.js";
const renderContext = { route: (input: { path?: string; query?: Record<string, string>; component?: string }) => {
  const target = new URL(input.path ?? '/', 'https://config.test');
  for (const [key, value] of Object.entries(input.query ?? {})) target.searchParams.set(key, value);
  if (input.component) target.searchParams.set('_c', input.component);
  return { absoluteViewPath: target.toString() };
} } as never;

function fixture() {
  const tenantId = uuidv7(), appId = uuidv7();
  const services = ['auth', 'workbench'].map(name => ({
    id: uuidv7(), serviceId: 'org.example.' + name, hostname: `https://${name}.source.example`,
    title: name, apiKeyHash: 'DO-NOT-EXPOSE', createdAt: new Date().toISOString()
  }));
  const config = BetterPortalConfigSchema.parse({
    tenants: [{ id: tenantId, slug: 'source', title: 'Source', branding: {}, services }],
    apps: [{ id: appId, tenantId, slug: 'source', title: 'Source', hostnames: ['source.example'],
      themeConfig: { mode: 'system', bootstrap: {}, light: {}, dark: {} } }]
  });
  const { group } = createPreviewGroup(config, { name: 'Previews', sourceTenantId: tenantId, sourceAppId: appId, expiresInDays: 7 });
  const deployments = ['staging', 'other'].map(key => provisionPreviewDeployment(config, group.id, {
    key, hostname: key + '.example', services: services.map(service => ({
      serviceId: service.serviceId, url: `https://${key}-${service.title}.example`
    }))
  }, 'https://config.example').deployment);
  for (const deployment of deployments) {
    for (const service of deployment.services) {
      config.manifestCache.push({
        serviceId: service.instanceId, manifestVersion: '1', fetchedAt: new Date().toISOString(), viewIndex: {},
        m2mRequests: service.serviceId.endsWith('workbench') ? [{
          id: 'apps.access', title: 'Check Apps access', contractId: 'auth.apps.access', version: '1',
          methods: ['POST'], permissions: ['read'], mode: 'service'
        }] : [],
        apiContracts: service.serviceId.endsWith('auth') ? [{
          id: 'auth.apps.access', title: 'Apps access', version: '1', viewId: 'auth.apps.access',
          methods: ['POST'], permissions: ['read'], capabilities: [], modes: ['service']
        }] : []
      } as never);
    }
  }
  return { config, deployments, sourceAppId: appId };
}

test('unchanged-origin provisioning approves only compatible deployment-local connections', () => {
  const { config, deployments, sourceAppId } = fixture();
  const selected = deployments[0];
  const refresh = () => provisionPreviewDeployment(config, selected.groupId, {
    key: selected.key, hostname: selected.hostname,
    services: selected.services.map(service => ({ serviceId: service.serviceId, url: service.url }))
  }, 'https://config.example');
  refresh();
  const binding = config.m2m.bindings[0];
  assert.equal(config.m2m.bindings.length, 1);
  assert.equal(binding.appId, selected.appId);
  assert.equal(binding.tenantId, selected.tenantId);
  assert.equal(binding.sourceServiceId, selected.services.find(s => s.serviceId.endsWith('workbench'))!.instanceId);
  assert.equal(binding.targetServiceId, selected.services.find(s => s.serviceId.endsWith('auth'))!.instanceId);
  assert.deepEqual(config.m2m.grants.map(grant => [grant.methods, grant.permissions]), [[['POST'], ['read']]]);
  const approved = JSON.stringify(config.m2m);
  refresh();
  assert.equal(JSON.stringify(config.m2m), approved, 'Refresh preserves existing approval identities');
  assert.equal(buildPreviewConnections(config, deployments[1].id)!.connections[0].status, 'pending');
  assert.ok(!config.m2m.bindings.some(row => row.appId === sourceAppId));
});

test('manifest synchronization approves a request when its deployment-local target becomes available', () => {
  const { config, deployments } = fixture();
  const selected = deployments[0];
  const source = config.manifestCache.find(row => row.serviceId === selected.services.find(s => s.serviceId.endsWith('workbench'))!.instanceId)!;
  const target = config.manifestCache.find(row => row.serviceId === selected.services.find(s => s.serviceId.endsWith('auth'))!.instanceId)!;
  const contracts = target.apiContracts;
  target.apiContracts = [];
  reconcilePreviewService(config, source.serviceId, source);
  assert.equal(config.m2m.bindings.length, 0);
  const missing = buildPreviewConnections(config, selected.id)!.connections[0];
  assert.equal(missing.status, 'unavailable');
  assert.match(missing.message, /No compatible provider/);
  target.apiContracts = contracts;
  assert.equal(reconcilePreviewService(config, target.serviceId, target), true);
  assert.equal(buildPreviewConnections(config, selected.id)!.connections[0].status, 'connected');
  assert.equal(buildPreviewConnections(config, deployments[1].id)!.connections[0].status, 'pending');
});

test('preview approval requires a unique request ID per source before validating descriptors', () => {
  for (const change of [{}, { contractId: 'other' }, { title: '' }]) {
    const { config, deployments: [selected, other] } = fixture();
    const id = selected.services.find(service => service.serviceId.endsWith('workbench'))!.instanceId;
    const source = config.manifestCache.find(row => row.serviceId === id)!;
    const [request] = source.m2mRequests;
    const independent = { ...request, id: 'apps.second' };
    source.m2mRequests = [request, { ...request, ...change }, independent];
    const selection = { sourceServiceId: id, requestId: request.id };
    assert.deepEqual(buildM2MConnectionModel(config, selected.appId).map(row => row.requestId), [independent.id]);
    assert.throws(() => approveM2MConnections(config, selected.appId, [selection]), /M2M request not found/);
    assert.equal(config.m2m.bindings.length, 0);
    assert.equal(reconcilePreviewConnections(config, selected.id), true);
    assert.deepEqual(config.m2m.bindings.map(row => row.requestId), [independent.id]);
    assert.equal(config.m2m.grants.length, 1);
    assert.equal(reconcilePreviewConnections(config, selected.id), false);
    assert.equal(buildPreviewConnections(config, other.id)!.connections[0].status, 'pending');

    source.m2mRequests = [independent, request];
    assert.equal(reconcilePreviewConnections(config, selected.id), true);
    assert.equal(config.m2m.bindings.length, 2);
    assert.equal(config.m2m.grants.length, 2);
  }
});

test('duplicate preview requests leave a stored binding stale and revocable', () => {
  const { config, deployments: [selected] } = fixture();
  assert.equal(reconcilePreviewConnections(config, selected.id), true);
  const [binding] = config.m2m.bindings;
  const source = config.manifestCache.find(row => row.serviceId === binding.sourceServiceId)!;
  source.m2mRequests.push({ ...source.m2mRequests[0] });
  const [stale] = buildM2MConnectionModel(config, selected.appId);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.bindingId, binding.id);
  assert.equal(reconcilePreviewConnections(config, selected.id), false);
  assert.equal(revokeM2MConnection(config, selected.appId, binding.id), true);
  source.m2mRequests.pop();
  assert.equal(reconcilePreviewConnections(config, selected.id), false);
  assert.equal(config.m2m.grants.length, 0);
  assert.equal(buildPreviewConnections(config, selected.id)!.connections[0].status, 'revoked');
});

test('preview connections require the unique disposable app and tenant created for the deployment', () => {
  for (const mismatch of ['app slug', 'tenant slug', 'hostname', 'extra hostname', 'duplicate deployment', 'missing tenant']) {
    const { config, deployments: [deployment] } = fixture();
    const app = config.apps.find(row => row.id === deployment.appId)!;
    const tenant = config.tenants.find(row => row.id === deployment.tenantId)!;
    if (mismatch === 'app slug') app.slug = 'preview-' + uuidv7();
    if (mismatch === 'tenant slug') tenant.slug = 'preview-' + uuidv7();
    if (mismatch === 'hostname') deployment.hostname = 'different.example';
    if (mismatch === 'extra hostname') app.hostnames.push('alias.example');
    if (mismatch === 'duplicate deployment') config.previewEnvironmentDeployments.push({ ...deployment, id: uuidv7() });
    if (mismatch === 'missing tenant') config.tenants = config.tenants.filter(row => row !== tenant);
    const before = structuredClone(config);
    assert.equal(buildPreviewConnections(config, deployment.id), undefined, mismatch);
    assert.equal(reconcilePreviewConnections(config, deployment.id), false, mismatch);
    assert.deepEqual(config, before, mismatch);
  }
});

test('a deployment reference alone does not change ordinary manual approval or revocation', () => {
  const { config, deployments: [deployment], sourceAppId } = fixture();
  const app = config.apps.find(row => row.id === sourceAppId)!;
  const tenant = config.tenants.find(row => row.id === app.tenantId)!;
  for (const member of deployment.services) {
    const service = tenant.services.find(row => row.serviceId === member.serviceId)!;
    const manifest = config.manifestCache.find(row => row.serviceId === member.instanceId)!;
    config.manifestCache.push({ ...manifest, serviceId: service.id });
    member.instanceId = service.id;
  }
  Object.assign(deployment, { appId: app.id, tenantId: tenant.id, hostname: app.hostnames[0] });
  const revision = deployment.connectionRevision;
  assert.equal(reconcilePreviewConnections(config, deployment.id), false);
  assert.equal(buildPreviewConnections(config, deployment.id), undefined);
  const [request] = buildM2MConnectionModel(config, app.id, new Map());
  assert.equal(request.status, 'pending');
  const [binding] = approveM2MConnections(config, app.id, [request], new Map()).created;
  assert.equal(config.m2m.grants.length, 1);
  assert.equal(revokeM2MConnection(config, app.id, binding), true);
  assert.equal(config.m2m.bindings.length, 0);
  assert.equal(config.m2m.grants.length, 0);
  assert.equal(deployment.connectionRevision, revision);
});

test('automatic preview approval preserves explicit revocation across refresh and serialization', () => {
  const { config, deployments } = fixture();
  const selected = deployments[0];
  const source = config.manifestCache.find(row => row.serviceId === selected.services.find(s => s.serviceId.endsWith('workbench'))!.instanceId)!;
  const request = buildPreviewConnections(config, selected.id)!.connections[0];
  const bindingId = approveM2MConnections(config, selected.appId, [request]).created[0];
  assert.equal(revokeM2MConnection(config, selected.appId, bindingId), true);
  assert.equal(revokeM2MConnection(config, selected.appId, bindingId), false, 'Repeated revocation is a no-op');
  const restored = BetterPortalConfigSchema.parse(JSON.parse(JSON.stringify(config)));
  reconcilePreviewService(restored, source.serviceId, source);
  assert.equal(restored.m2m.bindings.find(row => row.id === bindingId)?.enabled, false);
  assert.equal(restored.m2m.grants.length, 0);
  const revoked = PreviewConnectionsSchema.parse(buildPreviewConnections(restored, selected.id));
  assert.equal(revoked.connections[0].status, 'revoked');
  assert.match(revoked.connections[0].message, /Explicitly revoked/);
  const html = String(render({ connections: revoked, actions: { approve: true, revoke: true } } as never, renderContext));
  assert.match(html, />revoked</);
  assert.doesNotMatch(html, /pending|Waiting for reconciliation|hx-post|hx-delete/);
  assert.equal(approveM2MConnections(restored, selected.appId, [request]).created.length, 1,
    'An operator can explicitly reconnect a revoked request');
  assert.equal(buildPreviewConnections(restored, selected.id)!.connections[0].status, 'connected');
});

test('automatic preview approval waits for the target instance manifest rather than a plugin fallback', () => {
  const { config, deployments } = fixture();
  const selected = deployments[0];
  const targetId = selected.services.find(s => s.serviceId.endsWith('auth'))!.instanceId;
  const target = config.manifestCache.find(row => row.serviceId === targetId)!;
  config.manifestCache = config.manifestCache.filter(row => row !== target);
  config.manifestCache.push({ ...target, serviceId: 'org.example.auth' });
  const source = config.manifestCache.find(row => row.serviceId === selected.services.find(s => s.serviceId.endsWith('workbench'))!.instanceId)!;
  reconcilePreviewService(config, source.serviceId, source);
  assert.equal(config.m2m.bindings.length, 0);
  const waiting = buildPreviewConnections(config, selected.id)!.connections[0];
  assert.equal(waiting.status, 'unavailable');
  assert.deepEqual(waiting.candidates, []);
  config.manifestCache.push(target);
  reconcilePreviewService(config, target.serviceId, target);
  assert.equal(buildPreviewConnections(config, selected.id)!.connections[0].status, 'connected');
});

test('only synced deployment members participate in preview diagnostics and approval', () => {
  const { config, deployments, sourceAppId } = fixture();
  const selected = deployments[0];
  const tenant = config.tenants.find(t => t.id === selected.tenantId)!;
  const ordinary = config.tenants.find(t => t.id === config.apps.find(a => a.id === sourceAppId)!.tenantId)!;
  const target = tenant.services.find(service => service.serviceId === 'org.example.auth')!;
  const provider = config.manifestCache.find(row => row.serviceId === target.id)!;
  const caller = config.manifestCache.find(row => row.serviceId === tenant.services.find(s => s.serviceId === 'org.example.workbench')!.id)!;
  const platform = { ...target, id: uuidv7(), title: 'Platform', serviceId: 'org.example.platform', hostname: 'https://platform.example' };
  const shared = { ...platform, id: uuidv7(), serviceId: 'org.example.shared', baseUrl: 'https://shared.example' };
  const extra = { ...target, id: uuidv7(), serviceId: 'org.example.extra', hostname: 'https://extra.example' };
  tenant.services.push(extra);
  config.platformServices.push(platform);
  config.sharedServiceCatalog.push({ ...shared, supportedDeploymentModes: [], owner: 'bp', tags: [] });
  for (const owner of [tenant, ordinary]) {
    owner.activatedPlatformServices.push(platform.id);
    config.sharedServiceActivations.push({ id: uuidv7(), tenantId: owner.id, sharedServiceId: shared.id,
      enabled: true, activatedAt: new Date().toISOString() });
  }
  for (const serviceId of [platform.id, shared.id, extra.id]) config.manifestCache.push({ ...provider, serviceId });
  config.manifestCache.push({ ...caller, serviceId: 'org.example.workbench' });
  const preview = () => buildPreviewConnections(config, selected.id)!.connections;
  assert.deepEqual(preview().map(row => row.candidates.map(c => c.targetServiceId)), [[target.id]]);
  const normal = buildM2MConnectionModel(config, sourceAppId, new Map())[0];
  assert.equal(normal.status, 'choice');
  assert.deepEqual(normal.candidates.map(c => c.targetServiceId), [platform.id, config.sharedServiceActivations[1].id]);
  config.manifestCache = config.manifestCache.filter(row => row !== caller);
  assert.deepEqual(preview(), [], 'A plugin manifest cannot substitute for the calling instance');
  config.manifestCache.push(caller);
  target.enabled = false;
  assert.equal(preview()[0].status, 'unavailable');
  target.enabled = true;
  reconcilePreviewService(config, caller.serviceId, caller);
  assert.equal(preview()[0].status, 'connected');
  assert.deepEqual(config.m2m.bindings.map(row => row.targetServiceId), [target.id]);
});

test('preview user checks connect only to the configured auth instance in service mode', () => {
  const { config, deployments } = fixture();
  const deployment = deployments[0];
  const app = config.apps.find(row => row.id === deployment.appId)!;
  const manifest = (name: string) => config.manifestCache.find(row =>
    row.serviceId === deployment.services.find(service => service.serviceId === 'org.example.' + name)!.instanceId)!;
  const source = manifest('workbench'), target = manifest('auth');
  const request = authUserRequest('check');
  source.m2mRequests = [request];
  target.apiContracts = [{ ...authUserContract('check'), viewId: request.id, methods: ['POST'], modes: ['service', 'delegated'] }];
  assert.equal(reconcilePreviewConnections(config, deployment.id), false, 'An unconfigured provider is ineligible');
  app.auth = { serviceId: target.serviceId, expectedIssuer: 'https://auth.example', expectedAudience: 'app',
    jwksUri: 'https://auth.example/jwks', roles: [] };
  source.m2mRequests = [{ ...request, mode: 'delegated' }];
  assert.equal(reconcilePreviewConnections(config, deployment.id), false);
  assert.equal(config.m2m.grants.length, 0);
  source.m2mRequests = [request];
  assert.equal(reconcilePreviewConnections(config, deployment.id), true);
  assert.deepEqual(config.m2m.bindings.map(row => [row.appId, row.targetServiceId, row.mode]),
    [[app.id, target.serviceId, 'service']]);
  assert.deepEqual(app.auth.roles, []);
});

test('automatic preview approval leaves ambiguous and incompatible contracts unbound', () => {
  const { config, deployments } = fixture();
  const selected = deployments[0];
  const tenant = config.tenants.find(row => row.id === selected.tenantId)!;
  const auth = tenant.services.find(row => row.serviceId.endsWith('auth'))!;
  const extra = { ...auth, id: uuidv7(), serviceId: 'org.example.second-auth', hostname: 'https://second-auth.example' };
  tenant.services.push(extra);
  selected.services.push({ serviceId: extra.serviceId, instanceId: extra.id, url: extra.hostname });
  const target = config.manifestCache.find(row => row.serviceId === auth.id)!;
  const extraManifest = { ...structuredClone(target), serviceId: extra.id };
  config.manifestCache.push(extraManifest);
  const source = config.manifestCache.find(row => row.serviceId === selected.services.find(s => s.serviceId.endsWith('workbench'))!.instanceId)!;
  reconcilePreviewService(config, source.serviceId, source);
  const ambiguous = buildPreviewConnections(config, selected.id)!.connections[0];
  assert.equal(ambiguous.status, 'choice');
  assert.match(ambiguous.message, /Multiple compatible providers/);
  assert.equal(config.m2m.bindings.length, 0);
  extraManifest.apiContracts = [];
  const original = structuredClone(source.m2mRequests!);
  for (const mismatch of [{ version: '2' }, { mode: 'delegated' }, { methods: ['GET'] },
    { permissions: ['create'] }, { requiredCapabilities: ['unsupported-capability'] }]) {
    source.m2mRequests = [{ ...original[0], ...mismatch }] as never;
    reconcilePreviewService(config, source.serviceId, source);
    assert.equal(config.m2m.bindings.length, 0, JSON.stringify(mismatch));
  }
  source.m2mRequests = original;
  reconcilePreviewService(config, source.serviceId, source);
  assert.equal(buildPreviewConnections(config, selected.id)!.connections[0].status, 'connected');
});

test('preview connections select only that deployment and never approve access on read', () => {
  const { config, deployments, sourceAppId } = fixture();
  const before = JSON.stringify(config);
  const selected = PreviewConnectionsSchema.parse(buildPreviewConnections(config, deployments[0].id));
  assert.equal(selected.appId, deployments[0].appId);
  assert.notEqual(selected.appId, sourceAppId);
  assert.equal(selected.connections.length, 1);
  const connection = selected.connections[0];
  assert.equal(connection.status, 'pending');
  assert.equal(connection.sourceServiceId, deployments[0].services.find(s => s.serviceId.endsWith('workbench'))!.instanceId);
  assert.deepEqual(connection.candidates.map(c => c.targetServiceId),
    [deployments[0].services.find(s => s.serviceId.endsWith('auth'))!.instanceId]);
  const html = String(render({ connections: selected, actions: { approve: true, revoke: true } } as never, renderContext));
  assert.match(html, /Waiting for reconciliation/);
  assert.doesNotMatch(html, /hx-post|Ready for approval/);
  assert.ok(!html.includes("/.well-known/bp/admin/apps/"));
  assert.doesNotMatch(html + JSON.stringify(selected), /DO-NOT-EXPOSE|apiKeyHash|credentialReplay/);
  assert.ok(!html.includes(deployments[1].appId));
  assert.equal(JSON.stringify(config), before);
});

test('preview connection status uses the ordinary approval and revocation model', () => {
  const { config, deployments } = fixture();
  const deployment = deployments[0];
  const pending = buildPreviewConnections(config, deployment.id)!.connections[0];
  approveM2MConnections(config, deployment.appId, [{ sourceServiceId: pending.sourceServiceId, requestId: pending.requestId }]);
  const connected = buildPreviewConnections(config, deployment.id)!.connections[0];
  assert.equal(connected.status, 'connected');
  assert.ok(connected.bindingId);
  assert.equal(buildPreviewConnections(config, deployments[1].id)!.connections[0].status, 'pending');
});

test('preview connections fail closed for missing deployments and mismatched app ownership', () => {
  const { config, deployments } = fixture();
  assert.equal(buildPreviewConnections(config, 'missing'), undefined);
  config.apps.find(app => app.id === deployments[0].appId)!.tenantId = deployments[1].tenantId;
  assert.equal(buildPreviewConnections(config, deployments[0].id), undefined);
  assert.match(String(render({} as never, renderContext)), /not found/);
});

test('connections view loads the selected clone instead of the default admin page', async () => {
  const { config, deployments } = fixture();
  setConfigManagerRouteContext({ storage: { loadConfig: async () => config }, serviceBaseUrl: 'https://config.example' } as never);
  const app = createBetterPortalApp();
  app.get('/preview', event => handleGet({ rawEvent: event, query: Object.fromEntries(event.url.searchParams) } as never));
  const query = '?deploymentId=' + deployments[0].id;
  const selected = await (await app.fetch(new Request('https://config.example/preview' + query))).json();
  assert.ok(selected.connections, 'The selected preview must have its own connections context');
  assert.equal(selected.connections.appId, deployments[0].appId);
  assert.equal(selected.groups, undefined);
  assert.equal(selected.sourceApps, undefined);
  const missing = await (await app.fetch(new Request('https://config.example/preview?deploymentId=' + uuidv7()))).json();
  assert.equal(missing.connections, undefined);
  assert.match(missing.error, /not found/);
  assert.equal(missing.groups, undefined);
});

test('Connections shows a synced deployment without an approval click', { timeout: 30000 }, async (t) => {
  const { config, deployments, sourceAppId } = fixture();
  const target = deployments[0].services.find(service => service.serviceId.endsWith('auth'))!;
  const manifest = config.manifestCache.find(row => row.serviceId === target.instanceId)!;
  reconcilePreviewService(config, target.instanceId, manifest);
  assert.equal(config.m2m.bindings[0].targetServiceId, target.instanceId);
  setConfigManagerRouteContext({ storage: { loadConfig: async () => config, saveConfig: async () => {} }, serviceBaseUrl: 'https://config.test' } as never);
  const owner = uuidv7(), management = config.apps.find(app => app.id === sourceAppId)!;
  config.configManagement = { ...config.configManagement, adminTenantId: management.tenantId, managementAppId: management.id };
  const actionContext = {
    serviceId: owner,
    user: { tenantId: management.tenantId, appId: management.id, roles: ['*'] },
    tenant: { services: [{ id: owner, serviceId: 'org.betterportal.config-manager', enabled: true }] },
    app: { ...management, routes: ['view', 'approve', 'revoke'].map((action, index) => ({ enabled: true, serviceId: owner,
      viewId: 'preview-connections.index', operations: ['admin.preview-connections.' + action],
      resolvedAuth: [{ method: ['GET', 'POST', 'DELETE'][index], operationId: 'admin.preview-connections.' + action,
        auth: [readAuth, approveAuth, revokeAuth][index] }] })) }
  };
  const api = createBetterPortalApp();
  api.get('/preview', event => handleList({ rawEvent: event, query: Object.fromEntries(event.url.searchParams) } as never));
  api.get('/preview-connections', event => handleGet({ ...actionContext, rawEvent: event, query: Object.fromEntries(event.url.searchParams) } as never));
  const data = await (await api.fetch(new Request('https://config.test/preview'))).json();
  const runtime = await buildBetterPortalShellRuntimeAsset({});
  const require = createRequire(import.meta.url);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const cors = { 'access-control-allow-origin': 'https://app.test',
    'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': '*' };
  let reads = 0, approvals = 0, delayFirst = false;
  let releaseFirst!: () => void, markFirstQueued!: () => void, markFirstDone!: () => void;
  const firstReleased = new Promise<void>(resolve => { releaseFirst = resolve; });
  const firstQueued = new Promise<void>(resolve => { markFirstQueued = resolve; });
  const firstDone = new Promise<void>(resolve => { markFirstDone = resolve; });
  await page.route(/https:\/\/(config|app)\.test\//, async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (request.method() === 'POST') {
      approvals++;
      return route.abort();
    }
    if (url.pathname === '/preview-connections') {
      assert.ok(deployments.some(deployment => deployment.id === url.searchParams.get('deploymentId')));
      reads++;
      const selected = await (await api.fetch(new Request('https://config.test/preview-connections' + url.search))).json();
      if (delayFirst && url.searchParams.get('deploymentId') === deployments[0].id) {
        markFirstQueued(); await firstReleased;
        await route.fulfill({ contentType: 'text/html', headers: cors, body: String(render(selected, renderContext)) });
        markFirstDone(); return;
      }
      return route.fulfill({ contentType: 'text/html', headers: cors, body: String(render(selected, renderContext)) });
    }
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head>
      <meta name="htmx-config" content='{"mode":"cors","extensions":"bp-shell, sse"}'>
      <style>${readFileSync(require.resolve('bootstrap/dist/css/bootstrap.min.css'), 'utf8')}</style></head><body>
      <div data-bp-shell-root data-bp-menu-health="false" data-bp-services='{"config":"https://config.test"}'>
      <main id="bp-main" data-bp-service="config">${renderList(data, renderContext)}</main></div>
      <script>${readFileSync(require.resolve('bootstrap/dist/js/bootstrap.bundle.min.js'), 'utf8')}</script>
      <script>${runtime.body}</script></body></html>` });
  });
  await page.goto('https://app.test/preview-environments');
  assert.equal(reads, 0);
  await page.getByRole('row').filter({ hasText: 'staging.example' }).getByRole('button', { name: 'Connections', exact: true }).click();
  await page.waitForSelector('#bp-preview-connections.show [data-bp-preview-deployment]');
  assert.equal(reads, 1);
  assert.equal(approvals, 0);
  const drawer = page.locator('#bp-preview-connections-body');
  await drawer.getByText('connected', { exact: true }).waitFor();
  assert.equal(await drawer.locator('[hx-post]').count(), 0);
  assert.equal(page.url(), 'https://app.test/preview-environments');
  assert.equal(await page.getByRole('button', { name: 'Connections', exact: true }).count(), 2);
  assert.equal(buildPreviewConnections(config, deployments[1].id)!.connections[0].status, 'pending');
  await page.locator('#bp-preview-connections .btn-close').click();
  await page.waitForSelector('#bp-preview-connections.show', { state: 'hidden' });
  revokeM2MConnection(config, deployments[0].appId, config.m2m.bindings[0].id);
  reconcilePreviewService(config, target.instanceId, manifest);
  await page.getByRole('row').filter({ hasText: 'staging.example' }).getByRole('button', { name: 'Connections', exact: true }).click();
  await drawer.getByText('revoked', { exact: true }).waitFor();
  assert.equal(await drawer.locator('[hx-post], [hx-delete]').count(), 0);
  assert.equal(config.m2m.grants.length, 0);
  await page.locator('#bp-preview-connections .btn-close').click();
  await page.waitForSelector('#bp-preview-connections.show', { state: 'hidden' });
  delayFirst = true;
  await page.getByRole('row').filter({ hasText: 'staging.example' }).getByRole('button', { name: 'Connections', exact: true }).click();
  await firstQueued;
  await page.locator('#bp-preview-connections .btn-close').click();
  await page.waitForSelector('#bp-preview-connections.show', { state: 'hidden' });
  await page.getByRole('row').filter({ hasText: 'other.example' }).getByRole('button', { name: 'Connections', exact: true }).click();
  await page.waitForSelector(`[data-bp-preview-deployment="${deployments[1].id}"]`);
  releaseFirst(); await firstDone;
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('#bp-preview-connections-body [data-bp-preview-deployment]').getAttribute('data-bp-preview-deployment'), deployments[1].id);
  assert.match(await drawer.innerText(), /Waiting for reconciliation/);
  assert.equal(await drawer.locator('[hx-post]').count(), 0);
  assert.equal(approvals, 0);
  assert.deepEqual(errors, []);
});


test('native preview mutations retain deployment ownership and never write failed selections', async () => {
  const { config, deployments } = fixture();
  let saves = 0;
  setConfigManagerRouteContext({ storage: { loadConfig: async () => config, saveConfig: async () => { saves++; } }, serviceBaseUrl: 'https://config.test' } as never);
  const selected = deployments[0], other = deployments[1];
  const pending = buildPreviewConnections(config, selected.id)!.connections[0];
  const input = { deploymentId: selected.id, sourceServiceId: pending.sourceServiceId, requestId: pending.requestId };
  const foreign = buildPreviewConnections(config, other.id)!.connections[0];
  assert.ok((await handlePost({ request: { ...input, targetServiceId: foreign.candidates[0].targetServiceId } } as never)).error);
  assert.equal(saves, 0);
  assert.equal(config.m2m.bindings.length, 0);
  assert.ok((await handlePost({ request: { ...input, deploymentId: uuidv7() } } as never)).error);
  assert.equal(saves, 0);
  const approved = await handlePost({ request: input } as never);
  assert.equal(approved.connections!.connections[0].status, 'connected');
  assert.equal(saves, 1);
  await handlePost({ request: input } as never);
  assert.equal(saves, 1, 'Idempotent approval does not save');
  const bindingId = approved.connections!.connections[0].bindingId!;
  assert.ok((await handleDelete({ query: { deploymentId: other.id, bindingId } } as never)).error);
  assert.equal(saves, 1);
  const revoked = await handleDelete({ query: { deploymentId: selected.id, bindingId } } as never);
  assert.equal(revoked.connections!.connections[0].status, 'revoked');
  assert.equal(saves, 2);
  assert.equal(config.m2m.bindings.length, 1);
  assert.equal(config.m2m.bindings[0].enabled, false, 'A disabled preview binding prevents automatic reconnection');
  assert.equal(config.m2m.grants.length, 0);
});

test('native connection routes require both preview and service permissions', () => {
  for (const [auth, preview, service] of [[readAuth, 'read', 'read'], [approveAuth, 'update', 'create'], [revokeAuth, 'update', 'delete']] as const) {
    assert.equal(auth.required, true);
    assert.deepEqual(auth.permissions, [
      { serviceId: 'org.betterportal.config-manager', viewId: 'preview-environments.index', permissions: [preview] },
      { serviceId: 'org.betterportal.config-manager', viewId: 'services.index', permissions: [service] }
    ]);
  }
});

test('ordinary admin API continues to reject preview apps for every connection method', async () => {
  const { config, deployments } = fixture();
  const app = createBetterPortalApp();
  let saves = 0;
  registerAdminApiRoutes(app, { loadConfig: async () => config, saveConfig: async () => { saves++; } } as never, {} as never);
  for (const method of ['GET', 'POST', 'DELETE']) {
    const path = `/.well-known/bp/admin/apps/${deployments[0].appId}/m2m/connections` + (method === 'DELETE' ? '/' + uuidv7() : '');
    const response = await app.fetch(new Request('https://config.test' + path, { method }));
    assert.equal(response.status, 404);
    assert.match((await response.json()).error, /Preview resources are managed through Preview Environments/);
  }
  assert.equal(saves, 0);
});


test('owner sync mounts preview controls without elevating readers or auto-approving requests', () => {
  const { config, sourceAppId, deployments } = fixture();
  const app = config.apps.find(candidate => candidate.id === sourceAppId)!;
  config.configManagement = { ...config.configManagement, adminTenantId: app.tenantId, managementAppId: app.id };
  const instance = uuidv7();
  app.routes.push({ id: uuidv7(), kind: 'page', path: '/previews', serviceId: instance,
    viewId: 'preview-environments.index', enabled: true, operations: ['admin.preview-environments.view'] });
  const methods = ['GET', 'POST', 'DELETE'] as const;
  const ids = ['view', 'approve', 'revoke'];
  const policies = [readAuth, approveAuth, revokeAuth];
  const manifest = { serviceId: 'org.betterportal.config-manager', viewIndex: {
    'preview-connections.index': { viewId: 'preview-connections.index', path: '/preview-connections', pathVariants: [],
      operations: methods.map((method, index) => ({ method, operationId: 'admin.preview-connections.' + ids[index],
        title: ids[index], auth: policies[index], authRequired: true, permissions: policies[index].permissions,
        dependencies: index === 0 ? ('dependencies' in readRoute ? readRoute.dependencies : []) : [], renderModes: ['component'] })) }
  } } as CachedManifest;
  const roleAuth = { serviceId: instance, expectedIssuer: 'https://auth.example', expectedAudience: 'app', jwksUri: 'https://auth.example/jwks', roles: [{ id: 'reader', title: 'Reader', permissions: [
    { serviceId: instance, viewId: 'preview-connections.index', permissions: ['read' as const] },
    { serviceId: instance, viewId: 'preview-environments.index', permissions: ['read' as const] },
    { serviceId: instance, viewId: 'services.index', permissions: ['read' as const] }
  ] }] };
  const before = structuredClone(roleAuth);
  reconcilePreviewConnectionRoutes(config, app, () => manifest);
  assert.equal(app.routes.filter(route => route.operations[0].startsWith('admin.preview-connections.') && route.enabled).length, 3);
  assert.deepEqual(deriveRolePermissions(roleAuth, app.routes, () => manifest).auth, before);
  const tenant = config.tenants.find(tenant => tenant.id === app.tenantId)!;
  const foreignId = tenant.services[0].id;
  tenant.services.push({ ...tenant.services[0], id: instance, serviceId: 'org.betterportal.config-manager', hostname: 'https://config.test' });
  config.manifestCache.push({ ...manifest, serviceId: instance, manifestVersion: '1', fetchedAt: new Date().toISOString() } as never);
  config.manifestCache.push({ serviceId: foreignId, manifestVersion: '1', fetchedAt: new Date().toISOString(), viewIndex: {} } as never);
  // The public cached reconciliation deliberately uses persisted data, not the hot map.
  // Disable one owner mount first so a no-op cannot satisfy this assertion.
  app.routes.find(route => route.operations.includes('admin.preview-connections.view'))!.enabled = false;
  assert.equal(reconcileCachedServiceRoutes(config, [foreignId]), true);
  assert.equal(app.routes.filter(route => route.operations[0].startsWith('admin.preview-connections.') && route.enabled).length, 3,
    'An unrelated service reconciliation must restore and preserve owner control mounts');
  assert.deepEqual(deriveRolePermissions(roleAuth, app.routes, id => getCachedManifestForService(config, id, new Map())).auth, before);
  assert.equal(config.m2m.bindings.length, 0);
  assert.equal(buildPreviewConnections(config, deployments[0].id)!.connections[0].status, 'pending');
  assert.equal(config.apps.find(candidate => candidate.id === deployments[0].appId)!.routes.some(route => route.operations.includes('admin.preview-connections.view')), false);
  const revoke = app.routes.find(route => route.operations.includes('admin.preview-connections.revoke'))!;
  revoke.enabled = false; revoke.enablement = 'manual';
  reconcilePreviewConnectionRoutes(config, app, () => manifest);
  assert.equal(revoke.enabled, false, 'Explicit operator disable remains authoritative');
  app.routes[0].enabled = false;
  reconcilePreviewConnectionRoutes(config, app, () => manifest);
  assert.equal(app.routes.filter(route => route.operations[0].startsWith('admin.preview-connections.') && route.enabled).length, 0);
});


test('generated native registry publishes the owner actions and panel renderer', () => {
  const route = registry.routes.find(candidate => candidate.viewId === 'preview-connections.index');
  assert.ok(route, 'New owner routes must be included by codegen');
  assert.deepEqual([...route.methods].sort(), ['DELETE', 'GET', 'POST']);
  assert.equal(route.methodRoutes.GET!.operationId, 'admin.preview-connections.view');
  assert.equal(route.methodRoutes.POST!.operationId, 'admin.preview-connections.approve');
  assert.equal(route.methodRoutes.DELETE!.operationId, 'admin.preview-connections.revoke');
  assert.ok(route.renderers.bootstrap5.components.some(renderer => renderer.rendererId === 'panel' && renderer.method === 'GET'));
  assert.equal(route.renderers.bootstrap5.pages.some(renderer => renderer.method === 'GET'), false, 'Drawer GET remains an API mount across later metadata syncs');
});


test('readable panels retain details when mutation routes are missing and resolve actions lazily', () => {
  const { config, deployments } = fixture();
  const selected = buildPreviewConnections(config, deployments[0].id)!;
  const unavailable = { route: () => null } as never;
  const pending = String(render({ title: 'Connections', connections: selected, notice: 'Read only' } as never, unavailable));
  assert.match(pending, /staging.example/);
  assert.match(pending, /Read only/);
  assert.match(pending, /pending/);
  assert.doesNotMatch(pending, /hx-post|hx-delete/);
  const connection = selected.connections[0];
  approveM2MConnections(config, selected.appId, [{ sourceServiceId: connection.sourceServiceId, requestId: connection.requestId }]);
  const connected = String(render({ connections: buildPreviewConnections(config, deployments[0].id) } as never, unavailable));
  assert.match(connected, /connected/);
  assert.doesNotMatch(connected, /hx-post|hx-delete/);
  assert.doesNotThrow(() => render({ connections: { ...selected, connections: [] } } as never, { route: () => { throw new Error('No action should resolve'); } } as never));
});


test('connection actions require enabled concrete-owner mounts and native caller permissions even when URLs resolve', () => {
  const owner = uuidv7(), other = uuidv7(), tenantId = uuidv7(), appId = uuidv7();
  const config = BetterPortalConfigSchema.parse({ configManagement: { adminTenantId: tenantId, managementAppId: appId } });
  const context = { serviceId: owner,
    user: { tenantId, appId, roles: ['*'] },
    tenant: { services: [{ id: owner, serviceId: 'org.betterportal.config-manager', enabled: true }] },
    app: { id: appId, tenantId, routes: ['approve', 'revoke'].map((action, index) => ({ enabled: true, serviceId: owner,
      viewId: 'preview-connections.index', operations: ['admin.preview-connections.' + action],
      resolvedAuth: [{ method: ['POST', 'DELETE'][index], operationId: 'admin.preview-connections.' + action, auth: [approveAuth, revokeAuth][index] }] })) } };
  assert.deepEqual(connectionActions(context as never, config), { approve: true, revoke: true });
  context.user.roles = ['reader'];
  assert.deepEqual(connectionActions(context as never, config), { approve: false, revoke: false }, 'Read-only callers do not receive mutation controls');
  context.user.roles = ['*'];
  context.app.routes[0].enabled = false;
  assert.deepEqual(connectionActions(context as never, config), { approve: false, revoke: true });
  context.app.routes[1].serviceId = other;
  const actions = connectionActions(context as never, config);
  assert.deepEqual(actions, { approve: false, revoke: false });
  const fixtureData = fixture();
  const selected = buildPreviewConnections(fixtureData.config, fixtureData.deployments[0].id)!;
  const html = String(render({ connections: selected, actions } as never, renderContext));
  assert.match(html, /staging.example/);
  assert.doesNotMatch(html, /hx-post|hx-delete/);
  context.app.routes = [];
  assert.deepEqual(connectionActions(context as never, config), { approve: false, revoke: false });
  context.serviceId = 'org.betterportal.config-manager';
  context.tenant.services.push({ id: other, serviceId: context.serviceId, enabled: true });
  assert.deepEqual(connectionActions(context as never, config), { approve: false, revoke: false }, 'Ambiguous owner instances fail closed');
});
