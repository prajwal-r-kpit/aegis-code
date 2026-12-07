import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeTest from "node:test";

const sourceUrl = new URL("./aegisRuntime.mjs", import.meta.url);
const launcherImport =
  'import { launchProjectRuntime } from "../../../../packages/provider-beacon/src/server/runtime.ts";';
const stateDir = "/synthetic/state";
const runtimeHome = `${stateDir}/beacon/aegis-owned-test`;
const binary = "/synthetic/bin/aegis";
const cluster = "synthetic-cluster";
const credentials = {
  accessToken: "synthetic-access-token",
  refreshToken: "synthetic-refresh-token",
  expiresAt: 1800000000123,
};
const models = [{ id: "synthetic-model", name: "Synthetic model" }];
let moduleId = 0;

// Only the source is read from disk; runtime filesystem, processes, and client I/O are mocked.
async function harness({ failAt, stopError, stopGate, launchReason, cleanupCompleted } = {}) {
  const events = [];
  const directories = [];
  const files = new Map();
  const launches = [];
  const clients = [];
  let live = true;
  let aliveCalls = 0;
  const fail = (stage) => {
    if (failAt === stage) throw new Error(`Synthetic ${stage} failure`);
  };
  const runtime = {
    serverUrl: "http://synthetic.invalid:1234",
    password: "synthetic-runtime-password",
    alive() {
      aliveCalls++;
      return live;
    },
    stopped: () => !live,
    credentials: async () => ({
      ...credentials,
      expiresAt: Math.floor(credentials.expiresAt / 1000),
    }),
    async stop() {
      events.push("stop-start");
      if (stopGate) await stopGate;
      if (stopError) throw stopError;
      live = false;
      events.push("stop-confirmed");
    },
  };
  const mocks = {
    fs: {
      async mkdir(path, options) {
        fail("mkdir");
        directories.push({ path, options });
      },
      async mkdtemp(prefix) {
        fail("mkdtemp");
        NodeAssert.equal(prefix, `${stateDir}/beacon/aegis-`);
        events.push("home-created");
        return runtimeHome;
      },
      async writeFile(path, content, options) {
        NodeAssert.ok(
          path.startsWith(`${runtimeHome}/`),
          "credentials/config must stay in the owned temporary home",
        );
        fail("write");
        files.set(path, { content, options });
      },
      async rm(path, options) {
        NodeAssert.equal(path, runtimeHome, "only this runtime's temporary home may be removed");
        NodeAssert.deepEqual(options, { recursive: true, force: true });
        events.push("home-removed");
      },
    },
    async launchProjectRuntime(...args) {
      events.push("launch");
      launches.push(args);
      if (launchReason)
        throw Object.assign(new Error("Synthetic private launch failure"), {
          reason: launchReason,
          cleanupCompleted,
        });
      fail("launch");
      return runtime;
    },
    AegisClient: class {
      constructor(options) {
        clients.push(options);
      }
      async health() {
        events.push("health");
        fail("health");
        return { healthy: failAt !== "unhealthy" };
      }
      async models() {
        events.push("models");
        fail("models");
        return { models };
      }
    },
  };
  let source = await NodeFSP.readFile(sourceUrl, "utf8");
  const key = `__aegisRuntimeNodeTest${++moduleId}`;
  const replacements = [
    ['import * as NodeFSP from "node:fs/promises";', `const NodeFSP = globalThis.${key}.fs;`],
    [launcherImport, `const { launchProjectRuntime } = globalThis.${key};`],
    [
      'import { AegisClient } from "./aegisProtocol.mjs";',
      `const { AegisClient } = globalThis.${key};`,
    ],
  ];
  for (const [original, replacement] of replacements) {
    NodeAssert.equal(
      source.split(original).length,
      2,
      `expected exactly one boundary import: ${original}`,
    );
    source = source.replace(original, replacement);
  }
  // A data URL cannot resolve relative imports; reject any unmocked active boundary.
  NodeAssert.deepEqual(
    [...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((match) => match[1]),
    ["node:path"],
  );
  globalThis[key] = mocks;
  let module;
  try {
    module = await import(
      `data:text/javascript;base64,${Buffer.from(NodeModule.stripTypeScriptTypes(source)).toString("base64")}`
    );
  } finally {
    delete globalThis[key];
  }
  return {
    launch: () => module.launch(cluster, credentials, binary, stateDir),
    module,
    events,
    directories,
    files,
    launches,
    clients,
    runtime,
    setLive(value) {
      live = value;
    },
    get aliveCalls() {
      return aliveCalls;
    },
  };
}

NodeTest.test(
  "active runtime imports the exact Aegis launcher and never launches/imports OpenCode",
  async () => {
    const source = await NodeFSP.readFile(sourceUrl, "utf8");
    NodeAssert.ok(source.includes(launcherImport));
    NodeAssert.doesNotMatch(source.replaceAll("disableOpencodeImport", ""), /opencode/i);
  },
);

NodeTest.test(
  "provisions private Aegis config and credentials only in its own home, launches Aegis, and returns the catalogue",
  async () => {
    const h = await harness();
    const result = await h.launch();
    NodeAssert.deepEqual(h.directories, [
      { path: `${stateDir}/beacon`, options: { recursive: true, mode: 0o700 } },
      { path: `${runtimeHome}/.config`, options: { recursive: true, mode: 0o700 } },
      { path: `${runtimeHome}/.config/beacon`, options: { recursive: true, mode: 0o700 } },
      {
        path: `${runtimeHome}/.config/beacon/beacon-code`,
        options: { recursive: true, mode: 0o700 },
      },
      { path: `${runtimeHome}/.config/aegis`, options: { recursive: true, mode: 0o700 } },
    ]);
    NodeAssert.deepEqual(
      [...h.files.keys()],
      [
        `${runtimeHome}/.config/beacon/beacon-code/platform-credentials.json`,
        `${runtimeHome}/.config/aegis/.aegis.json`,
      ],
    );
    const credentialFile = h.files.get(
      `${runtimeHome}/.config/beacon/beacon-code/platform-credentials.json`,
    );
    NodeAssert.deepEqual(JSON.parse(credentialFile.content), {
      accessToken: credentials.accessToken,
      refreshToken: credentials.refreshToken,
      expiresAt: 1800000000,
    });
    for (const file of h.files.values()) NodeAssert.deepEqual(file.options, { mode: 0o600 });
    const config = JSON.parse(h.files.get(`${runtimeHome}/.config/aegis/.aegis.json`).content);
    NodeAssert.deepEqual(config.beacon, { enabled: true, cluster });
    NodeAssert.equal(config.data.directory, `${runtimeHome}/catalog`);
    NodeAssert.doesNotMatch(
      JSON.stringify(config).replaceAll("disableOpencodeImport", ""),
      /opencode/i,
    );
    NodeAssert.equal(h.launches.length, 1);
    const [options, home, signal] = h.launches[0];
    NodeAssert.deepEqual(options, {
      binaryPath: binary,
      runtimeHome,
      cluster,
      importMcpServers: false,
    });
    NodeAssert.equal(home, runtimeHome);
    NodeAssert.ok(signal instanceof AbortSignal);
    NodeAssert.equal(signal.aborted, false);
    NodeAssert.deepEqual(h.clients, [
      { serverUrl: h.runtime.serverUrl, password: h.runtime.password },
    ]);
    NodeAssert.equal(result.serverUrl, h.runtime.serverUrl);
    NodeAssert.equal(result.password, h.runtime.password);
    NodeAssert.equal(result.runtimeHome, runtimeHome);
    NodeAssert.strictEqual(result.models, models);
    NodeAssert.equal(result.alive(), true);
    h.setLive(false);
    NodeAssert.equal(result.alive(), false, "liveness must delegate to runtime.alive()");
    h.setLive(true);
    await result.close();
    const callsBeforeClosed = h.aliveCalls;
    NodeAssert.equal(result.alive(), false);
    NodeAssert.equal(h.aliveCalls, callsBeforeClosed, "closed runtime must not probe the child");
    await result.close();
    NodeAssert.deepEqual(h.events, [
      "home-created",
      "launch",
      "health",
      "models",
      "stop-start",
      "stop-confirmed",
      "home-removed",
    ]);
  },
);

NodeTest.test(
  "converts refreshed native expiry to milliseconds and retains it after cleanup",
  async () => {
    const h = await harness();
    const result = await h.launch();
    h.runtime.credentials = async () => ({
      accessToken: "synthetic-refreshed",
      refreshToken: credentials.refreshToken,
      expiresAt: 1800000600,
    });
    await result.close();
    NodeAssert.deepEqual(await result.credentials(), {
      accessToken: "synthetic-refreshed",
      refreshToken: credentials.refreshToken,
      expiresAt: 1800000600000,
    });
  },
);

NodeTest.test("close waits for confirmed stop before removing the owned home", async () => {
  let confirmStop;
  const stopGate = new Promise((resolve) => {
    confirmStop = resolve;
  });
  const h = await harness({ stopGate });
  const result = await h.launch();
  const closing = result.close();
  NodeAssert.equal(h.events.at(-1), "stop-start");
  NodeAssert.ok(!h.events.includes("home-removed"));
  NodeAssert.equal(result.alive(), false);
  confirmStop();
  await closing;
  NodeAssert.deepEqual(h.events.slice(-3), ["stop-start", "stop-confirmed", "home-removed"]);
});

for (const failAt of ["health", "unhealthy", "models"]) {
  NodeTest.test(`${failAt} setup failure stops the child before removing its home`, async () => {
    const h = await harness({ failAt });
    await NodeAssert.rejects(h.launch, {
      message: "Beacon runtime setup failed",
      stage: failAt === "models" ? "catalog" : "health",
    });
    NodeAssert.deepEqual(h.events.slice(-3), ["stop-start", "stop-confirmed", "home-removed"]);
    NodeAssert.equal(h.events.filter((event) => event === "home-removed").length, 1);
    if (failAt !== "models") NodeAssert.ok(!h.events.includes("models"));
  });
}

for (const failAt of ["write", "launch"]) {
  NodeTest.test(
    `${failAt} failure removes only its owned home without stopping an unacquired runtime`,
    async () => {
      const h = await harness({ failAt });
      await NodeAssert.rejects(h.launch, {
        message: "Beacon runtime setup failed",
        stage: failAt === "write" ? "provision" : "launch",
      });
      NodeAssert.equal(h.events.at(-1), "home-removed");
      NodeAssert.ok(!h.events.includes("stop-start"));
      NodeAssert.deepEqual(h.clients, []);
    },
  );
}

NodeTest.test("failed close stop does not remove a possibly live runtime's home", async () => {
  const stopError = new Error("Synthetic stop failure");
  const h = await harness({ stopError });
  const result = await h.launch();
  await NodeAssert.rejects(result.close, (error) => error === stopError);
  await NodeAssert.rejects(result.close, (error) => error === stopError);
  NodeAssert.equal(result.alive(), false);
  NodeAssert.equal(h.events.filter((event) => event === "stop-start").length, 1);
  NodeAssert.ok(!h.events.includes("stop-confirmed"));
  NodeAssert.ok(!h.events.includes("home-removed"));
});

for (const reason of ["managed-home", "spawn", "exit", "timeout", "output", "aborted"]) {
  NodeTest.test(`preserves only the bounded launcher reason ${reason}`, async () => {
    const h = await harness({ launchReason: reason });
    await NodeAssert.rejects(h.launch, { message: "Beacon runtime setup failed", stage: reason });
    NodeAssert.equal(h.events.at(-1), "home-removed");
  });
}

NodeTest.test("failed launcher retains source home when termination is unconfirmed", async () => {
  const h = await harness({ launchReason: "output", cleanupCompleted: false });
  await NodeAssert.rejects(h.launch, { message: "Beacon runtime setup failed", stage: "output" });
  NodeAssert.ok(!h.events.includes("home-removed"));
});

NodeTest.test(
  "setup failure with failed stop retains the possibly live runtime's home",
  async () => {
    const stopError = new Error("Synthetic stop failure");
    const h = await harness({ failAt: "models", stopError });
    await NodeAssert.rejects(h.launch, {
      message: "Beacon runtime setup failed",
      stage: "catalog",
    });
    NodeAssert.equal(h.events.at(-1), "stop-start");
    NodeAssert.ok(!h.events.includes("stop-confirmed"));
    NodeAssert.ok(!h.events.includes("home-removed"));
  },
);

for (const failAt of ["mkdir", "mkdtemp"]) {
  NodeTest.test(
    `${failAt} failure reports provisioning without deleting an unowned home`,
    async () => {
      const h = await harness({ failAt });
      await NodeAssert.rejects(h.launch, {
        message: "Beacon runtime setup failed",
        stage: "provision",
      });
      NodeAssert.ok(!h.events.includes("home-removed"));
      NodeAssert.ok(!h.events.includes("launch"));
    },
  );
}

NodeTest.test(
  "credential read failure after confirmed stop still removes the owned home",
  async () => {
    const h = await harness();
    const result = await h.launch();
    h.runtime.credentials = async () => {
      throw new Error("synthetic-private-read");
    };
    await NodeAssert.rejects(result.close);
    NodeAssert.equal(h.events.at(-1), "home-removed");
  },
);

NodeTest.test(
  "rejects invalid cluster and relative paths before any runtime filesystem activity",
  async () => {
    const h = await harness();
    for (const args of [
      ["../invalid", credentials, binary, stateDir],
      [cluster, credentials, "relative/aegis", stateDir],
      [cluster, credentials, binary, "relative/state"],
    ]) {
      await NodeAssert.rejects(() => h.module.launch(...args), {
        message: "Beacon runtime setup failed",
      });
    }
    NodeAssert.deepEqual(h.events, []);
    NodeAssert.deepEqual(h.directories, []);
    NodeAssert.equal(h.files.size, 0);
  },
);
