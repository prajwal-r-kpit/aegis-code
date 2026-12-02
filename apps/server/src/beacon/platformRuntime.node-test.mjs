import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeEvents from "node:events";

// Load only the platform boundary with Node I/O replaced; never bind a port or spawn a CLI.
async function mockedRuntime({
  listenFails = false,
  addressMissing = false,
  relayFails = false,
} = {}) {
  const events = [];
  const servers = [];
  class Server extends NodeEvents.EventEmitter {
    listen(_port, _host, ready) {
      queueMicrotask(() => (listenFails ? this.emit("error", new Error("EACCES")) : ready()));
    }
    address() {
      return addressMissing ? null : { port: 42 };
    }
    closeAllConnections() {
      events.push("connections-close");
    }
    close(done) {
      events.push("server-close");
      done();
    }
  }
  const mocks = {
    createServer: () => {
      const server = new Server();
      servers.push(server);
      return server;
    },
    fs: {
      mkdir: async () => {},
      mkdtemp: async () => "/isolated/runtime",
      rm: async () => {
        events.push("home-remove");
      },
    },
    spawn: () => {
      throw new Error("Spawn must not be reached");
    },
    AUTH: "https://example.com",
    callbackGate: () => () => ({ status: 400 }),
    gatewayRelay: async () => {
      events.push("relay-start");
      if (relayFails) throw new Error("Relay failed");
      return {
        close: async () => {
          events.push("relay-close");
        },
      };
    },
    openCodeConfig: () => ({}),
  };
  globalThis.__beaconPlatformTest = mocks;
  const source = (await NodeFSP.readFile(new URL("./platformRuntime.mjs", import.meta.url), "utf8"))
    .replace(
      'import * as NodeHttp from "node:http";',
      "const NodeHttp = { createServer: globalThis.__beaconPlatformTest.createServer };",
    )
    .replace(
      'import * as NodeChildProcess from "node:child_process";',
      "const NodeChildProcess = { spawn: globalThis.__beaconPlatformTest.spawn };",
    )
    .replace(
      'import * as NodeFSP from "node:fs/promises";',
      "const NodeFSP = globalThis.__beaconPlatformTest.fs;",
    )
    .replace(
      'import { AUTH, callbackGate, gatewayRelay, openCodeConfig } from "./protocol.mjs";',
      "const { AUTH, callbackGate, gatewayRelay, openCodeConfig } = globalThis.__beaconPlatformTest;",
    );
  const runtime = await import(
    `data:text/javascript;base64,${Buffer.from(source + `\n// ${Math.random()}`).toString("base64")}`
  );
  delete globalThis.__beaconPlatformTest;
  return { runtime, events, servers };
}

for (const options of [{ listenFails: true }, { addressMissing: true }]) {
  NodeTest.test(
    `login closes callback resources on ephemeral port failure ${JSON.stringify(options)}`,
    async () => {
      const { runtime, events } = await mockedRuntime(options);
      await NodeAssert.rejects(() => runtime.login());
      NodeAssert.deepEqual(events, ["connections-close", "server-close"]);
    },
  );
  NodeTest.test(
    `launch closes reservation, relay and temporary home on ephemeral port failure ${JSON.stringify(options)}`,
    async () => {
      const { runtime, events } = await mockedRuntime(options);
      await NodeAssert.rejects(() =>
        runtime.launch({ toolUse: true }, "/mock/opencode", "/isolated"),
      );
      NodeAssert.deepEqual(events, ["relay-start", "relay-close", "server-close", "home-remove"]);
    },
  );
}

NodeTest.test("relay acquisition failure removes its temporary home", async () => {
  const { runtime, events } = await mockedRuntime({ relayFails: true });
  await NodeAssert.rejects(() => runtime.launch({ toolUse: true }, "/mock/opencode", "/isolated"));
  NodeAssert.deepEqual(events, ["relay-start", "home-remove"]);
});
