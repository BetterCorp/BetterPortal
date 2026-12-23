import assert from "node:assert/strict";
import test from "node:test";
import * as av from "anyvali";
import { configOverridePaths } from "@bsb/base";
import {
  envOverridePathsFromSchema, overrideReview, overridesApproved
} from "@bsb/config-vault/lib/plugins/service-config-vault/vault.js";
import { BetterPortalConfigSchema } from "../src/service.js";

test("Vault approvals belong to one deployment plugin and its reviewed catalog version and mount", () => {
  const configSchema = av.object({ group: av.object({ portal: BetterPortalConfigSchema }) }).export("portable");
  const catalog = {
    id: "fixture", org: "example", name: "Orders", pluginId: "service-orders", version: "1.0.0",
    language: "nodejs", packageName: "@example/orders", kind: "service", source: "registry",
    configSchema, eventSchema: null, createdAt: "2026-01-01T00:00:00Z"
  } as const;
  const paths = configOverridePaths(configSchema);
  assert.equal(paths.length, 3);
  assert.deepEqual(envOverridePathsFromSchema(configSchema), paths);
  const legacy = { ...configSchema, extensions: { bsb: { envOverridePaths: paths } } };
  assert.deepEqual(envOverridePathsFromSchema(legacy), []);
  const entry = { plugin: catalog.pluginId, enabled: true };
  const reviewed = { ...entry, allowEnvOverrides: true, pveConsent: overrideReview(catalog) };
  assert.equal(overridesApproved(entry, catalog), false);
  assert.equal(overridesApproved({ ...entry, allowEnvOverrides: true, envOverridePaths: paths }, catalog), false);
  assert.equal(overridesApproved(reviewed, catalog), true);
  assert.equal(overridesApproved(reviewed, { ...catalog, configSchema: legacy }), false);
  assert.equal(overridesApproved(reviewed, { ...catalog, pluginId: "service-other" }), false);
  assert.equal(overridesApproved(reviewed, {
    ...catalog, configSchema: av.object({ renamed: BetterPortalConfigSchema }).export("portable")
  }), false);
  const upgraded = { ...catalog, version: "1.1.0" };
  assert.equal(overridesApproved(reviewed, upgraded), false);
  assert.equal(overridesApproved({ ...reviewed, pveConsent: overrideReview(upgraded) }, upgraded), true);
});
