import assert from "node:assert/strict";
import test from "node:test";
import { ServiceManifestCacheEntrySchema } from "../src/contracts/platformConfig.js";

test("the component catalog accepts old and current published views", () => {
  const view = {viewId:"orders", title:"Orders", description:"Orders", path:"/orders",
    operations:[{operationId:"orders.get", method:"GET", title:"Read", description:"Read", authRequired:false, renderable:true}]};
  const parse = (extra: object) => ServiceManifestCacheEntrySchema.parse({
    serviceId:"orders", manifestVersion:"1", fetchedAt:new Date().toISOString(),
    viewIndex:{orders:{...view,...extra}}
  }).viewIndex.orders.components;
  assert.equal(parse({}),undefined);
  assert.deepEqual(parse({components:[]}),[]);
  assert.deepEqual(parse({components:["summary"]}),["summary"]);
  assert.throws(() => parse({components:[""]}));
});
