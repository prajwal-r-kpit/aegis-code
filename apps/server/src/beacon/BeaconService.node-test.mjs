import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { BeaconClient, discoveryFailureMessage } from "./protocol.mjs";

// Avoid importing the server's native dependency graph: only replace dependency tags,
// leaving BeaconService and ProviderCredentialStore construction/operations intact.
const tags = {};
for (const name of [
  "BeaconPlatform",
  "ServerSecretStore",
  "ServerConfig",
  "ServerSettingsService",
  "ProjectionStoreV2",
  "ProviderSessionManagerV2",
  "SpawnExecutableResolution",
  "ProviderInstanceRegistryMutator",
  "ProviderRegistry",
  "Platform",
  "Environment",
]) {
  tags[name] = class extends Context.Service()(`beacon-node-test/${name}`) {};
}
const cases = [];
const it = { effect: (name, run) => cases.push({ name, run }) };
it.effect.each = (values) => (name, run) =>
  values.forEach((value, index) =>
    cases.push({ name: `${name} [${index}]`, run: () => run(value) }),
  );
const checks = {
  strictEqual: NodeAssert.strictEqual,
  deepEqual: NodeAssert.deepEqual,
  isNull: (value) => NodeAssert.equal(value, null),
  isNotNull: (value) => NodeAssert.notEqual(value, null),
  isUndefined: (value) => NodeAssert.equal(value, undefined),
  isTrue: (value) => NodeAssert.equal(value, true),
  isFalse: (value) => NodeAssert.equal(value, false),
};
globalThis.__beaconServiceNodeTest = {
  tags,
  it,
  assert: checks,
  BeaconClient,
  discoveryFailureMessage,
};
const dataModule = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const dependencyNames = {
  "./BeaconPlatform.ts": "BeaconPlatform",
  "../auth/ServerSecretStore.ts": "ServerSecretStore",
  "../config.ts": "ServerConfig",
  "../serverSettings.ts": "ServerSettingsService",
  "../orchestration-v2/ProjectionStore.ts": "ProjectionStoreV2",
  "../orchestration-v2/ProviderSessionManager.ts": "ProviderSessionManagerV2",
  "../provider/ProviderInstanceRegistryMutator.ts": "ProviderInstanceRegistryMutator",
  "../provider/ProviderRegistry.ts": "ProviderRegistry",
};
const modules = {};
for (const [specifier, name] of Object.entries(dependencyNames))
  modules[specifier] = dataModule(
    `export const ${name} = globalThis.__beaconServiceNodeTest.tags.${name};`,
  );
modules["@t3tools/shared/shell"] = dataModule(
  "export const SpawnExecutableResolution = globalThis.__beaconServiceNodeTest.tags.SpawnExecutableResolution;",
);
modules["../provider/ProviderInstanceRegistryHydration.ts"] = dataModule(
  "export const deriveProviderInstanceConfigMap = (settings) => settings.providerInstances;",
);
modules["../policy/managedProviders.ts"] = dataModule(
  "export const disallowedDriverReason = (policy, driver) => policy?.limits?.providers?.allowedDrivers && !policy.limits.providers.allowedDrivers.includes(driver) ? 'disallowed' : undefined;",
);
modules["@t3tools/shared/HostProcess"] = dataModule(
  "export const { Platform, Environment } = globalThis.__beaconServiceNodeTest.tags;",
);
modules["@effect/vitest"] = dataModule(
  "export const { it, assert } = globalThis.__beaconServiceNodeTest;",
);
modules["./protocol.mjs"] = dataModule(
  "export const { BeaconClient, discoveryFailureMessage } = globalThis.__beaconServiceNodeTest;",
);
async function loadSource(filename, extra = {}) {
  const base = new URL(filename, import.meta.url);
  let source = NodeModule.stripTypeScriptTypes(await NodeFSP.readFile(base, "utf8"));
  source = source.replace(/from "([^"]+)"/g, (_, specifier) => {
    const replacement =
      extra[specifier] ??
      modules[specifier] ??
      (specifier.startsWith(".") ? new URL(specifier, base).href : import.meta.resolve(specifier));
    return `from "${replacement}"`;
  });
  return dataModule(source);
}
const credentialStore = await loadSource("../provider/ProviderCredentialStore.ts");
const service = await loadSource("./BeaconService.ts", {
  "../provider/ProviderCredentialStore.ts": credentialStore,
});
await import(await loadSource("./BeaconService.test.ts", { "./BeaconService.ts": service }));
for (const { name, run } of cases)
  NodeTest.test(name, async () => {
    await Effect.runPromise(run());
  });
