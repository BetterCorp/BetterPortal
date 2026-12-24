import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { hash, requireRegistered } from "../../.github/actions/preview-environment/catalog.mjs";
import { registered, synchronize, verifyPackage } from "./bsb-sync.mjs";

const schema = { pluginId: "service-fixture", version: "12.0.0", configSchema: { root: {} }, events: {} };
const record = {
  source: "a".repeat(40), id: schema.pluginId, version: schema.version, name: "@example/fixture",
  path: "lib/schemas/service-fixture.json", license: "MIT AND (AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial)",
  schemaHash: hash(schema), wireHash: hash(schema)
};
const plugin = { package: { nodejs: record.name }, version: record.version, language: "nodejs", license: record.license };

test("catalog retry publishes only absent schemas, including after a lost response", async () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: String(i) }));
  const present = new Set();
  const check = async item => present.has(item.id);
  const first = await synchronize(items, check, async item => {
    if (+item.id < 5) present.add(item.id);
    throw new Error("no reply");
  });
  assert.equal(first.filter(r => r.verified).length, 5);
  const writes = [];
  const retry = await synchronize(items, check, async item => {
    writes.push(item.id);
    present.add(item.id);
  });
  assert(retry.every(r => r.verified));
  assert.deepEqual(writes, ["5", "6", "7", "8", "9"]);
});

test("a registry error or divergent readback never permits overwriting a version", async () => {
  const ok = async url => Response.json(url.includes("/schema?") ? { events: {}, ...schema } : { plugin });
  assert(await registered(record, ok));
  assert.equal(await registered(record, async () => new Response(null, { status: 404 })), false);
  for (const fetcher of [
    async () => new Response(null, { status: 503 }),
    async () => Response.json({ ...schema, configSchema: {} }),
    async () => Response.json({ ...schema, version: "11.3.0" }),
    async url => url.includes("/schema?") ? ok(url) : Response.json({ plugin: { ...plugin, license: "MIT" } })
  ]) {
    let calls = 0;
    const [result] = await synchronize([record], item => registered(item, fetcher), () => calls++);
    assert.equal(result.verified, false);
    assert.equal(calls, 0);
  }
});

test("the built Hello View schema permits provisioning only at the registered version and fingerprint", async () => {
  const provision = { "org.betterportal.hello-view": {} };
  const path = "../../services/nodejs/examples/hello-view/lib/schemas/service-betterportal-hello-view.json";
  const built = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const verify = entry => requireRegistered(provision, async url => {
    assert.equal(url, "https://io.bsbcode.dev/plugins/betterportal/service-betterportal-hello-view/" + built.version + "/schema?language=nodejs");
    return Response.json(entry);
  });
  await verify(built);
  await assert.rejects(verify({ ...built, version: "0.0.0" }), /Matching BSB registration/);
  await assert.rejects(verify({ ...built, configSchema: {} }), /Matching BSB registration/);
});

test("a signed release must match npm gitHead, integrity and the packed schema", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "bp-receipt-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  mkdirSync(join(cwd, "package/lib/schemas"), { recursive: true });
  writeFileSync(join(cwd, "package", record.path), JSON.stringify(schema));
  const bytes = execFileSync("tar", ["-czf", "-", "package"], { cwd });
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const metadata = { ...record, gitHead: record.source, dist: { integrity, tarball: "https://registry.npmjs.org/fixture.tgz" } };
  const fetcher = async url => url instanceof URL ? new Response(bytes) : Response.json(metadata);
  assert.equal(await verifyPackage(record, fetcher), integrity);
  await assert.rejects(verifyPackage({ ...record, source: "b".repeat(40) }, fetcher));
  await assert.rejects(verifyPackage({ ...record, schemaHash: "wrong" }, fetcher));
  metadata.dist.integrity = "wrong";
  await assert.rejects(verifyPackage(record, fetcher));
});

test("new first-party preview grants require the registered version and matching config", async () => {
  const provision = { "org.betterportal.hello-view": {} };
  await assert.rejects(requireRegistered(provision, async () => new Response(null, { status: 404 })));
  await assert.rejects(requireRegistered(provision, async () => Response.json({ ...schema, pluginId: "service-betterportal-hello-view" })));
  await assert.rejects(requireRegistered({ "org.betterportal.config-manager": {} }, () => assert.fail()));
  await requireRegistered({ "org.example.orders": {} }, () => assert.fail());
});

test("stable image publication is independent of BSB retry and master next", () => {
  const workflow = name => readFileSync(new URL("../../.github/workflows/" + name + ".yml", import.meta.url), "utf8");
  const release = workflow("publish");
  const sync = workflow("bsb-sync");
  const jobs = parse(release).jobs;
  assert.equal(jobs["publish-bsb-schemas"], undefined);
  assert.match(jobs["authorize-release"].if, /github.event_name == 'push'/);
  assert.match(jobs["publish-next"].if, /workflow_run.head_sha == github.sha/);
  assert.doesNotMatch(release, /BSB_REGISTRY_TOKEN/);
  assert.equal(parse(sync).permissions.contents, "read");
  assert.doesNotMatch(sync, /id-token: write|npm publish|continue-on-error|docker push|EASY1/);
  assert.match(sync, /git worktree add --detach/);
  assert.match(sync, /node "\$GITHUB_WORKSPACE\/scripts\/release\/bsb-sync\.mjs" sync/);
  assert.match(sync, /verify-source\.sh/);
  assert.match(sync, /\.github\/workflows\/publish\.yml/);
  assert.deepEqual(parse(workflow("service-images")).on.workflow_run.workflows, ["Release"]);
});
