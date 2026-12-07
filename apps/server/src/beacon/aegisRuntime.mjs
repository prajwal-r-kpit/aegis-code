import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { launchProjectRuntime } from "../../../../packages/provider-beacon/src/server/runtime.ts";
import { AegisClient } from "./aegisProtocol.mjs";

export class RuntimeSetupError extends Error {
  constructor(stage) {
    super("Beacon runtime setup failed");
    this.stage = stage;
  }
}

export async function launch(cluster, credentials, binary, stateDir) {
  if (
    !NodePath.isAbsolute(binary) ||
    !NodePath.isAbsolute(stateDir) ||
    !/^[A-Za-z0-9_.-]{1,512}$/.test(cluster)
  )
    throw new Error("Beacon runtime setup failed");
  const parent = NodePath.join(stateDir, "beacon");
  let runtimeHome;
  let runtime;
  let stage = "provision";
  let closed = false;
  let closePromise;
  let launchStopped = true;
  let latest;
  const readCredentials = async () => {
    if (!runtime) return undefined;
    const value = await runtime.credentials();
    latest = { ...value, expiresAt: value.expiresAt * 1000 };
    return latest;
  };
  const close = () =>
    (closePromise ??= (async () => {
      closed = true;
      try {
        await runtime?.stop();
      } catch (error) {
        if (!runtime || !runtime.stopped()) throw error;
      }
      try {
        await readCredentials();
      } finally {
        if (runtimeHome && launchStopped)
          await NodeFSP.rm(runtimeHome, { recursive: true, force: true });
      }
    })());
  try {
    await NodeFSP.mkdir(parent, { recursive: true, mode: 0o700 });
    runtimeHome = await NodeFSP.mkdtemp(NodePath.join(parent, "aegis-"));
    const configHome = NodePath.join(runtimeHome, ".config");
    const beaconHome = NodePath.join(configHome, "beacon", "beacon-code");
    const aegisHome = NodePath.join(configHome, "aegis");
    await NodeFSP.mkdir(configHome, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(NodePath.join(configHome, "beacon"), { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(beaconHome, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(aegisHome, { recursive: true, mode: 0o700 });
    await NodeFSP.writeFile(
      NodePath.join(beaconHome, "platform-credentials.json"),
      JSON.stringify({
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        expiresAt: Math.floor(credentials.expiresAt / 1000),
      }),
      { mode: 0o600 },
    );
    await NodeFSP.writeFile(
      NodePath.join(aegisHome, ".aegis.json"),
      JSON.stringify({
        beacon: { enabled: true, cluster },
        data: { directory: NodePath.join(runtimeHome, "catalog") },
      }),
      { mode: 0o600 },
    );
    stage = "launch";
    runtime = await launchProjectRuntime(
      { binaryPath: binary, runtimeHome, cluster, importMcpServers: false },
      runtimeHome,
      AbortSignal.timeout(30_000),
    );
    stage = "health";
    const client = new AegisClient({ serverUrl: runtime.serverUrl, password: runtime.password });
    const health = await client.health();
    if (!health.healthy) throw new Error("Beacon runtime setup failed");
    stage = "catalog";
    const catalog = await client.models();
    return {
      serverUrl: runtime.serverUrl,
      password: runtime.password,
      runtimeHome,
      models: catalog.models,
      close,
      credentials: () => (closed ? Promise.resolve(latest) : readCredentials()),
      alive: () => !closed && runtime.alive(),
    };
  } catch (error) {
    // A failed launcher may still own a process; never remove its source home without confirmed exit.
    if (stage === "launch" && error?.cleanupCompleted === false) launchStopped = false;
    await close().catch(() => {});
    if (
      stage === "launch" &&
      ["managed-home", "spawn", "exit", "timeout", "output", "aborted"].includes(error?.reason)
    )
      stage = error.reason;
    throw new RuntimeSetupError(stage);
  }
}
