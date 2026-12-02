import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { AUTH, callbackGate, gatewayRelay, openCodeConfig } from "./protocol.mjs";
export async function login() {
  const state = NodeCrypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + 300000;
  let gate;
  let resolve;
  let reject;
  const credentials = new Promise((yes, no) => {
    resolve = yes;
    reject = () => no(new Error("Login ended"));
  });
  // Attach immediately: cancellation can precede the service's waiter.
  void credentials.catch(() => {});
  const server = NodeHttp.createServer(
    { maxHeaderSize: 50000, requestTimeout: 10000, headersTimeout: 10000 },
    (request, response) => {
      const result = gate?.(request) ?? { status: 400 };
      response.writeHead(result.status, {
        "Content-Type": "text/plain",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'",
        Connection: "close",
      });
      response.end(
        result.status === 200 ? "Return to Aegis Code." : "Invalid or expired callback.",
      );
      if (result.credentials) resolve(result.credentials);
      if (result.error) reject();
    },
  );
  let timer;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    reject();
    server.closeAllConnections();
    await new Promise((yes) => server.close(() => yes()));
  };
  try {
    await new Promise((yes, no) => {
      server.once("error", no);
      server.listen(0, "127.0.0.1", yes);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const host = `127.0.0.1:${address.port}`;
    gate = callbackGate({ state, host, expiresAt });
    timer = setTimeout(() => {
      void close();
    }, 300000);
    return {
      authorizationUrl: `${AUTH}/auth?callbackUri=${encodeURIComponent(`http://${host}/auth/callback?state=${state}`)}`,
      expiresAt,
      expiresAtIso: new Date(expiresAt).toISOString(),
      credentials,
      close,
    };
  } catch {
    await close();
    throw new Error("Cannot start login callback");
  }
}
export async function launch(model, binary, stateDir) {
  if (!NodePath.isAbsolute(binary) || !model.toolUse) throw new Error("Invalid launch");
  const parent = NodePath.join(stateDir, "beacon");
  await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
  const home = await NodeFSP.mkdtemp(NodePath.join(parent, "runtime-"));
  let relay;
  try {
    relay = await gatewayRelay(model);
  } catch {
    await NodeFSP.rm(home, { recursive: true, force: true });
    throw new Error("Relay failed");
  }
  let child;
  let exited = false;
  let closed = false;
  const password = NodeCrypto.randomBytes(32).toString("hex");
  const reservation = NodeHttp.createServer();
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      // Abort upstream requests immediately, before waiting for the provider to exit.
      await relay.close();
    } finally {
      try {
        if (child && !exited) {
          const done = new Promise((yes) => {
            child.once("exit", yes);
            child.once("error", yes);
          });
          child.kill("SIGTERM");
          const timer = setTimeout(() => child?.kill("SIGKILL"), 5000);
          await done;
          clearTimeout(timer);
        }
      } finally {
        await new Promise((yes) => reservation.close(() => yes()));
        await NodeFSP.rm(home, { recursive: true, force: true });
      }
    }
  };
  try {
    await new Promise((yes, no) => {
      reservation.once("error", no);
      reservation.listen(0, "127.0.0.1", yes);
    });
    const address = reservation.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const port = address.port;
    await new Promise((yes) => reservation.close(() => yes()));
    child = NodeChildProcess.spawn(
      binary,
      ["serve", "--hostname", "127.0.0.1", "--port", String(port)],
      {
        cwd: home,
        detached: false,
        stdio: "ignore",
        env: {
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
        },
      },
    );
    child.once("exit", () => {
      exited = true;
    });
    child.once("error", () => {
      exited = true;
    });
    const serverUrl = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (exited) throw new Error("Child exited");
      try {
        const response = await fetch(`${serverUrl}/global/health`, {
          redirect: "error",
          headers: {
            Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          },
          signal: AbortSignal.timeout(500),
        });
        if (response.ok && (await response.json()).healthy === true)
          return { serverUrl, password, close, alive: () => !exited && !closed };
      } catch {
        /* Readiness is bounded; child output is never surfaced. */
      }
      await new Promise((yes) => setTimeout(yes, 100));
    }
    throw new Error("Not ready");
  } catch {
    await close();
    throw new Error("Launch failed");
  }
}
