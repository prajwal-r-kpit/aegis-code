import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AegisTransportError } from "./protocol.ts";

const MAX_STDOUT = 64 * 1024;
const START_TIMEOUT = 15_000;
const STOP_TIMEOUT = 2_000;
const MANAGED_FILES = [
  [".config", "aegis", ".aegis.json"],
  [".config", "beacon", "beacon-code", "platform-credentials.json"],
];

export class RuntimeStartError extends AegisTransportError {
  readonly reason: "managed-home" | "spawn" | "exit" | "timeout" | "output" | "aborted";
  constructor(reason: RuntimeStartError["reason"]) {
    super();
    this.reason = reason;
  }
}

async function copyManagedHome(source: string, home: string) {
  const check = (stat: NodeFS.Stats, directory: boolean) => {
    if (
      stat.isSymbolicLink() ||
      (directory ? !stat.isDirectory() : !stat.isFile()) ||
      (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid()) ||
      (!directory && stat.nlink !== 1)
    )
      throw new AegisTransportError("protocol");
  };
  check(await NodeFSP.lstat(source), true);
  for (const parts of MANAGED_FILES) {
    let directory = source;
    for (const part of parts.slice(0, -1)) {
      directory = NodePath.join(directory, part);
      check(await NodeFSP.lstat(directory), true);
    }
    const path = NodePath.join(source, ...parts);
    const before = await NodeFSP.lstat(path);
    check(before, false);
    const file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      check(stat, false);
      if (stat.dev !== before.dev || stat.ino !== before.ino)
        throw new AegisTransportError("protocol");
      const destination = NodePath.join(home, ...parts.slice(0, -1));
      await NodeFSP.mkdir(destination, { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(NodePath.join(home, ...parts), await file.readFile(), {
        flag: "wx",
        mode: 0o600,
      });
    } finally {
      await file.close();
    }
  }
}

export async function launchProjectRuntime(
  config: { binaryPath: string; runtimeHome: string; cluster?: string },
  cwd: string,
  signal: AbortSignal,
) {
  if (
    !NodePath.isAbsolute(config.binaryPath) ||
    !NodePath.isAbsolute(config.runtimeHome) ||
    !NodePath.isAbsolute(cwd)
  )
    throw new AegisTransportError("protocol");
  let dataDirectory: string | undefined;
  let child: ReturnType<typeof NodeChildProcess.spawn> | undefined;
  let exited = false;
  let failed = false;
  let stopPromise: Promise<void> | undefined;
  let startReason: RuntimeStartError["reason"] = "managed-home";
  const exitConfirmed = () =>
    !child || exited || child.exitCode !== null || child.signalCode !== null;
  const alive = () => Boolean(child && !failed && !exitConfirmed());
  const waitForExit = () =>
    new Promise<boolean>((resolve) => {
      if (exitConfirmed()) return resolve(true);
      const owned = child!;
      const finish = () => {
        clearTimeout(timer);
        owned.removeListener("exit", finish);
        resolve(exitConfirmed());
      };
      const timer = setTimeout(finish, STOP_TIMEOUT);
      owned.once("exit", finish);
      if (exitConfirmed()) finish();
    });
  const stop = () =>
    (stopPromise ??= (async () => {
      if (!exitConfirmed()) {
        const terminated = waitForExit();
        try {
          child!.kill("SIGTERM");
        } catch {}
        if (!(await terminated)) {
          const killed = waitForExit();
          try {
            child!.kill("SIGKILL");
          } catch {}
          if (!(await killed)) throw new AegisTransportError();
        }
      }
      if (dataDirectory)
        await NodeFSP.rm(dataDirectory, { recursive: true, force: true, maxRetries: 0 }).catch(
          () => {},
        );
    })());
  try {
    signal.throwIfAborted();
    dataDirectory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "aegis-beacon-session-"));
    await NodeFSP.chmod(dataDirectory, 0o700);
    const home = NodePath.join(dataDirectory, "home");
    const cache = NodePath.join(dataDirectory, "cache");
    const state = NodePath.join(dataDirectory, "state");
    const runtime = NodePath.join(dataDirectory, "runtime");
    await Promise.all(
      [home, cache, state, runtime].map((path) => NodeFSP.mkdir(path, { mode: 0o700 })),
    );
    await copyManagedHome(config.runtimeHome, home);
    await NodeFSP.mkdir(NodePath.join(home, ".local", "share"), { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const password = NodeCrypto.randomBytes(32).toString("hex");
    // Keep provider credentials isolated, but let project tools use the host's GitHub login.
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      "PATH",
      "SystemRoot",
      "WINDIR",
      "LANG",
      "LC_ALL",
      "TZ",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GH_ENTERPRISE_TOKEN",
      "GITHUB_ENTERPRISE_TOKEN",
      "GH_HOST",
      "DBUS_SESSION_BUS_ADDRESS",
    ])
      if (process.env[key] !== undefined) env[key] = process.env[key];
    const hostHome = process.env.HOME || process.env.USERPROFILE || NodeOS.homedir();
    const appData = process.env.AppData || process.env.APPDATA;
    env.GH_CONFIG_DIR =
      process.env.GH_CONFIG_DIR ||
      (process.env.XDG_CONFIG_HOME
        ? NodePath.join(process.env.XDG_CONFIG_HOME, "gh")
        : HostProcess.Platform.defaultValue() === "win32" && appData
          ? NodePath.join(appData, "GitHub CLI")
          : NodePath.join(hostHome, ".config", "gh"));
    if (
      !env.DBUS_SESSION_BUS_ADDRESS &&
      HostProcess.Platform.defaultValue() === "linux" &&
      process.env.XDG_RUNTIME_DIR
    )
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${NodePath.join(process.env.XDG_RUNTIME_DIR, "bus")}`;
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: NodePath.join(home, ".config"),
      XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
      XDG_CACHE_HOME: cache,
      XDG_STATE_HOME: state,
      XDG_RUNTIME_DIR: runtime,
      APPDATA: NodePath.join(home, ".config"),
      LOCALAPPDATA: NodePath.join(home, ".local", "share"),
      BEACON_CONFIG_HOME: NodePath.join(home, ".config", "beacon"),
      AEGIS_DATA_DIRECTORY: dataDirectory,
      AEGIS_BEACON_ENABLED: "true",
      AEGIS_BEACON_CLUSTER: config.cluster ?? "ade",
      AEGIS_DISABLE_OPENCODE_IMPORT: "true",
      AEGIS_SERVER_PASSWORD: password,
      TMPDIR: dataDirectory,
      TMP: dataDirectory,
      TEMP: dataDirectory,
    });
    startReason = "spawn";
    child = NodeChildProcess.spawn(
      config.binaryPath,
      ["serve", "--mode=yolo", "--hostname=127.0.0.1", "--port=0", `--cwd=${cwd}`],
      { cwd, env, stdio: ["ignore", "pipe", "ignore"], shell: false, detached: false },
    );
    const owned = child;
    owned.on("exit", () => {
      exited = true;
    });
    owned.on("error", () => {
      failed = true;
      // A failed spawn has no process to await; later errors do not prove exit.
      if (owned.pid === undefined) exited = true;
    });
    const serverUrl = await new Promise<string>((resolve, reject) => {
      let buffer = "";
      let size = 0;
      let finished = false;
      const finish = (url?: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        owned.removeListener("error", failedStart);
        owned.removeListener("exit", exitedStart);
        owned.stdout?.removeListener("data", data);
        owned.stdout?.resume();
        if (url) resolve(url);
        else reject(new RuntimeStartError(startReason));
      };
      const failedStart = () => {
        startReason = "spawn";
        finish();
      };
      const exitedStart = () => {
        startReason = "exit";
        finish();
      };
      const abort = () => {
        startReason = "aborted";
        finish();
      };
      const data = (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_STDOUT) {
          startReason = "output";
          return finish();
        }
        buffer += chunk.toString("utf8");
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).replace(/\r$/u, "");
          buffer = buffer.slice(end + 1);
          const match = /^aegis server listening on (http:\/\/127\.0\.0\.1:([0-9]{1,5}))$/u.exec(
            line,
          );
          if (match && Number(match[2]) > 0 && Number(match[2]) <= 65535)
            return finish(`${match[1]}/`);
        }
      };
      const timer = setTimeout(() => {
        startReason = "timeout";
        finish();
      }, START_TIMEOUT);
      signal.addEventListener("abort", abort, { once: true });
      owned.once("error", failedStart);
      owned.once("exit", exitedStart);
      owned.stdout?.on("data", data);
      if (signal.aborted || !alive()) abort();
    });
    signal.throwIfAborted();
    if (!alive()) {
      startReason = "exit";
      throw new RuntimeStartError(startReason);
    }
    return { serverUrl, password, alive, stop };
  } catch {
    await stop();
    throw new RuntimeStartError(startReason);
  }
}
