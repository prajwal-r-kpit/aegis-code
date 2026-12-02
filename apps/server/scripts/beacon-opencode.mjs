#!/usr/bin/env node
// Opt-in Beacon bootstrap for the existing OpenCode provider. No CLI auth files are read.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";

import {
  AUTH,
  BeaconError,
  BeaconClient,
  callbackGate,
  gatewayRelay,
  openCodeConfig,
} from "../src/beacon/protocol.mjs";
export {
  AUTH,
  API,
  BeaconError,
  BeaconClient,
  callbackGate,
  gatewayRelay,
  gatewayUrl,
  openCodeConfig,
  requestJson,
} from "../src/beacon/protocol.mjs";
const fail = (message) => {
  throw new BeaconError(message);
};
const tokenValid = (value) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 16384 &&
  !/[\s\x00-\x1f\x7f]/.test(value);

export function credentialStore(home = NodeOS.homedir()) {
  const parent = NodePath.join(home, ".aegis-code");
  const directory = NodePath.join(parent, "beacon");
  const file = NodePath.join(directory, "credentials.json");
  async function checkDirectory(path, create) {
    if (create) {
      await NodeFSP.mkdir(path, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const stat = await NodeFSP.lstat(path);
    const unsafeMode = path === parent ? stat.mode & 0o022 : (stat.mode & 0o777) !== 0o700;
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (process.getuid && stat.uid !== process.getuid()) ||
      unsafeMode
    ) {
      fail(
        "Credential directories must be owned by you, not group/world writable, and the Beacon directory must be mode 0700.",
      );
    }
  }
  return {
    async load() {
      try {
        await checkDirectory(parent, false);
        await checkDirectory(directory, false);
        const handle = await NodeFSP.open(
          file,
          NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
        );
        try {
          const stat = await handle.stat();
          if (
            !stat.isFile() ||
            stat.size > 40000 ||
            (stat.mode & 0o777) !== 0o600 ||
            (process.getuid && stat.uid !== process.getuid())
          ) {
            fail("Unsafe credential file.");
          }
          const data = JSON.parse(await handle.readFile("utf8"));
          if (
            !tokenValid(data.accessToken) ||
            !tokenValid(data.refreshToken) ||
            !Number.isFinite(data.expiresAt)
          ) {
            fail("Invalid credentials. Run login again.");
          }
          return {
            accessToken: data.accessToken,
            refreshToken: data.refreshToken,
            expiresAt: data.expiresAt,
          };
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (error.code === "ENOENT") fail("Not logged in. Run login first.");
        if (error instanceof BeaconError) throw error;
        fail("Cannot read own Beacon credentials.");
      }
    },
    async save(data) {
      let temp;
      try {
        await checkDirectory(parent, true);
        await checkDirectory(directory, true);
        temp = NodePath.join(
          directory,
          `.credentials-${NodeCrypto.randomBytes(16).toString("hex")}`,
        );
        const handle = await NodeFSP.open(temp, "wx", 0o600);
        try {
          await handle.writeFile(
            JSON.stringify({
              accessToken: data.accessToken,
              refreshToken: data.refreshToken,
              expiresAt: data.expiresAt,
            }),
          );
          await handle.sync();
        } finally {
          await handle.close();
        }
        await NodeFSP.rename(temp, file);
      } catch (error) {
        if (error instanceof BeaconError) throw error;
        fail("Cannot save own Beacon credentials.");
      } finally {
        if (temp) await NodeFSP.rm(temp, { force: true });
      }
    },
    async remove() {
      try {
        await checkDirectory(parent, false);
        await checkDirectory(directory, false);
        // Unlink only our store entry, never follow it or remove other CLI state.
        await NodeFSP.rm(file, { force: true });
      } catch (error) {
        if (error.code === "ENOENT") return;
        if (error instanceof BeaconError) throw error;
        fail("Cannot remove own Beacon credentials.");
      }
    },
  };
}

export async function logout({ store = credentialStore(), output = console.log } = {}) {
  await store.remove();
  output("Own Beacon credentials removed. Other CLI credentials were not changed.");
}

export async function login({
  store = credentialStore(),
  output = console.log,
  signal,
  fetchImpl = fetch,
} = {}) {
  const state = NodeCrypto.randomBytes(32).toString("hex");
  let gate;
  let timer;
  let abort;
  let resolve;
  let reject;
  const done = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const server = NodeHttp.createServer(
    { maxHeaderSize: 50000, requestTimeout: 10000, headersTimeout: 10000 },
    (request, response) => {
      const result = gate(request);
      response.writeHead(result.status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
        Connection: "close",
      });
      response.end(
        result.status === 200
          ? "Beacon login received. Return to the terminal."
          : "Invalid or expired login callback.",
      );
      if (result.credentials) resolve(result.credentials);
      if (result.error) reject(result.error);
    },
  );
  try {
    await new Promise((yes, no) => {
      server.once("error", no);
      server.listen(0, "127.0.0.1", yes);
    });
    const host = `127.0.0.1:${server.address().port}`;
    gate = callbackGate({ state, host, expiresAt: Date.now() + 300000 });
    timer = setTimeout(() => reject(new BeaconError("Beacon login timed out.")), 300000);
    abort = () => reject(new BeaconError("Beacon login cancelled."));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    output(
      `Open this fixed Beacon SSO URL in your browser (valid for five minutes):\n${AUTH}/auth?callbackUri=${encodeURIComponent(`http://${host}/auth/callback?state=${state}`)}`,
    );
    const credentials = await done;
    const client = new BeaconClient({
      store: { load: async () => credentials, save: async () => {} },
      signal,
      fetchImpl,
    });
    // Confirm the platform token and entitlement before committing credentials.
    await client.account();
    await store.save(credentials);
    output("Beacon login saved in your private Aegis credential store.");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    server.closeAllConnections();
    await new Promise((yes) => server.close(yes));
  }
}

export async function serve(
  model,
  {
    binary,
    port = "4096",
    password,
    signal,
    spawnImpl = NodeChildProcess.spawn,
    output = console.log,
    relayImpl = gatewayRelay,
  } = {},
) {
  if (model.toolUse !== true)
    fail(
      "OpenCode serve requires a model with tool-use capability. Use probe for chat-only models.",
    );
  if (!binary || !NodePath.isAbsolute(binary))
    fail("--opencode must be an absolute installed OpenCode binary path.");
  if (!/^\d+$/.test(String(port)) || Number(port) < 1024 || Number(port) > 65535)
    fail("Choose a loopback port from 1024 to 65535.");
  if (!tokenValid(password) || password.length < 16)
    fail("Set BEACON_OPENCODE_PASSWORD to a private password of at least 16 characters.");
  const stat = await NodeFSP.stat(binary).catch(() => undefined);
  if (!stat?.isFile()) fail("Installed OpenCode binary not found.");
  await NodeFSP.access(binary, NodeFS.constants.X_OK).catch(() =>
    fail("OpenCode binary is not executable."),
  );
  if (signal?.aborted) fail("Beacon serve cancelled.");
  const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "aegis-beacon-opencode-"));
  let child;
  let killTimer;
  let abort;
  let relay;
  try {
    await NodeFSP.chmod(home, 0o700);
    // Only a random local relay credential crosses into the untrusted child.
    relay = await relayImpl(model, { signal });
    if (!tokenValid(relay.key) || relay.key === model.key)
      fail("Relay must supply an independent local credential.");
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: NodePath.join(home, "config"),
      XDG_DATA_HOME: NodePath.join(home, "data"),
      XDG_CACHE_HOME: NodePath.join(home, "cache"),
      XDG_STATE_HOME: NodePath.join(home, "state"),
      OPENCODE_CONFIG_DIR: NodePath.join(home, "config", "opencode"),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(
        openCodeConfig({ ...model, apiBase: relay.apiBase, key: relay.key }),
      ),
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_MODELS_FETCH: "true",
    };
    child = spawnImpl(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: home,
      env,
      stdio: "ignore",
      detached: false,
    });
    abort = () => {
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 5000);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    output(
      `Starting isolated OpenCode. In Aegis existing OpenCode provider set serverUrl=http://127.0.0.1:${port}, serverPassword to the same BEACON_OPENCODE_PASSWORD, and select ${JSON.stringify(`beacon/${model.id}`)}. Keep this command running; Ctrl-C stops it. Child logs are suppressed. Startup is not yet verified.`,
    );
    await new Promise((resolve, reject) => {
      child.once("error", () => reject(new BeaconError("OpenCode failed to start.")));
      child.once("exit", (code) =>
        code === 0 || signal?.aborted
          ? resolve()
          : reject(new BeaconError("OpenCode exited unsuccessfully; no child logs emitted.")),
      );
    });
  } finally {
    clearTimeout(killTimer);
    signal?.removeEventListener("abort", abort);
    await relay?.close();
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
}

export function parseArgs(args) {
  const [command, ...rest] = args;
  if (!["login", "logout", "models", "probe", "serve"].includes(command))
    fail(
      "Usage: beacon-opencode.mjs login|logout|models|probe|serve [--cluster NAME] [--model ID] [--gateway-origin HTTPS_ORIGIN] [--opencode ABSOLUTE_PATH] [--port PORT]",
    );
  const keys = {
    "--cluster": "cluster",
    "--model": "model",
    "--gateway-origin": "gatewayOrigin",
    "--opencode": "binary",
    "--port": "port",
  };
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = keys[rest[i]];
    const value = rest[i + 1];
    if (!key || !value || value.startsWith("--") || options[key] !== undefined)
      fail("Invalid or repeated command option.");
    options[key] = value;
  }
  if (command === "logout" && rest.length) fail("Logout takes no options.");
  return { command, options };
}

export async function main(args = process.argv.slice(2)) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    const { command, options } = parseArgs(args);
    const client = new BeaconClient({ store: credentialStore(), signal: controller.signal });
    if (command === "login") await login({ ...options, signal: controller.signal });
    else if (command === "logout") await logout({ store: client.store });
    else if (command === "models") {
      const runtime = await client.discover(options);
      console.log(
        JSON.stringify(
          {
            cluster: runtime.cluster,
            models: runtime.models.map(({ id, name, toolUse, imageInput }) => ({
              id,
              name,
              toolUse,
              imageInput,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      const model = await client.selected(options);
      if (command === "probe") {
        await client.probe(model);
        console.log("Beacon chat probe succeeded (response content suppressed).");
      } else {
        await serve(model, {
          ...options,
          password: process.env.BEACON_OPENCODE_PASSWORD,
          signal: controller.signal,
        });
      }
    }
  } catch (error) {
    console.error(
      error instanceof BeaconError
        ? error.message
        : "Beacon command failed. Details suppressed to protect credentials.",
    );
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href)
  await main();
