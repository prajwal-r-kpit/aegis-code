import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

// The new provider has no node_modules. Borrow resolution, not dependencies or
// symlinks, from the server package; all workspace imports remain real source.
const serverRequire = NodeModule.createRequire(
  new URL("../../../../apps/server/package.json", import.meta.url),
);
const Effect = await import(NodeURL.pathToFileURL(serverRequire.resolve("effect/Effect")).href);
const workspace = new URL("../../../", import.meta.url);
const workspaceImports = {
  "@t3tools/contracts": new URL("contracts/src/index.ts", workspace).href,
  "@t3tools/shared/model": new URL("shared/src/model.ts", workspace).href,
  "@t3tools/shared/inlineSkills": new URL("shared/src/inlineSkills.ts", workspace).href,
};
for (const name of [
  "ProviderAdapter",
  "ProviderHost",
  "attachmentPrompt",
  "IdAllocator",
  "selectionTransition",
  "subagentProjection",
  "failure",
])
  workspaceImports[`@t3tools/provider-core/server/${name}`] = new URL(
    `provider-core/src/server/${name}.ts`,
    workspace,
  ).href;

const cases = [];
const spies = [];
function fn(implementation = () => undefined) {
  const mock = function (...args) {
    mock.mock.calls.push(args);
    return Reflect.apply(implementation, this, args);
  };
  mock.mock = { calls: [] };
  mock.mockImplementation = (replacement) => {
    implementation = replacement;
    return mock;
  };
  mock.mockResolvedValue = (value) => mock.mockImplementation(async () => value);
  return mock;
}
const vi = {
  fn,
  spyOn(object, key) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    const spy = fn(object[key]);
    object[key] = spy;
    spy.mockRestore = () => Object.defineProperty(object, key, descriptor);
    spy[Symbol.dispose] = spy.mockRestore;
    spies.push(spy);
    return spy;
  },
};
function matchObject(actual, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      matchObject(actual[key], value);
    else NodeAssert.deepStrictEqual(actual[key], value);
  }
}
function expect(actual) {
  return {
    toBe: (expected) => NodeAssert.strictEqual(actual, expected),
    toEqual: (expected) => NodeAssert.deepStrictEqual(actual, expected),
    toHaveLength: (expected) => NodeAssert.strictEqual(actual.length, expected),
    not: {
      toHaveProperty: (key) => NodeAssert.ok(!Object.hasOwn(actual, key)),
    },
    toThrow: (message) =>
      NodeAssert.throws(actual, (error) => {
        NodeAssert.ok(error instanceof Error);
        NodeAssert.ok(
          error.message.includes(message),
          `Expected ${JSON.stringify(error.message)} to include ${JSON.stringify(message)}`,
        );
        return true;
      }),
    toMatchObject: (expected) => matchObject(actual, expected),
    rejects: {
      toThrow: (message) =>
        NodeAssert.rejects(actual, (error) => {
          NodeAssert.ok(error instanceof Error);
          NodeAssert.ok(
            error.message.includes(message),
            `Expected ${JSON.stringify(error.message)} to include ${JSON.stringify(message)}`,
          );
          return true;
        }),
    },
  };
}
const it = (name, run) => cases.push({ name, run });
it.effect = (name, run) => it(name, () => Effect.runPromise(run()));
it.effect.each = (values) => (name, run) =>
  values.forEach((value) => it.effect(name.replace("%s", String(value)), () => run(value)));
const token = "__beaconProtocolNodeTest";
const runtimeToken = "__beaconProtocolRuntimeMock";
globalThis[runtimeToken] = {
  launchProjectRuntime: () => {
    throw new Error("Native runtime launch is forbidden in protocol mock tests");
  },
};
globalThis[token] = {
  describe: (_name, run) => run(),
  it,
  expect,
  vi,
};
const dataModule = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const modules = {
  "@effect/vitest": dataModule(`export const { it } = globalThis.${token};`),
  "vite-plus/test": dataModule(`export const { describe, it, expect, vi } = globalThis.${token};`),
  // None of these tests should launch a binary, even if their fixture changes.
  "./runtime.ts": dataModule(
    `import { AegisTransportError } from ${JSON.stringify(new URL("./protocol.ts", import.meta.url).href)};
    export class RuntimeStartError extends AegisTransportError {}
    export const launchProjectRuntime = (...args) => globalThis.${runtimeToken}.launchProjectRuntime(...args);`,
  ),
};
async function loadSource(filename) {
  const url = new URL(filename, import.meta.url);
  let source = NodeModule.stripTypeScriptTypes(await NodeFSP.readFile(url, "utf8"));
  source = source.replace(
    'import * as BeaconRuntime from "./runtime.ts";',
    `const BeaconRuntime = globalThis.${runtimeToken};`,
  );
  source = source.replace(/from "([^"]+)"/g, (_match, specifier) => {
    const replacement =
      modules[specifier] ??
      workspaceImports[specifier] ??
      (specifier.startsWith("node:")
        ? specifier
        : specifier.startsWith(".")
          ? new URL(specifier, url).href
          : NodeURL.pathToFileURL(serverRequire.resolve(specifier)).href);
    return `from ${JSON.stringify(replacement)}`;
  });
  // Node 22 strips types but cannot parse `using`. The test wrapper below gives
  // its spies the same finally/disposal semantics without changing tests.
  source = source.replace(/\busing (\w+) =/g, "const $1 =");
  return dataModule(source);
}
try {
  modules["../settings.ts"] = await loadSource("../settings.ts");
  modules["./protocol.ts"] = await loadSource("./protocol.ts");
  modules["./skills.ts"] = await loadSource("./skills.ts");
  modules["./adapter.ts"] = await loadSource("./adapter.ts");
  await import(await loadSource("./protocol.test.ts"));
} finally {
  delete globalThis[token];
}
NodeAssert.equal(
  cases.length,
  37,
  "The runner must register all thirty-seven protocol/adapter cases",
);
for (const { name, run } of cases) {
  NodeTest.test(name, { concurrency: false, timeout: 10_000 }, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("Live network access is forbidden in protocol mock tests");
    };
    try {
      await run();
    } finally {
      for (const spy of spies.splice(0).reverse()) spy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });
}
