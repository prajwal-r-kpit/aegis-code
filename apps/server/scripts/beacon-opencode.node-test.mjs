import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import {
  AUTH,
  API,
  BeaconClient,
  BeaconError,
  callbackGate,
  credentialStore,
  gatewayUrl,
  gatewayRelay,
  logout,
  openCodeConfig,
  parseArgs,
  requestJson,
  serve,
} from "./beacon-opencode.mjs";

const yaml = `defaults:\n  apiBase: https://gateway.ai-apps.kpit.com/v1\n  apiKey: YOUR_API_KEY\nmodels:\n  - name: useful\n    model: chat-one\n    contextLength: 32000\n    capabilities: [tool_use]\n    defaultCompletionOptions:\n      maxTokens: 4000\n  - name: denied\n    model: chat-denied\n`;
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
function fixture(overrides = {}) {
  let credentials = {
    accessToken: "platform-secret",
    refreshToken: "refresh-secret",
    expiresAt: Date.now() + 600000,
  };
  const calls = [];
  const responses = {
    "user-clusters": {
      approved: true,
      clusters: { project: "Project" },
      username: "validated.user",
      config_data: { project: yaml },
    },
    models: { models: ["useful"] },
    "api-key": { encrypted_llm_key: "gateway-secret" },
    config: { config: yaml },
    ...overrides,
  };
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    NodeAssert.equal(options.redirect, "error");
    if (url === `${AUTH}/verifyToken`) return json({ success: true, data: "fresh-token" });
    if (url.endsWith("/chat/completions"))
      return json({ choices: [{ message: { content: "OK" } }] });
    NodeAssert.ok(url.startsWith(`${API}/`));
    const key = new URL(url).pathname.split("/").at(-1);
    if (responses[key] instanceof Response) return responses[key].clone();
    return json(responses[key]);
  };
  const store = {
    load: async () => {
      if (!credentials) throw new BeaconError("Not logged in.");
      return credentials;
    },
    save: async (value) => {
      credentials = value;
    },
    remove: async () => {
      credentials = undefined;
    },
  };
  return {
    client: new BeaconClient({ store, fetchImpl }),
    calls,
    store,
    setCredentials: (value) => {
      credentials = value;
    },
  };
}

NodeTest.test(
  "runtime protocol, authoritative identity, entitlement, key and harmless direct probe",
  async () => {
    const { client, calls } = fixture();
    const runtime = await client.discover();
    NodeAssert.deepEqual(
      runtime.models.map((model) => model.id),
      ["chat-one"],
    );
    NodeAssert.equal(
      calls.some(({ url }) => url.includes("api-key")),
      false,
    );
    const model = await client.selected({ model: "useful" });
    NodeAssert.equal(model.key, "gateway-secret");
    await client.probe(model);
    const call = calls.at(-1);
    NodeAssert.equal(call.url, "https://gateway.ai-apps.kpit.com/v1/chat/completions");
    NodeAssert.equal(call.options.headers.Authorization, "Bearer gateway-secret");
    NodeAssert.deepEqual(JSON.parse(call.options.body), {
      model: "chat-one",
      messages: [{ role: "user", content: "Reply with OK only." }],
      max_tokens: 8,
      stream: false,
    });
    NodeAssert.ok(
      calls
        .filter(({ url }) => url.includes("/clusters/"))
        .every(({ url }) => new URL(url).searchParams.get("user") === "validated.user"),
    );
    await NodeAssert.rejects(client.selected({ model: "chat-denied" }), BeaconError);
  },
);

NodeTest.test(
  "inline model key is used without api-key lookup; aliases remain one model",
  async () => {
    const { client, calls } = fixture({
      "user-clusters": {
        clusters: ["project"],
        username: "server@kpit.com",
        config_data: { project: yaml.replace("YOUR_API_KEY", "inline-secret") },
      },
    });
    const model = await client.selected({ model: "chat-one" });
    NodeAssert.equal(model.key, "inline-secret");
    NodeAssert.equal(
      calls.some(({ url }) => url.includes("api-key")),
      false,
    );
    const config = openCodeConfig(model);
    NodeAssert.deepEqual(Object.keys(config.provider), ["beacon"]);
    NodeAssert.deepEqual(Object.keys(config.provider.beacon.models), ["chat-one"]);
    NodeAssert.deepEqual(config.enabled_providers, ["beacon"]);
    NodeAssert.equal(config.model, config.small_model);
    NodeAssert.equal(config.provider.beacon.npm, "@ai-sdk/openai-compatible");
    NodeAssert.deepEqual(config.provider.beacon.models["chat-one"].limit, {
      context: 32000,
      output: 4000,
    });
  },
);

NodeTest.test(
  "fail closed denied/missing entitlement, username, models, and malformed YAML",
  async () => {
    for (const uc of [
      { approved: false, clusters: ["project"], username: "user" },
      { clusters: [], username: "user" },
      { clusters: ["project"], username: "../injected" },
      { clusters: ["project"] },
      { clusters: ["project", "other"], username: "user" },
    ])
      await NodeAssert.rejects(fixture({ "user-clusters": uc }).client.discover(), BeaconError);
    for (const models of [
      { models: [] },
      {},
      { models: ["nonexistent"] },
      json({ message: "secret-body" }, 403),
    ]) {
      await NodeAssert.rejects(fixture({ models }).client.discover(), BeaconError);
    }
    await NodeAssert.rejects(fixture().client.discover({ cluster: "not-entitled" }), BeaconError);
    await NodeAssert.rejects(
      fixture({
        config: { config: "models: [" },
        "user-clusters": { clusters: ["project"], username: "user" },
      }).client.discover(),
      BeaconError,
    );
  },
);

NodeTest.test(
  "gateway restrictions never permit implicit external HTTP/host/credentials/redirects",
  async () => {
    for (const url of [
      "http://gateway.ai-apps.kpit.com/v1",
      "https://ai-apps.kpit.com.evil/v1",
      "https://evil/v1",
      "https://user:secret@gateway.ai-apps.kpit.com/v1",
      "https://gateway.ai-apps.kpit.com:444/v1",
      "https://gateway.ai-apps.kpit.com/v1?secret=1",
      "https://gateway.ai-apps.kpit.com/v1#secret",
    ])
      NodeAssert.throws(() => gatewayUrl(url), BeaconError);
    NodeAssert.equal(
      gatewayUrl("https://external.example/v1", "https://external.example"),
      "https://external.example/v1",
    );
    NodeAssert.throws(
      () => gatewayUrl("https://external.example/v1", "https://different.example"),
      BeaconError,
    );
    NodeAssert.throws(
      () => gatewayUrl("https://external.example/v1", "https://external.example/"),
      BeaconError,
    );
    let calls = 0;
    await NodeAssert.rejects(
      requestJson("https://gateway.ai-apps.kpit.com/v1", {}, async (_, opts) => {
        calls++;
        NodeAssert.equal(opts.redirect, "error");
        return new Response("secret-location", {
          status: 302,
          headers: { Location: "https://evil" },
        });
      }),
      (error) => error.status === 302 && !error.message.includes("secret"),
    );
    NodeAssert.equal(calls, 1);
  },
);

NodeTest.test(
  "callback validates method/path/host/duplicates/state before accepting even error; one-use and expiry",
  () => {
    const state = "a".repeat(64);
    const host = "127.0.0.1:12345";
    const gate = callbackGate({ state, host, now: () => 1, expiresAt: 100 });
    const good = {
      method: "GET",
      headers: { host },
      url: `/auth/callback?state=${state}&token=secret&refreshToken=refresh`,
    };
    for (const bad of [
      { ...good, method: "POST" },
      { ...good, headers: { host: "evil" } },
      { ...good, url: "/wrong" },
      { ...good, url: `/auth/callback?state=wrong&error=secret-error` },
      { ...good, url: `/auth/callback?state=${"é".repeat(64)}&error=x` },
      { ...good, url: `${good.url}&state=${state}` },
      { ...good, url: `${good.url}&unknown=1` },
      { ...good, url: `//evil/auth/callback?state=${state}` },
    ])
      NodeAssert.equal(gate(bad).status, 400);
    const result = gate(good);
    NodeAssert.equal(result.status, 200);
    NodeAssert.deepEqual(Object.keys(result.credentials).sort(), [
      "accessToken",
      "expiresAt",
      "refreshToken",
    ]);
    NodeAssert.equal(gate(good).status, 410);
    const expired = callbackGate({ state, host, now: () => 100, expiresAt: 100 });
    NodeAssert.equal(expired(good).status, 410);
    const errorGate = callbackGate({ state, host, now: () => 1, expiresAt: 100 });
    NodeAssert.equal(
      errorGate({
        ...good,
        url: `/auth/callback?state=${state}&error=SECRET`,
      }).error.message.includes("SECRET"),
      false,
    );
    NodeAssert.equal(errorGate(good).status, 410);
    const encodedGate = callbackGate({ state, host, now: () => 1, expiresAt: 100 });
    NodeAssert.equal(
      encodedGate({
        ...good,
        url: `/auth/callback%3Fstate%3D${state}&token=secret&refreshToken=refresh`,
      }).status,
      200,
    );
  },
);

NodeTest.test(
  "single-flight refresh persists only own tokens and bounded authenticated retry",
  async () => {
    const { client, calls, store, setCredentials } = fixture();
    setCredentials({ accessToken: "old", refreshToken: "refresh", expiresAt: 1 });
    const tokens = await Promise.all(Array.from({ length: 8 }, () => client.token()));
    NodeAssert.ok(tokens.every((token) => token === "fresh-token"));
    NodeAssert.equal(calls.filter(({ url }) => url.endsWith("verifyToken")).length, 1);
    NodeAssert.equal((await store.load()).accessToken, "fresh-token");
    let requests = 0;
    const original = client.fetchImpl;
    client.fetchImpl = async (url, opts) =>
      url.includes("user-clusters") && requests++ === 0 ? json({}, 401) : original(url, opts);
    await client.discover();
    NodeAssert.equal(requests, 2);
    const denied = fixture({ "user-clusters": json({ secret: "do-not-print" }, 401) });
    await NodeAssert.rejects(
      denied.client.discover(),
      (error) => !error.message.includes("do-not-print"),
    );
    NodeAssert.equal(denied.calls.filter(({ url }) => url.includes("user-clusters")).length, 2);
  },
);

NodeTest.test(
  "credential store 0600 atomic writes, no CLI files, rejects symlinks and loose permissions",
  async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "beacon-test-"));
    try {
      const store = credentialStore(home);
      await NodeAssert.rejects(store.load(), BeaconError);
      await store.save({ accessToken: "own", refreshToken: "refresh", expiresAt: 100 });
      const file = NodePath.join(home, ".aegis-code", "beacon", "credentials.json");
      NodeAssert.equal((await NodeFSP.stat(file)).mode & 0o777, 0o600);
      NodeAssert.deepEqual(await store.load(), {
        accessToken: "own",
        refreshToken: "refresh",
        expiresAt: 100,
      });
      await NodeFSP.chmod(file, 0o644);
      await NodeAssert.rejects(store.load(), BeaconError);
      await NodeFSP.rm(file);
      await NodeFSP.symlink(NodePath.join(home, "absent-cli-auth"), file);
      await NodeAssert.rejects(store.load(), BeaconError);
      await NodeFSP.rm(file);
      const parent = NodePath.join(home, ".aegis-code");
      const directory = NodePath.join(parent, "beacon");
      await NodeFSP.chmod(parent, 0o755);
      await store.save({ accessToken: "own", refreshToken: "refresh", expiresAt: 100 });
      NodeAssert.equal((await store.load()).accessToken, "own");
      for (const mode of [0o775, 0o757]) {
        await NodeFSP.chmod(parent, mode);
        await NodeAssert.rejects(store.load(), BeaconError);
        await NodeAssert.rejects(store.save({}), BeaconError);
        await NodeAssert.rejects(store.remove(), BeaconError);
      }
      await NodeFSP.chmod(parent, 0o755);
      await NodeFSP.chmod(directory, 0o755);
      await NodeAssert.rejects(store.load(), BeaconError);
      await NodeFSP.chmod(directory, 0o700);
      const other = NodePath.join(parent, "other-cli-auth.json");
      await NodeFSP.writeFile(other, "synthetic other state");
      await logout({ store, output: () => {} });
      await NodeAssert.rejects(store.load(), BeaconError);
      NodeAssert.equal(await NodeFSP.readFile(other, "utf8"), "synthetic other state");
      await logout({ store, output: () => {} });
    } finally {
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "serve fake child env isolation, no secret argv/output/files, cancellation and cleanup (no executable run)",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "beacon-spawn-test-"));
    const binary = NodePath.join(root, "opencode");
    await NodeFSP.writeFile(binary, "never run", { mode: 0o700 });
    const model = await fixture().client.selected({ model: "useful" });
    const controller = new AbortController();
    let home;
    const output = [];
    const kills = [];
    const child = new NodeEvents.EventEmitter();
    child.kill = (signal) => {
      kills.push(signal);
      queueMicrotask(() => child.emit("exit", null));
      return true;
    };
    try {
      await serve(model, {
        binary,
        password: "private-server-password",
        relayImpl: async () => ({
          apiBase: "http://127.0.0.1:12345/v1",
          key: "local-relay-secret",
          close: async () => {},
        }),
        signal: controller.signal,
        output: (text) => {
          output.push(text);
          controller.abort();
        },
        spawnImpl: (command, args, opts) => {
          NodeAssert.equal(command, binary);
          NodeAssert.equal(opts.detached, false);
          NodeAssert.equal(opts.stdio, "ignore");
          NodeAssert.equal(args.join(" ").includes("secret"), false);
          home = opts.cwd;
          NodeAssert.equal(opts.env.HOME, home);
          NodeAssert.equal(opts.env.OPENCODE_SERVER_PASSWORD, "private-server-password");
          NodeAssert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
          NodeAssert.equal(opts.env.OPENCODE_CONFIG, undefined);
          NodeAssert.equal(
            JSON.parse(opts.env.OPENCODE_CONFIG_CONTENT).provider.beacon.options.apiKey,
            "local-relay-secret",
          );
          NodeAssert.equal(JSON.stringify({ args, env: opts.env }).includes(model.key), false);
          NodeAssert.equal(JSON.stringify(opts.env).includes("platform-secret"), false);
          return child;
        },
      });
      NodeAssert.deepEqual(kills, ["SIGTERM"]);
      NodeAssert.equal(output.join().includes("gateway-secret"), false);
      NodeAssert.equal(output.join().includes("private-server-password"), false);
      await NodeAssert.rejects(NodeFSP.stat(home), { code: "ENOENT" });
      await NodeAssert.rejects(
        serve(model, { binary: "opencode", password: "private-server-password" }),
        BeaconError,
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "guarded relay authenticates with independent local key, restricts models, preserves sanitized errors and rejects redirects",
  async () => {
    const model = {
      id: "chat-one",
      key: "gateway-secret",
      apiBase: "https://gateway.ai-apps.kpit.com/v1",
    };
    let calls = 0;
    let status = 302;
    const relay = await gatewayRelay(model, {
      fetchImpl: async (url, options) => {
        calls++;
        NodeAssert.equal(url, `${model.apiBase}/chat/completions`);
        NodeAssert.equal(options.redirect, "error");
        NodeAssert.equal(options.headers.Authorization, `Bearer ${model.key}`);
        return new Response("secret upstream body", {
          status,
          headers: { Location: "https://evil", "X-Secret": "secret" },
        });
      },
    });
    try {
      NodeAssert.match(relay.key, /^[a-f0-9]{64}$/);
      NodeAssert.notEqual(relay.key, model.key);
      const call = (body, key = relay.key) =>
        fetch(`${relay.apiBase}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      NodeAssert.equal((await call({ model: "denied" })).status, 403);
      for (const key of ["wrong", model.key, ""]) {
        NodeAssert.equal((await call({ model: model.id }, key)).status, 401);
      }
      NodeAssert.equal(calls, 0);
      for (status of [302, 401, 403, 429, 500]) {
        const rejected = await call({ model: model.id });
        NodeAssert.equal(rejected.status, [401, 403, 429].includes(status) ? status : 502);
        NodeAssert.equal(await rejected.text(), "Beacon gateway request failed.");
        NodeAssert.equal(rejected.headers.has("location"), false);
        NodeAssert.equal(rejected.headers.has("x-secret"), false);
      }
      NodeAssert.equal(calls, 5);
    } finally {
      await relay.close();
    }
  },
);

NodeTest.test(
  "relay cancels upstream when downstream closes before headers or during streaming",
  async () => {
    for (const streaming of [false, true]) {
      const started = Promise.withResolvers();
      const aborted = Promise.withResolvers();
      const model = {
        id: "chat-one",
        key: "gateway-secret",
        apiBase: "https://gateway.ai-apps.kpit.com/v1",
      };
      const relay = await gatewayRelay(model, {
        fetchImpl: async (_, { signal }) => {
          signal.addEventListener("abort", () => aborted.resolve(), { once: true });
          started.resolve();
          if (!streaming) {
            await aborted.promise;
            throw new Error("cancelled secret");
          }
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: first\n\n"));
                signal.addEventListener("abort", () => controller.error(new Error("cancelled")), {
                  once: true,
                });
              },
            }),
          );
        },
      });
      const request = NodeHttp.request(`${relay.apiBase}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${relay.key}`, "Content-Type": "application/json" },
      });
      request.on("error", () => {});
      const firstChunk = Promise.withResolvers();
      request.on("response", (response) => {
        response.on("error", () => {});
        response.once("data", () => firstChunk.resolve());
      });
      try {
        request.end(JSON.stringify({ model: model.id, stream: streaming }));
        await started.promise;
        if (streaming) await firstChunk.promise;
        request.destroy();
        await aborted.promise;
      } finally {
        request.destroy();
        await relay.close();
      }
    }
  },
);

NodeTest.test(
  "bare gateway base and existing v1 base produce the same chat endpoint; chat-only probe remains allowed",
  async () => {
    for (const base of [
      "https://gateway.ai-apps.kpit.com",
      "https://gateway.ai-apps.kpit.com/",
      "https://gateway.ai-apps.kpit.com/v1/",
    ]) {
      const config = yaml
        .replace("https://gateway.ai-apps.kpit.com/v1", base)
        .replace("capabilities: [tool_use]", "capabilities: []");
      const { client, calls } = fixture({
        "user-clusters": {
          clusters: ["project"],
          username: "user",
          config_data: { project: config },
        },
      });
      const model = await client.selected({ model: "useful" });
      await client.probe(model);
      NodeAssert.equal(calls.at(-1).url, "https://gateway.ai-apps.kpit.com/v1/chat/completions");
      await NodeAssert.rejects(serve(model), /requires a model with tool-use/);
    }
    NodeAssert.equal(
      gatewayUrl("https://gateway.ai-apps.kpit.com/api"),
      "https://gateway.ai-apps.kpit.com/api/v1",
    );
  },
);

NodeTest.test(
  "refresh rejection invalidates own session while transient failures keep credentials",
  async () => {
    for (const result of [
      json({ success: false, data: "secret" }),
      json({ success: true, data: "bad token" }),
      json({ secret: "hidden" }, 401),
      json({ secret: "hidden" }, 403),
      json({}, 500),
    ]) {
      const { client, store, setCredentials } = fixture();
      setCredentials({ accessToken: "old", refreshToken: "refresh", expiresAt: 1 });
      client.fetchImpl = async () => result.clone();
      await NodeAssert.rejects(client.token(), BeaconError);
      if (result.status === 500) NodeAssert.equal((await store.load()).accessToken, "old");
      else await NodeAssert.rejects(store.load(), BeaconError);
      NodeAssert.equal(client.refreshing, undefined);
    }
  },
);

NodeTest.test("redacted malformed/network/oversize responses and strict CLI parsing", async () => {
  for (const fetchImpl of [
    async () => {
      throw new Error("SECRET");
    },
    async () => new Response("SECRET"),
    async () => new Response("x".repeat(4 * 1024 * 1024 + 1)),
  ])
    await NodeAssert.rejects(
      requestJson("https://gateway.ai-apps.kpit.com", {}, fetchImpl),
      (error) => error instanceof BeaconError && !error.message.includes("SECRET"),
    );
  NodeAssert.deepEqual(parseArgs(["probe", "--model", "useful"]), {
    command: "probe",
    options: { model: "useful" },
  });
  NodeAssert.deepEqual(parseArgs(["logout"]), { command: "logout", options: {} });
  for (const args of [
    ["bad"],
    ["probe", "--model"],
    ["probe", "--model", "one", "--model", "two"],
    ["serve", "--api-key", "secret"],
    ["logout", "--cluster", "project"],
  ]) {
    NodeAssert.throws(() => parseArgs(args), BeaconError);
  }
});
