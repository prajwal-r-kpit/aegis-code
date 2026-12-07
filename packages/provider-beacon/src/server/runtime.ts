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

const CREDENTIAL_PARTS = MANAGED_FILES[1]!;
let credentialSync = Promise.resolve();

async function readCredentials(home: string) {
  const path = NodePath.join(home, ...CREDENTIAL_PARTS);
  const file = await NodeFSP.open(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 65536 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    )
      throw new AegisTransportError("protocol");
    const value: unknown = JSON.parse((await file.readFile()).toString("utf8"));
    if (
      !value ||
      typeof value !== "object" ||
      !("accessToken" in value) ||
      !("refreshToken" in value) ||
      !("expiresAt" in value) ||
      typeof value.accessToken !== "string" ||
      typeof value.refreshToken !== "string" ||
      ![value.accessToken, value.refreshToken].every(
        (token) => token.length > 0 && token.length <= 16384 && !/[\s\x00-\x1f\x7f]/.test(token),
      ) ||
      typeof value.expiresAt !== "number" ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= 0 ||
      !Number.isSafeInteger(value.expiresAt * 1000)
    )
      throw new AegisTransportError("protocol");
    return {
      accessToken: value.accessToken,
      refreshToken: value.refreshToken,
      expiresAt: value.expiresAt,
    };
  } finally {
    await file.close();
  }
}

export class RuntimeStartError extends AegisTransportError {
  readonly reason: "managed-home" | "spawn" | "exit" | "timeout" | "output" | "aborted";
  readonly cleanupCompleted: boolean;
  constructor(reason: RuntimeStartError["reason"], cleanupCompleted = true) {
    super();
    this.reason = reason;
    this.cleanupCompleted = cleanupCompleted;
  }
}

async function readHostMcpServers(home: string, configHome: string) {
  const read = async (app: string) => {
    const candidates = new Set([
      NodePath.join(home, `.${app}.json`),
      NodePath.join(configHome, app, `.${app}.json`),
      NodePath.join(home, ".config", app, `.${app}.json`),
    ]);
    for (const path of candidates) {
      let contents: string;
      try {
        contents = await NodeFSP.readFile(path, "utf8");
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "EISDIR")
        )
          continue;
        throw error;
      }
      const value: unknown = JSON.parse(contents);
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new AegisTransportError("protocol");
      const servers: unknown = Object.entries(value).find(
        ([key]) => key.toLowerCase() === "mcpservers",
      )?.[1];
      if (servers === undefined || servers === null) return {};
      if (typeof servers !== "object" || Array.isArray(servers))
        throw new AegisTransportError("protocol");
      return Object.fromEntries(
        Object.entries(servers).map(([name, server]) => [name.toLowerCase(), server]),
      );
    }
    return {};
  };
  const legacy = await read("beacon-code");
  const aegis = await read("aegis");
  return { ...legacy, ...aegis };
}

function hostConfigPaths() {
  const home = process.env.HOME || process.env.USERPROFILE || NodeOS.homedir();
  return { home, configHome: process.env.XDG_CONFIG_HOME || NodePath.join(home, ".config") };
}

export async function readConfiguredMcpInventory() {
  try {
    const { home, configHome } = hostConfigPaths();
    const servers = await readHostMcpServers(home, configHome);
    const entries = Object.entries(servers);
    if (entries.length > 128) throw new AegisTransportError("protocol");
    const mcpServers = entries.map(([name, server]) => {
      if (
        !name.trim() ||
        name.length > 512 ||
        /[\x00-\x1f\x7f]/u.test(name) ||
        /(?:sk-|gh[pousr]_|github_pat_|bearer\s|(?:token|secret|password|api[_-]?key)\s*[=:]|:\/\/|eyj[a-z0-9_-]+\.)/iu.test(
          name,
        ) ||
        !server ||
        typeof server !== "object" ||
        Array.isArray(server)
      )
        throw new AegisTransportError("protocol");
      const fields = server as Record<string, unknown>;
      const configuredTransport = fields.transport ?? fields.type;
      const transport: "stdio" | "sse" | "http" | "unknown" =
        configuredTransport === "stdio" ||
        configuredTransport === "sse" ||
        configuredTransport === "http"
          ? configuredTransport
          : configuredTransport !== undefined
            ? "unknown"
            : typeof fields.command === "string"
              ? "stdio"
              : typeof fields.url === "string"
                ? "http"
                : "unknown";
      return {
        name: name.trim(),
        transport,
        enabled: fields.disabled !== true && fields.enabled !== false,
      };
    });
    return { mcpServers };
  } catch {
    return {
      mcpServers: [],
      mcpServersWarning:
        "Configured MCP servers could not be read. Check the host MCP configuration.",
    };
  }
}

async function copyManagedHome(source: string, home: string, mcpServers: Record<string, unknown>) {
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
      let contents = await file.readFile();
      if (parts === MANAGED_FILES[0] && Object.keys(mcpServers).length > 0) {
        const managed: unknown = JSON.parse(contents.toString("utf8"));
        if (!managed || typeof managed !== "object" || Array.isArray(managed))
          throw new AegisTransportError("protocol");
        contents = Buffer.from(JSON.stringify({ ...managed, mcpServers }));
      }
      await NodeFSP.writeFile(NodePath.join(home, ...parts), contents, {
        flag: "wx",
        mode: 0o600,
      });
    } finally {
      await file.close();
    }
  }
}

export async function launchProjectRuntime(
  config: {
    binaryPath: string;
    runtimeHome: string;
    cluster?: string;
    importMcpServers?: boolean;
  },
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
  const syncCredentials = () => {
    const pending = credentialSync.then(syncCredentialsNow);
    credentialSync = pending.catch(() => {});
    return pending;
  };
  const syncCredentialsNow = async () => {
    if (!dataDirectory || !child) return;
    const updated = await readCredentials(NodePath.join(dataDirectory, "home")).catch(
      (error: unknown) => {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
          return undefined;
        throw error;
      },
    );
    if (!updated) return;
    const current = await readCredentials(config.runtimeHome).catch((error: unknown) => {
      // The owning service may revoke/remove its managed home before project sessions stop.
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return undefined;
      throw error;
    });
    if (!current) return;
    // Independent project runtimes may finish out of order; never overwrite another login.
    if (updated.refreshToken !== current.refreshToken || updated.expiresAt <= current.expiresAt)
      return;
    const path = NodePath.join(config.runtimeHome, ...CREDENTIAL_PARTS);
    const temporary = `${path}.${NodeCrypto.randomBytes(16).toString("hex")}.tmp`;
    try {
      await NodeFSP.writeFile(temporary, JSON.stringify(updated), { flag: "wx", mode: 0o600 });
      await NodeFSP.rename(temporary, path);
    } finally {
      await NodeFSP.rm(temporary, { force: true });
    }
  };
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
      try {
        await syncCredentials();
      } finally {
        if (dataDirectory)
          await NodeFSP.rm(dataDirectory, { recursive: true, force: true, maxRetries: 0 }).catch(
            () => {},
          );
      }
    })());
  try {
    if (signal.aborted) startReason = "aborted";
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
    const { home: hostHome, configHome: hostConfig } = hostConfigPaths();
    const mcpServers =
      config.importMcpServers === false ? {} : await readHostMcpServers(hostHome, hostConfig);
    await copyManagedHome(config.runtimeHome, home, mcpServers);
    await NodeFSP.mkdir(NodePath.join(home, ".local", "share"), { recursive: true, mode: 0o700 });
    if (signal.aborted) startReason = "aborted";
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
      "GIT_CONFIG_GLOBAL",
      "GIT_AUTHOR_NAME",
      "GIT_AUTHOR_EMAIL",
      "GIT_COMMITTER_NAME",
      "GIT_COMMITTER_EMAIL",
      "EMAIL",
      "SSH_AUTH_SOCK",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "NODE_EXTRA_CA_CERTS",
    ])
      if (process.env[key] !== undefined) env[key] = process.env[key];
    if (env.GIT_CONFIG_GLOBAL === undefined) {
      // Git normally reads the XDG config before ~/.gitconfig; preserve both under the isolated HOME.
      const gitConfig = NodePath.join(home, ".gitconfig");
      await NodeFSP.writeFile(
        gitConfig,
        [NodePath.join(hostConfig, "git", "config"), NodePath.join(hostHome, ".gitconfig")]
          .map((path) => `[include]\n\tpath = ${JSON.stringify(path)}\n`)
          .join(""),
        { flag: "wx", mode: 0o600 },
      );
      env.GIT_CONFIG_GLOBAL = gitConfig;
    }
    const configuredRoots: unknown = process.env.AEGIS_SKILL_ROOTS
      ? JSON.parse(process.env.AEGIS_SKILL_ROOTS)
      : [
          NodePath.join(hostConfig, "aegis", "skills"),
          NodePath.join(hostConfig, "beacon-code", "skills"),
          NodePath.join(hostConfig, "opencode", "skills"),
          NodePath.join(hostConfig, "opencode", "skill"),
          NodePath.join(hostHome, ".claude", "skills"),
          NodePath.join(hostHome, ".agents", "skills"),
        ];
    if (
      !Array.isArray(configuredRoots) ||
      configuredRoots.length > 64 ||
      configuredRoots.some((root) => typeof root !== "string" || !NodePath.isAbsolute(root))
    )
      throw new AegisTransportError("protocol");
    const skillRoots: string[] = [];
    for (const root of configuredRoots) {
      try {
        if (!(await NodeFSP.stat(root)).isDirectory()) throw new AegisTransportError("protocol");
        skillRoots.push(root);
      } catch (error) {
        if (
          !process.env.AEGIS_SKILL_ROOTS &&
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        )
          continue;
        throw error;
      }
    }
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
      AEGIS_SKILL_ROOTS: JSON.stringify(skillRoots),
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
    if (signal.aborted) startReason = "aborted";
    signal.throwIfAborted();
    if (!alive()) {
      startReason = "exit";
      throw new RuntimeStartError(startReason);
    }
    await syncCredentials();
    return {
      serverUrl,
      password,
      alive,
      stopped: exitConfirmed,
      stop,
      credentials: async () => {
        if (!stopPromise) await syncCredentials();
        return readCredentials(config.runtimeHome);
      },
    };
  } catch {
    await stop().catch(() => {});
    throw new RuntimeStartError(startReason, exitConfirmed());
  }
}
