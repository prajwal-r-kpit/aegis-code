import * as NodeAssert from "node:assert";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeTest from "node:test";

const runtimeSource = await NodeFSP.readFile(new URL("./runtime.ts", import.meta.url), "utf8");
const stripped = NodeModule.stripTypeScriptTypes(runtimeSource);

async function fixture(output, options = {}) {
  const calls = {
    spawn: [],
    removed: [],
    signals: [],
    mkdir: [],
    opened: [],
    read: [],
    written: [],
    chmod: [],
    timers: [],
  };
  const children = [];
  let session = 0;
  const stat = (path) => ({
    mode: options.insecure === path ? 0o644 : path.endsWith(".json") ? 0o600 : 0o700,
    uid: process.getuid?.(),
    nlink: options.hardlink === path ? 2 : 1,
    dev: 1,
    ino: 1,
    isSymbolicLink: () => options.symlink === path,
    isDirectory: () => !path.endsWith(".json"),
    isFile: () => path.endsWith(".json"),
  });
  const mock = {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 131072 },
    spawn(...args) {
      if (options.throwSpawn) throw new Error("private spawn diagnostic");
      calls.spawn.push(args);
      const child = new NodeEvents.EventEmitter();
      children.push(child);
      child.pid = options.error ? undefined : 123;
      child.stdout = new NodeEvents.EventEmitter();
      child.stdout.resume = () => {};
      child.exitCode = null;
      child.signalCode = null;
      child.kill = (signal) => {
        calls.signals.push(signal);
        if (options.killThrows) throw new Error("private kill diagnostic");
        if (!options.stubborn && (!options.killOnly || signal === "SIGKILL")) {
          queueMicrotask(() => {
            child.signalCode = signal;
            child.emit("exit", null, signal);
          });
        }
        return !options.stubborn;
      };
      queueMicrotask(() => {
        if (options.error) child.emit("error", new Error("private credential diagnostic"));
        else if (options.exit) child.emit("exit", 1);
        else {
          for (const chunk of output) child.stdout.emit("data", Buffer.from(chunk));
          if (options.exitAfterOutput) child.emit("exit", 1);
        }
      });
      return child;
    },
    randomBytes: () => Buffer.alloc(32, 7),
    chmod: async (...args) => {
      calls.chmod.push(args);
    },
    lstat: async (path) => {
      if (options.missing === path) throw new Error("private filesystem diagnostic");
      return stat(path);
    },
    stat: async (path) => {
      if (options.missingSkillRoot === path)
        throw Object.assign(new Error("missing skill directory"), { code: "ENOENT" });
      return stat(path);
    },
    readFile: async (path) => {
      calls.read.push(path);
      if (options.configReadError === path)
        throw Object.assign(new Error("private config diagnostic"), { code: "EACCES" });
      if (options.hostConfigs?.[path] !== undefined) return options.hostConfigs[path];
      throw Object.assign(new Error("missing host config"), { code: "ENOENT" });
    },
    open: async (path, flags) => {
      calls.opened.push([path, flags]);
      return {
        stat: async () => ({ ...stat(path), ino: options.replaced === path ? 2 : 1 }),
        readFile: async () =>
          Buffer.from(
            path.includes("/.config/aegis/")
              ? JSON.stringify({ beacon: { enabled: true }, data: { directory: "private" } })
              : JSON.stringify(
                  path.startsWith("/synthetic/session-") && options.refreshed
                    ? options.refreshed
                    : {
                        accessToken: "synthetic-access",
                        refreshToken: "synthetic-refresh",
                        expiresAt: 100,
                      },
                ),
          ),
        close: async () => {},
      };
    },
    rename: async () => {},
    writeFile: async (...args) => {
      calls.written.push(args);
    },
    mkdir: async (...args) => {
      calls.mkdir.push(args);
    },
    mkdtemp: async () => `/synthetic/session-${++session}`,
    rm: async (...args) => {
      calls.removed.push(args);
    },
    tmpdir: () => "/synthetic",
    homedir: () => "/synthetic/host-home",
    process: {
      env: options.env ?? {},
      platform: options.platform ?? "linux",
      getuid: process.getuid,
    },
    setTimeout: (fn, ms) => {
      calls.timers.push(ms);
      if (options.instantTimeout && ms === 2000) {
        queueMicrotask(fn);
        return undefined;
      }
      return setTimeout(fn, 1);
    },
  };
  const source = stripped
    .replace(
      /^import \* as HostProcess from "@t3tools\/shared\/HostProcess";/m,
      "const HostProcess = { Platform: { defaultValue: () => mock.process.platform } };",
    )
    .replace(
      /^import \* as NodeChildProcess from "node:child_process";/m,
      "const NodeChildProcess = { spawn: mock.spawn };",
    )
    .replace(
      /^import \* as NodeCrypto from "node:crypto";/m,
      "const NodeCrypto = { randomBytes: mock.randomBytes };",
    )
    .replace(
      /^import \* as NodeFS from "node:fs";/m,
      "const NodeFS = { constants: mock.constants };",
    )
    .replace(/^import \* as NodeFSP from "node:fs\/promises";/m, "const NodeFSP = mock;")
    .replace(
      /^import \* as NodeOS from "node:os";/m,
      "const NodeOS = { homedir: mock.homedir, tmpdir: mock.tmpdir, platform: () => mock.process.platform };",
    )
    .replace(
      /^import \{ AegisTransportError \} from "\.\/protocol.ts";/m,
      'class AegisTransportError extends Error { constructor() { super("Beacon transport failed."); } }',
    );
  const token = `__beaconRuntimeMock${Math.random().toString(16).slice(2)}`;
  globalThis[token] = mock;
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(
      `const mock = globalThis[${JSON.stringify(token)}]; const { setTimeout, process } = mock;\n${source}`,
    ).toString("base64")}`
  );
  delete globalThis[token];
  return { ...module, calls, children };
}
const config = { binaryPath: "/synthetic/aegis", runtimeHome: "/synthetic/managed-home" };
const signal = () => new AbortController().signal;
const listening = [
  "private startup log\n",
  "aegis server listening on http://127.",
  "0.0.1:43123\r\n",
];
const sanitized = { message: "Beacon transport failed." };

NodeTest.test(
  "project and parent catalog launches copy only provisioned files into distinct private homes",
  async () => {
    const f = await fixture(listening);
    const project = await f.launchProjectRuntime(config, "/synthetic/project", signal());
    const catalog = await f.launchProjectRuntime(config, config.runtimeHome, signal());
    NodeAssert.strict.equal(project.serverUrl, "http://127.0.0.1:43123/");
    for (const [index, [binary, args, opts]] of f.calls.spawn.entries()) {
      const root = `/synthetic/session-${index + 1}`;
      NodeAssert.strict.equal(binary, config.binaryPath);
      NodeAssert.strict.deepEqual(args, [
        "serve",
        "--mode=yolo",
        "--hostname=127.0.0.1",
        "--port=0",
        `--cwd=${opts.cwd}`,
      ]);
      NodeAssert.strict.equal(opts.env.HOME, `${root}/home`);
      NodeAssert.strict.equal(opts.env.USERPROFILE, opts.env.HOME);
      NodeAssert.strict.equal(opts.env.XDG_CONFIG_HOME, `${root}/home/.config`);
      NodeAssert.strict.equal(opts.env.XDG_DATA_HOME, `${root}/home/.local/share`);
      NodeAssert.strict.equal(opts.env.BEACON_CONFIG_HOME, `${root}/home/.config/beacon`);
      NodeAssert.strict.equal(opts.env.AEGIS_DATA_DIRECTORY, root);
      NodeAssert.strict.deepEqual(JSON.parse(opts.env.AEGIS_SKILL_ROOTS), [
        "/synthetic/host-home/.config/aegis/skills",
        "/synthetic/host-home/.config/beacon-code/skills",
        "/synthetic/host-home/.config/opencode/skills",
        "/synthetic/host-home/.config/opencode/skill",
        "/synthetic/host-home/.claude/skills",
        "/synthetic/host-home/.agents/skills",
      ]);
      for (const key of [
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "XDG_RUNTIME_DIR",
        "TMPDIR",
        "TMP",
        "TEMP",
        "APPDATA",
        "LOCALAPPDATA",
      ])
        NodeAssert.strict.ok(opts.env[key].startsWith(`${root}`));
      NodeAssert.strict.equal(opts.env.AEGIS_BEACON_CLUSTER, "ade");
      NodeAssert.strict.equal(opts.env.BEACON_TOKEN, undefined);
      NodeAssert.strict.equal(opts.env.ANTHROPIC_API_KEY, undefined);
      NodeAssert.strict.equal(opts.shell, false);
      NodeAssert.strict.equal(opts.detached, false);
      NodeAssert.strict.deepEqual(opts.stdio, ["ignore", "pipe", "ignore"]);
    }
    NodeAssert.strict.match(project.password, /^[0-9a-f]{64}$/);
    NodeAssert.strict.equal(f.calls.spawn[0][2].env.AEGIS_SERVER_PASSWORD, project.password);
    NodeAssert.strict.deepEqual(
      f.calls.opened.slice(0, 2).map(([path]) => path),
      [
        `${config.runtimeHome}/.config/aegis/.aegis.json`,
        `${config.runtimeHome}/.config/beacon/beacon-code/platform-credentials.json`,
      ],
    );
    for (const [, flags] of f.calls.opened) NodeAssert.strict.equal(flags, 131072);
    for (const [path, , opts] of f.calls.written) {
      NodeAssert.strict.match(
        path,
        /^\/synthetic\/session-[12]\/home\/(\.gitconfig|\.config\/(aegis\/\.aegis\.json|beacon\/beacon-code\/platform-credentials\.json))$/,
      );
      NodeAssert.strict.deepEqual(opts, { flag: "wx", mode: 0o600 });
    }
    for (const [, opts] of f.calls.mkdir) NodeAssert.strict.equal(opts.mode, 0o700);
    NodeAssert.strict.equal(project.alive(), true);
    await Promise.all([project.stop(), project.stop(), catalog.stop()]);
    NodeAssert.strict.equal(project.alive(), false);
    NodeAssert.strict.deepEqual(f.calls.signals, ["SIGTERM", "SIGTERM"]);
    NodeAssert.strict.equal(f.calls.removed.length, 2);
  },
);

NodeTest.test("uses configured global roots while keeping the runtime home private", async () => {
  const f = await fixture(listening, {
    env: { AEGIS_SKILL_ROOTS: JSON.stringify(["/synthetic/team-skills"]) },
  });
  const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
  NodeAssert.strict.deepEqual(JSON.parse(f.calls.spawn[0][2].env.AEGIS_SKILL_ROOTS), [
    "/synthetic/team-skills",
  ]);
  NodeAssert.strict.equal(f.calls.spawn[0][2].env.HOME, "/synthetic/session-1/home");
  await runtime.stop();
});

NodeTest.test("imports only global MCP servers with Aegis and XDG precedence", async () => {
  const legacy = { command: "legacy-tool", disabled: true };
  const current = { command: "aegis-tool", args: ["--stdio"], env: ["TOKEN=synthetic"] };
  for (const [settings, active] of [
    [{}, "/synthetic/host-home/.aegis.json"],
    [{ XDG_CONFIG_HOME: "/synthetic/xdg" }, "/synthetic/xdg/aegis/.aegis.json"],
    [{ HOME: "/synthetic/user" }, "/synthetic/user/.config/aegis/.aegis.json"],
  ]) {
    const host = settings.HOME ?? "/synthetic/host-home";
    const f = await fixture(listening, {
      env: settings,
      hostConfigs: {
        [`${host}/.beacon-code.json`]: JSON.stringify({
          mcpServers: { shared: legacy, legacy },
        }),
        [`${host}/.config/aegis/.aegis.json`]: JSON.stringify({
          mcpServers: { fallback: legacy },
        }),
        [active]: JSON.stringify({
          mcpServers: { Shared: current },
          providers: { anthropic: { apiKey: "synthetic-do-not-import" } },
          beacon: { enabled: false },
          data: { directory: "host-data-do-not-import" },
        }),
      },
    });
    const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
    try {
      const [, contents, opts] = f.calls.written.find(([path]) =>
        path.endsWith("/.config/aegis/.aegis.json"),
      );
      const imported = JSON.parse(contents.toString());
      NodeAssert.strict.deepEqual(imported, {
        beacon: { enabled: true },
        data: { directory: "private" },
        mcpServers: { shared: current, legacy },
      });
      NodeAssert.strict.deepEqual(opts, { flag: "wx", mode: 0o600 });
      NodeAssert.strict.equal(f.calls.spawn[0][2].env.HOME, "/synthetic/session-1/home");
      NodeAssert.strict.equal(f.calls.read.includes("/synthetic/project/.aegis.json"), false);
    } finally {
      await runtime.stop();
    }
  }
});

NodeTest.test(
  "imports legacy-only MCP configuration and rejects unreadable or malformed config",
  async () => {
    const path = "/synthetic/host-home/.beacon-code.json";
    const f = await fixture(listening, {
      hostConfigs: { [path]: JSON.stringify({ mcpServers: { legacy: { command: "tool" } } }) },
    });
    const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
    try {
      const [, contents] = f.calls.written.find(([file]) => file.endsWith("/aegis/.aegis.json"));
      NodeAssert.strict.deepEqual(JSON.parse(contents.toString()).mcpServers, {
        legacy: { command: "tool" },
      });
    } finally {
      await runtime.stop();
    }
    for (const options of [
      { configReadError: path },
      ...["not-json", "[]", '{"mcpServers":[]}'].map((contents) => ({
        hostConfigs: { [path]: contents },
      })),
    ]) {
      const invalid = await fixture(listening, options);
      await NodeAssert.strict.rejects(
        invalid.launchProjectRuntime(config, "/synthetic/project", signal()),
        { ...sanitized, reason: "managed-home" },
      );
      NodeAssert.strict.equal(invalid.calls.spawn.length, 0);
      NodeAssert.strict.equal(invalid.calls.removed.at(-1)[0], "/synthetic/session-1");
    }
  },
);

NodeTest.test(
  "configured MCP inventory is passive and exposes only names, transport and enabled",
  async () => {
    const secretFields = {
      command: "synthetic-secret-command",
      args: ["synthetic-secret-argument"],
      env: { TOKEN: "synthetic-secret-env" },
      cwd: "/synthetic-secret-cwd",
      token: "synthetic-secret-token",
      url: "https://synthetic-secret-url.invalid/?token=secret",
      headers: { Authorization: "synthetic-secret-header" },
    };
    const f = await fixture([], {
      hostConfigs: {
        "/synthetic/host-home/.beacon-code.json": JSON.stringify({
          mcpServers: {
            Shared: { command: "legacy" },
            Legacy: { command: "tool", disabled: true },
          },
        }),
        "/synthetic/host-home/.aegis.json": JSON.stringify({
          mcpServers: {
            Shared: { ...secretFields, type: "stdio" },
            Events: { ...secretFields, transport: "sse", disabled: true },
            Remote: { ...secretFields, type: "http", enabled: false },
            Inferred: { url: secretFields.url },
            Local: { command: secretFields.command },
            Future: { ...secretFields, type: "future" },
            Empty: {},
          },
        }),
      },
    });
    const inventory = await f.readConfiguredMcpInventory();
    NodeAssert.strict.deepEqual(inventory, {
      mcpServers: [
        { name: "shared", transport: "stdio", enabled: true },
        { name: "legacy", transport: "stdio", enabled: false },
        { name: "events", transport: "sse", enabled: false },
        { name: "remote", transport: "http", enabled: false },
        { name: "inferred", transport: "http", enabled: true },
        { name: "local", transport: "stdio", enabled: true },
        { name: "future", transport: "unknown", enabled: true },
        { name: "empty", transport: "unknown", enabled: true },
      ],
    });
    NodeAssert.strict.doesNotMatch(
      JSON.stringify(inventory),
      /synthetic-secret|command|args|env|url|headers|cwd|token/,
    );
    const bounded = await fixture([], {
      hostConfigs: {
        "/synthetic/host-home/.aegis.json": JSON.stringify({
          mcpServers: Object.fromEntries(
            Array.from({ length: 128 }, (_, index) => [
              index === 0 ? "n".repeat(512) : `server-${index}`,
              {},
            ]),
          ),
        }),
      },
    });
    const boundedInventory = await bounded.readConfiguredMcpInventory();
    NodeAssert.strict.equal(boundedInventory.mcpServers.length, 128);
    NodeAssert.strict.equal(boundedInventory.mcpServers[0].name.length, 512);
    NodeAssert.strict.deepEqual(bounded.calls.spawn, []);
    NodeAssert.strict.deepEqual(f.calls.spawn, []);
    NodeAssert.strict.deepEqual(f.calls.opened, []);
    NodeAssert.strict.deepEqual(f.calls.written, []);
    NodeAssert.strict.deepEqual(f.calls.mkdir, []);
  },
);

NodeTest.test(
  "configured MCP inventory shares host home resolution and config precedence",
  async () => {
    for (const [env, path] of [
      [
        { HOME: "/synthetic/user", USERPROFILE: "/synthetic/ignored" },
        "/synthetic/user/.aegis.json",
      ],
      [{ USERPROFILE: "/synthetic/windows" }, "/synthetic/windows/.config/aegis/.aegis.json"],
      [{ XDG_CONFIG_HOME: "/synthetic/xdg" }, "/synthetic/xdg/aegis/.aegis.json"],
    ]) {
      const f = await fixture([], {
        env,
        hostConfigs: {
          "/synthetic/host-home/.config/aegis/.aegis.json": JSON.stringify({
            mcpServers: { ignored: {} },
          }),
          [path]: JSON.stringify({ MCPServers: { Chosen: { type: "sse" } } }),
        },
      });
      NodeAssert.strict.deepEqual(await f.readConfiguredMcpInventory(), {
        mcpServers: [{ name: "chosen", transport: "sse", enabled: true }],
      });
      NodeAssert.strict.deepEqual(f.calls.spawn, []);
    }
  },
);

NodeTest.test(
  "configured MCP inventory returns an empty list or a generic warning without spawning",
  async () => {
    const absent = await fixture([]);
    NodeAssert.strict.deepEqual(await absent.readConfiguredMcpInventory(), { mcpServers: [] });
    NodeAssert.strict.deepEqual(absent.calls.spawn, []);
    const path = "/synthetic/host-home/.aegis.json";
    for (const options of [
      { configReadError: path },
      ...[
        "private-invalid-json",
        "[]",
        '{"mcpServers":[]}',
        '{"mcpServers":{"invalid":null}}',
        '{"mcpServers":{"":{}}}',
        JSON.stringify({
          mcpServers: Object.fromEntries(
            Array.from({ length: 129 }, (_, i) => [`server-${i}`, {}]),
          ),
        }),
        ...[
          "n".repeat(513),
          "control\u0001name",
          "sk-synthetic-secret",
          "ghp_synthetic-secret",
          "github_pat_synthetic-secret",
          "Bearer synthetic-secret",
          "token=synthetic-secret",
          "password:synthetic-secret",
          "https://user:password@example.invalid",
          "eyJsynthetic.payload.signature",
        ].map((name) => JSON.stringify({ mcpServers: { [name]: {} } })),
      ].map((contents) => ({
        hostConfigs: { [path]: contents },
      })),
    ]) {
      const f = await fixture([], options);
      NodeAssert.strict.deepEqual(await f.readConfiguredMcpInventory(), {
        mcpServers: [],
        mcpServersWarning:
          "Configured MCP servers could not be read. Check the host MCP configuration.",
      });
      NodeAssert.strict.deepEqual(f.calls.spawn, []);
      NodeAssert.strict.deepEqual(f.calls.written, []);
    }
  },
);

NodeTest.test("catalog startup does not read or import host MCP configuration", async () => {
  const path = "/synthetic/host-home/.aegis.json";
  for (const options of [
    { configReadError: path },
    { hostConfigs: { [path]: JSON.stringify({ mcpServers: { blocked: { command: "tool" } } }) } },
  ]) {
    const f = await fixture(listening, options);
    const runtime = await f.launchProjectRuntime(
      { ...config, importMcpServers: false },
      config.runtimeHome,
      signal(),
    );
    try {
      NodeAssert.strict.deepEqual(f.calls.read, []);
      const managed = f.calls.written.find(([file]) => file.endsWith("/aegis/.aegis.json"));
      NodeAssert.strict.equal(JSON.parse(managed[1].toString()).mcpServers, undefined);
      NodeAssert.strict.equal(runtime.serverUrl, "http://127.0.0.1:43123/");
    } finally {
      await runtime.stop();
    }
  }
});

NodeTest.test("skips absent default skill roots and rejects invalid explicit roots", async () => {
  const f = await fixture(listening, {
    missingSkillRoot: "/synthetic/host-home/.config/aegis/skills",
  });
  const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
  NodeAssert.strict.equal(JSON.parse(f.calls.spawn[0][2].env.AEGIS_SKILL_ROOTS).length, 5);
  await runtime.stop();
  for (const roots of ["not-json", '["relative"]', "null", '["/synthetic/missing"]']) {
    const invalid = await fixture(listening, {
      env: { AEGIS_SKILL_ROOTS: roots },
      missingSkillRoot: "/synthetic/missing",
    });
    await NodeAssert.strict.rejects(
      invalid.launchProjectRuntime(config, "/synthetic/project", signal()),
      sanitized,
    );
    NodeAssert.strict.equal(invalid.calls.spawn.length, 0);
  }
});

NodeTest.test("copies child refreshes back before deleting the isolated session home", async () => {
  const refreshed = {
    accessToken: "synthetic-new",
    refreshToken: "synthetic-refresh",
    expiresAt: 200,
  };
  const f = await fixture(listening, { refreshed });
  const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
  const writes = f.calls.written.filter(([path]) => path.endsWith(".tmp"));
  NodeAssert.strict.equal(writes.length, 1);
  NodeAssert.strict.deepEqual(JSON.parse(writes[0][1]), refreshed);
  NodeAssert.strict.deepEqual(writes[0][2], { flag: "wx", mode: 0o600 });
  await runtime.stop();
  NodeAssert.strict.equal(f.calls.written.filter(([path]) => path.endsWith(".tmp")).length, 2);
  NodeAssert.strict.equal(f.calls.removed.at(-1)[0], "/synthetic/session-1");
});

NodeTest.test("does not copy stale refreshes or credentials for a different login", async () => {
  for (const refreshed of [
    { accessToken: "synthetic-stale", refreshToken: "synthetic-refresh", expiresAt: 99 },
    { accessToken: "synthetic-other", refreshToken: "other-refresh", expiresAt: 200 },
  ]) {
    const f = await fixture(listening, { refreshed });
    const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
    await runtime.stop();
    NodeAssert.strict.equal(f.calls.written.filter(([path]) => path.endsWith(".tmp")).length, 0);
  }
});

NodeTest.test(
  "forwards GitHub authentication and keyring access without inheriting provider credentials",
  async () => {
    const inherited = {
      PATH: "/synthetic/bin",
      GIT_AUTHOR_NAME: "Synthetic Author",
      GIT_AUTHOR_EMAIL: "author@synthetic.invalid",
      GIT_COMMITTER_NAME: "Synthetic Committer",
      GIT_COMMITTER_EMAIL: "committer@synthetic.invalid",
      EMAIL: "fallback@synthetic.invalid",
      SSH_AUTH_SOCK: "/synthetic/ssh-agent",
      GH_TOKEN: "synthetic-gh-token",
      GITHUB_TOKEN: "synthetic-github-token",
      GH_ENTERPRISE_TOKEN: "synthetic-enterprise-token",
      GITHUB_ENTERPRISE_TOKEN: "synthetic-github-enterprise-token",
      GH_HOST: "github.synthetic.invalid",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/synthetic/keyring-bus",
      HTTP_PROXY: "http://synthetic-proxy.invalid:8080",
      HTTPS_PROXY: "http://synthetic-proxy.invalid:8080",
      ALL_PROXY: "socks5://synthetic-proxy.invalid:1080",
      NO_PROXY: "localhost,127.0.0.1",
      http_proxy: "http://synthetic-lowercase.invalid:8080",
      https_proxy: "http://synthetic-lowercase.invalid:8080",
      all_proxy: "socks5://synthetic-lowercase.invalid:1080",
      no_proxy: "localhost,127.0.0.1",
      SSL_CERT_FILE: "/synthetic/corporate-ca.pem",
      SSL_CERT_DIR: "/synthetic/certificates",
      NODE_EXTRA_CA_CERTS: "/synthetic/node-ca.pem",
    };
    for (const [platform, settings, expected] of [
      [
        "linux",
        { GH_CONFIG_DIR: "/synthetic/custom-gh", XDG_CONFIG_HOME: "/synthetic/config" },
        "/synthetic/custom-gh",
      ],
      ["linux", { XDG_CONFIG_HOME: "/synthetic/config" }, "/synthetic/config/gh"],
      ["linux", { HOME: "/synthetic/user" }, "/synthetic/user/.config/gh"],
      ["linux", {}, "/synthetic/host-home/.config/gh"],
      ["win32", { AppData: "/synthetic/appdata" }, "/synthetic/appdata/GitHub CLI"],
      ["win32", { APPDATA: "/synthetic/appdata" }, "/synthetic/appdata/GitHub CLI"],
      [
        "win32",
        { APPDATA: "/synthetic/appdata", XDG_CONFIG_HOME: "/synthetic/config" },
        "/synthetic/config/gh",
      ],
    ]) {
      const f = await fixture(listening, {
        platform,
        env: {
          ...inherited,
          ...settings,
          BEACON_TOKEN: "synthetic-beacon-token",
          ANTHROPIC_API_KEY: "synthetic-provider-key",
          AEGIS_SERVER_PASSWORD: "synthetic-host-password",
          XDG_RUNTIME_DIR: "/synthetic/host-runtime",
        },
      });
      const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
      try {
        const env = f.calls.spawn[0][2].env;
        for (const [key, value] of Object.entries(inherited))
          NodeAssert.strict.equal(env[key], value);
        NodeAssert.strict.equal(env.GH_CONFIG_DIR, expected);
        NodeAssert.strict.equal(env.GIT_CONFIG_GLOBAL, "/synthetic/session-1/home/.gitconfig");
        const hostHome = settings.HOME ?? "/synthetic/host-home";
        const hostConfig = settings.XDG_CONFIG_HOME ?? `${hostHome}/.config`;
        NodeAssert.strict.deepEqual(
          f.calls.written.find(([path]) => path === env.GIT_CONFIG_GLOBAL),
          [
            env.GIT_CONFIG_GLOBAL,
            `[include]\n\tpath = "${hostConfig}/git/config"\n[include]\n\tpath = "${hostHome}/.gitconfig"\n`,
            { flag: "wx", mode: 0o600 },
          ],
        );
        NodeAssert.strict.equal(env.BEACON_TOKEN, undefined);
        NodeAssert.strict.equal(env.ANTHROPIC_API_KEY, undefined);
        NodeAssert.strict.equal(env.AEGIS_SERVER_PASSWORD, runtime.password);
        NodeAssert.strict.equal(env.HOME, "/synthetic/session-1/home");
        NodeAssert.strict.equal(env.XDG_RUNTIME_DIR, "/synthetic/session-1/runtime");
      } finally {
        await runtime.stop();
      }
    }
    const f = await fixture(listening, { env: { XDG_RUNTIME_DIR: "/synthetic/host-runtime" } });
    const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
    try {
      const env = f.calls.spawn[0][2].env;
      NodeAssert.strict.equal(
        env.DBUS_SESSION_BUS_ADDRESS,
        "unix:path=/synthetic/host-runtime/bus",
      );
      NodeAssert.strict.equal(env.GH_TOKEN, undefined);
      NodeAssert.strict.equal(env.GITHUB_TOKEN, undefined);
    } finally {
      await runtime.stop();
    }
  },
);

NodeTest.test(
  "preserves an explicitly configured global Git config without writing a replacement",
  async () => {
    for (const globalConfig of ["/synthetic/custom-gitconfig", ""]) {
      const f = await fixture(listening, { env: { GIT_CONFIG_GLOBAL: globalConfig } });
      const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
      try {
        NodeAssert.strict.equal(f.calls.spawn[0][2].env.GIT_CONFIG_GLOBAL, globalConfig);
        NodeAssert.strict.equal(
          f.calls.written.some(([path]) => path.endsWith("/.gitconfig")),
          false,
        );
      } finally {
        await runtime.stop();
      }
    }
  },
);

NodeTest.test(
  "rejects unsafe managed sources without spawning or exposing filesystem diagnostics",
  async () => {
    for (const path of [
      config.runtimeHome,
      `${config.runtimeHome}/.config`,
      `${config.runtimeHome}/.config/aegis`,
      `${config.runtimeHome}/.config/aegis/.aegis.json`,
      `${config.runtimeHome}/.config/beacon`,
      `${config.runtimeHome}/.config/beacon/beacon-code`,
      `${config.runtimeHome}/.config/beacon/beacon-code/platform-credentials.json`,
    ]) {
      for (const option of ["symlink", "insecure", "missing"]) {
        const f = await fixture(listening, { [option]: path });
        await NodeAssert.strict.rejects(
          f.launchProjectRuntime(config, "/synthetic/project", signal()),
          {
            ...sanitized,
            reason: "managed-home",
          },
        );
        NodeAssert.strict.equal(f.calls.spawn.length, 0);
        NodeAssert.strict.equal(f.calls.removed.length, 1);
      }
    }
    for (const option of ["hardlink", "replaced"]) {
      const f = await fixture(listening, {
        [option]: `${config.runtimeHome}/.config/aegis/.aegis.json`,
      });
      await NodeAssert.strict.rejects(
        f.launchProjectRuntime(config, "/synthetic/project", signal()),
        {
          ...sanitized,
          reason: "managed-home",
        },
      );
      NodeAssert.strict.equal(f.calls.spawn.length, 0);
    }
  },
);

NodeTest.test("bounds stdout and accepts only the fixed loopback listening line", async () => {
  for (const output of [
    ["aegis server listening on http://remote.invalid:1234\n"],
    ["diagnostic http://127.0.0.1:1234\n"],
    ["aegis server listening on http://127.0.0.1:0\n"],
    ["aegis server listening on http://127.0.0.1:65536\n"],
    ["aegis server listening on http://127.0.0.1:1234/path\n"],
    ["x".repeat(65537)],
  ]) {
    const f = await fixture(output);
    await NodeAssert.strict.rejects(
      f.launchProjectRuntime(config, "/synthetic/project", signal()),
      sanitized,
    );
    NodeAssert.strict.deepEqual(f.calls.signals, ["SIGTERM"]);
    NodeAssert.strict.equal(f.calls.removed.length, 1);
  }
});

NodeTest.test(
  "tracks exit and errors including startup failure and never reports an exited runtime alive",
  async () => {
    for (const options of [
      { error: true },
      { exit: true },
      { throwSpawn: true },
      { exitAfterOutput: true },
    ]) {
      const f = await fixture(listening, options);
      await NodeAssert.strict.rejects(
        f.launchProjectRuntime(config, "/synthetic/project", signal()),
        {
          ...sanitized,
          reason: options.error || options.throwSpawn ? "spawn" : "exit",
        },
      );
      NodeAssert.strict.equal(f.calls.removed.length, 1);
      NodeAssert.strict.deepEqual(f.calls.signals, []);
    }
    const f = await fixture(listening);
    const runtime = await f.launchProjectRuntime(config, "/synthetic/project", signal());
    f.children[0].emit("error", new Error("private error"));
    NodeAssert.strict.equal(runtime.alive(), false);
    await runtime.stop();
    NodeAssert.strict.deepEqual(f.calls.signals, ["SIGTERM"]);
    const exited = await fixture(listening);
    const dead = await exited.launchProjectRuntime(config, "/synthetic/project", signal());
    exited.children[0].emit("exit", 1);
    NodeAssert.strict.equal(dead.alive(), false);
    await dead.stop();
    NodeAssert.strict.deepEqual(exited.calls.signals, []);
  },
);

NodeTest.test("startup reason survives credential cleanup failure after process exit", async () => {
  const f = await fixture(["x".repeat(65537)], { refreshed: {} });
  await NodeAssert.strict.rejects(f.launchProjectRuntime(config, "/synthetic/project", signal()), {
    ...sanitized,
    reason: "output",
    cleanupCompleted: true,
  });
  NodeAssert.strict.deepEqual(f.calls.signals, ["SIGTERM"]);
  NodeAssert.strict.equal(f.calls.removed.at(-1)[0], "/synthetic/session-1");
});

NodeTest.test(
  "startup reason survives unsuccessful termination without live home deletion",
  async () => {
    const f = await fixture(["x".repeat(65537)], { stubborn: true, instantTimeout: true });
    await NodeAssert.strict.rejects(
      f.launchProjectRuntime(config, "/synthetic/project", signal()),
      {
        ...sanitized,
        reason: "output",
        cleanupCompleted: false,
      },
    );
    NodeAssert.strict.deepEqual(f.calls.signals, ["SIGTERM", "SIGKILL"]);
    NodeAssert.strict.equal(f.calls.removed.length, 0);
  },
);

NodeTest.test(
  "escalates after two seconds and retains temp files unless process exit is confirmed",
  async () => {
    const killed = await fixture(listening, { killOnly: true });
    const runtime = await killed.launchProjectRuntime(config, "/synthetic/project", signal());
    await runtime.stop();
    NodeAssert.strict.deepEqual(killed.calls.signals, ["SIGTERM", "SIGKILL"]);
    NodeAssert.strict.equal(killed.calls.removed.length, 1);
    NodeAssert.strict.deepEqual(killed.calls.timers.slice(-2), [2000, 2000]);
    for (const options of [{ stubborn: true }, { killThrows: true }]) {
      const f = await fixture(listening, options);
      const owned = await f.launchProjectRuntime(config, "/synthetic/project", signal());
      await NodeAssert.strict.rejects(owned.stop(), sanitized);
      await NodeAssert.strict.rejects(owned.stop(), sanitized);
      NodeAssert.strict.deepEqual(f.calls.signals, ["SIGTERM", "SIGKILL"]);
      NodeAssert.strict.equal(f.calls.removed.length, 0);
    }
    const startup = await fixture([], { stubborn: true });
    await NodeAssert.strict.rejects(
      startup.launchProjectRuntime(config, "/synthetic/project", signal()),
      sanitized,
    );
    NodeAssert.strict.deepEqual(startup.calls.signals, ["SIGTERM", "SIGKILL"]);
    NodeAssert.strict.equal(startup.calls.removed.length, 0);
  },
);

NodeTest.test("cleans up aborted startup and rejects relative paths without spawning", async () => {
  const f = await fixture([]);
  const controller = new AbortController();
  const pending = f.launchProjectRuntime(config, "/synthetic/project", controller.signal);
  queueMicrotask(() => controller.abort());
  await NodeAssert.strict.rejects(pending, sanitized);
  NodeAssert.strict.equal(f.calls.removed.length, 1);
  NodeAssert.strict.equal(f.calls.spawn.length, 0);
  for (const [settings, cwd] of [
    [{ ...config, binaryPath: "relative" }, "/project"],
    [{ ...config, runtimeHome: "relative" }, "/project"],
    [config, "relative"],
  ])
    await NodeAssert.strict.rejects(f.launchProjectRuntime(settings, cwd, signal()), sanitized);
});

NodeTest.test(
  "adapter retains startup stages in safe diagnostics without exposing native errors",
  async () => {
    const adapter = await NodeFSP.readFile(new URL("./adapter.ts", import.meta.url), "utf8");
    const source = adapter.slice(
      adapter.indexOf("const safeError"),
      adapter.indexOf("export function checkPolicy"),
    );
    const { operation, RuntimeStartError, warnings } = await import(
      `data:text/javascript;base64,${Buffer.from(`
      class AegisTransportError extends Error { constructor() { super("Beacon transport failed."); this.code = "transport"; } }
      class RuntimeStartError extends AegisTransportError { constructor(reason, cleanupCompleted) { super(); this.reason = reason; this.cleanupCompleted = cleanupCompleted; } }
      const warnings = [];
      const BEACON_PROVIDER = "beacon";
      const Adapter = { ProviderAdapterProtocolError: class extends Error { constructor(fields) { super(); Object.assign(this, fields); } } };
      const Effect = {
        tryPromise: ({ catch: onError }) => ({ pipe: (tap) => (error) => { const mapped = onError(error); tap(mapped); return mapped; } }),
        tapError: (fn) => fn,
        logWarning: (...args) => warnings.push(args),
        void: undefined,
      };
      ${NodeModule.stripTypeScriptTypes(source)}
      export { operation, RuntimeStartError, warnings };
    `).toString("base64")}`
    );
    const map = operation(() => {}, "beacon_runtime");
    for (const stage of ["managed-home", "spawn", "exit", "timeout", "output", "aborted"]) {
      const error = new RuntimeStartError(stage, false);
      error.message = "synthetic-private-token";
      const mapped = map(error);
      NodeAssert.strict.equal(mapped.reason, "beacon_runtime");
      NodeAssert.strict.equal(mapped.startupStage, stage);
      NodeAssert.strict.equal(
        mapped.detail,
        `Beacon project runtime startup failed at ${stage}; cleanup completed: false.`,
      );
    }
    NodeAssert.strict.equal(
      map(new Error("synthetic-private-token")).detail,
      "Beacon transport failed.",
    );
    NodeAssert.strict.doesNotMatch(JSON.stringify(warnings), /synthetic-private-token/);
    NodeAssert.strict.equal(warnings.length, 7);
  },
);

NodeTest.test("shared failure rendering exposes only fixed Beacon startup guidance", async () => {
  const failure = await NodeFSP.readFile(
    new URL("../../../provider-core/src/server/failure.ts", import.meta.url),
    "utf8",
  );
  const source = failure.slice(
    failure.indexOf("const PROVIDER_FAILURE_REASONS"),
    failure.indexOf("// Only the structured status"),
  );
  const { curatedCauseMessages } = await import(
    `data:text/javascript;base64,${Buffer.from(`
      const Cause = { isCause: () => false };
      const PROVIDER_FAILURE_CATEGORIES = {};
      ${NodeModule.stripTypeScriptTypes(source)}
      export { curatedCauseMessages };
    `).toString("base64")}`
  );
  const base = {
    _tag: "ProviderAdapterProtocolError",
    driver: "beacon",
    reason: "beacon_runtime",
    detail: "synthetic-private-token",
  };
  for (const startupStage of ["managed-home", "spawn", "exit", "timeout", "output", "aborted"]) {
    const { known } = curatedCauseMessages({ ...base, startupStage });
    NodeAssert.strict.match(
      known,
      /^Beacon could not launch the project's isolated Aegis runtime: /,
    );
    NodeAssert.strict.doesNotMatch(known, /synthetic-private-token/);
  }
  for (const startupStage of [undefined, "synthetic-private-token", "toString"])
    NodeAssert.strict.equal(
      curatedCauseMessages({ ...base, startupStage }).known,
      "Beacon could not launch the project's isolated Aegis runtime.",
    );
  NodeAssert.strict.equal(
    curatedCauseMessages({ ...base, driver: "codex", startupStage: "timeout" }).known,
    undefined,
  );
});

NodeTest.test("adapter identity, model validation and permissions fail closed", async () => {
  const adapter = await NodeFSP.readFile(new URL("./adapter.ts", import.meta.url), "utf8");
  NodeAssert.strict.doesNotThrow(() => NodeModule.stripTypeScriptTypes(adapter));
  NodeAssert.strict.match(adapter, /nativeThreadId: scope\(native.id\)/);
  NodeAssert.strict.match(
    adapter,
    /JSON.stringify\(\[instanceId, input.providerSessionId, native\]\)/,
  );
  NodeAssert.strict.match(adapter, /scope\(permission.id\)/);
  NodeAssert.strict.match(adapter, /owned && !owned.alive\(\)/);
  NodeAssert.strict.match(adapter, /!active \|\| !permissionSupported\(permission.action\)/);
  NodeAssert.strict.doesNotMatch(adapter, /decision: "acceptAlways"|reply: "always"/);
  const functions = adapter.slice(
    adapter.indexOf("export const permissionSupported"),
    adapter.indexOf("const ref"),
  );
  const { permissionSupported, permissionReply } = await import(
    `data:text/javascript;base64,${Buffer.from(
      `class AegisTransportError extends Error {}\n${NodeModule.stripTypeScriptTypes(functions)}`,
    ).toString("base64")}`
  );
  for (const action of ["execute", "write", "create", "update", "delete", "fetch"])
    NodeAssert.strict.equal(permissionSupported(action), true);
  for (const action of ["read", "network", "unknown", "", "Execute"])
    NodeAssert.strict.equal(permissionSupported(action), false);
  NodeAssert.strict.equal(permissionReply("accept"), "once");
  NodeAssert.strict.equal(permissionReply("decline"), "reject");
  for (const decision of ["acceptAlways", "acceptForSession", "cancel", "unknown", undefined])
    NodeAssert.strict.throws(() => permissionReply(decision));
  const validation = adapter.slice(
    adapter.indexOf("export function normalizeVariant"),
    adapter.indexOf("export function runtimePassword"),
  );
  const { validateCatalog } = await import(
    `data:text/javascript;base64,${Buffer.from(
      `const Models = {}; const decode = (_, value) => value; class AegisTransportError extends Error {}\n${NodeModule.stripTypeScriptTypes(validation)}`,
    ).toString("base64")}`
  );
  const settings = { customModels: ["one", "two"] };
  const models = [
    { id: "one", provider: "beacon", variants: [] },
    { id: "two", provider: "beacon", variants: [] },
  ];
  NodeAssert.strict.equal(
    validateCatalog(settings, { models, current: { id: "two" } }).models.length,
    2,
  );
  for (const catalog of [
    { models: [models[0]], current: { id: "one" } },
    { models: [...models, models[0]], current: { id: "one" } },
    { models: [models[0], { ...models[1], provider: "other" }], current: { id: "one" } },
    { models, current: { id: "unexpected" } },
  ])
    NodeAssert.strict.throws(() => validateCatalog(settings, catalog));
});
