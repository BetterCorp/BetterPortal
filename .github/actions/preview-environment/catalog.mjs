import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// Public plugin identities only. No caller-supplied names, keys or hostnames
// are sent to the registry. Version is checked separately from content.
export const pins = {
  "org.betterportal.auth.default": ["service-betterportal-auth-default", "99bb73dbb48187b93ad417c9ada865e1b5616cc69867cfe5386800f352e7f0d7"],
  "org.betterportal.auth.authress-io": ["service-betterportal-auth-authress-io", "0c6e700bf4b9beebad37c8557075812a08ce3cbbc8164ab081cbee7364677af7"],
  "org.betterportal.auth.workos": ["service-betterportal-auth-workos", "27d82fe9c0900d5d2baacc05c7871662e2ecbad4ed5aa2766575a2cbff3dbfea"],
  "org.betterportal.theme.bootstrap1": ["service-betterportal-theme-bootstrap1", "8327f40208f0049887cd9d319187ef6a5766a9dbf9fd9a1968b4e35b7c8a6688"],
  "org.betterportal.theme.bootstrap2": ["service-betterportal-theme-bootstrap2", "ed02932f1c808fa456c65bce439ee02f54edc272c39a079a9dccd66b4f3d9d29"],
  "org.betterportal.theme.embedded": ["service-betterportal-theme-embedded", "3c2110c99459aa722349b9f44b85fff0ff185a70a2a81b2734c544b3724d0a35"],
  "org.betterportal.docs-site": ["service-betterportal-docs-site", "3c2110c99459aa722349b9f44b85fff0ff185a70a2a81b2734c544b3724d0a35"],
  "org.betterportal.hello-view": ["service-betterportal-hello-view", "3c2110c99459aa722349b9f44b85fff0ff185a70a2a81b2734c544b3724d0a35"],
};

export function hash(value) {
  return createHash("sha256").update(JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v)).digest("hex");
}

export function contentHash({ configSchema, events, capabilities }) {
  return hash({ configSchema, events, capabilities });
}

export async function requireRegistered(provisioning, fetcher) {
  for (const id of Object.keys(provisioning)) {
    if (!id.startsWith("org.betterportal.")) continue;
    if (!Object.hasOwn(pins, id)) throw new Error("No preview grant schema for " + id);
    const [plugin, fingerprint] = pins[id];
    const { version } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
    const url = "https://io.bsbcode.dev/plugins/betterportal/" + plugin + "/" + version + "/schema?language=nodejs";
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(15000), headers: { Accept: "application/json" } });
    const schema = response.status === 200 && await response.json();
    if (schema?.pluginId !== plugin || schema.version !== version || contentHash(schema) !== fingerprint) {
      throw new Error("Matching BSB registration required before preview provisioning for " + id);
    }
  }
}
