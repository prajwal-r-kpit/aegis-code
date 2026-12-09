import * as NodeAssert from "node:assert/strict";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import * as NodeTest from "node:test";

const serverRequire = NodeModule.createRequire(new URL("../../package.json", import.meta.url));
const dataModule = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
NodeModule.registerHooks({
  resolve(specifier, context, next) {
    // A catalog probe must not launch a login shell in this corporate-laptop proof.
    if (specifier === "../os-jank.ts")
      return next(
        dataModule(`import * as Effect from ${JSON.stringify(NodeURL.pathToFileURL(serverRequire.resolve("effect/Effect")).href)};
export const refreshPathFromLoginShell = () => Effect.void;
export const refreshWindowsPath = () => Effect.void;`),
        context,
      );
    try {
      return next(specifier, context);
    } catch {
      return next(NodeURL.pathToFileURL(serverRequire.resolve(specifier)).href, context);
    }
  },
});
const Effect = await import("effect/Effect");
const Layer = await import("effect/Layer");
const Context = await import("effect/Context");
const FileSystem = await import("effect/FileSystem");
const Path = await import("effect/Path");
const ChildProcessSpawner = await import("effect/process/ChildProcessSpawner");
const InstanceRegistry = await import("../provider/ProviderInstanceRegistry.ts");
const InstanceMutator = await import("../provider/ProviderInstanceRegistryMutator.ts");
const ProviderRegistry = await import("../provider/ProviderRegistry.ts");
const ModelManifest = await import("../provider/ModelManifest.ts");
const ServerConfig = await import("../config.ts");
const ServerSettings = await import("../serverSettings.ts");
const LatestVersions =
  await import("../../../../packages/provider-core/src/server/ProviderLatestVersions.ts");
const HostProcess = await import("@t3tools/shared/HostProcess");
const { BeaconDriver } = await import("../../../../packages/provider-beacon/src/server/driver.ts");
const { ProviderHost } = await import("@t3tools/provider-core/server/ProviderHost");
const BeaconService = await import("./BeaconService.ts");
const BeaconPlatform = await import("./BeaconPlatform.ts");
const ServerSecretStore = await import("../auth/ServerSecretStore.ts");
const ProjectionStore = await import("../orchestration-v2/ProjectionStore.ts");
const Sessions = await import("../orchestration-v2/ProviderSessionManager.ts");
const Digest = await import("effect/crypto/Digest");
const Option = await import("effect/Option");
const PlatformError = await import("effect/PlatformError");
const { SpawnExecutableResolution } = await import("@t3tools/shared/shell");
const { BeaconClient } = await import("./protocol.mjs");
const { AegisClient } = await import("./aegisProtocol.mjs");

NodeTest.test(
  "managed Beacon catalog is ready through the real mutable and publication registries",
  async () => {
    const originalFetch = globalThis.fetch;
    const models = ["chat-one", "chat-two"].map((id) => ({
      id,
      name: id,
      provider: "beacon",
      contextWindow: 100,
      maxOutputTokens: 10,
      canReason: false,
      variants: [],
      supportsAttachments: false,
    }));
    globalThis.fetch = async (url, options) => {
      NodeAssert.equal(new URL(url).origin, "http://127.0.0.1:1234");
      NodeAssert.equal(options.headers.Authorization, "Bearer synthetic-password");
      return Response.json(
        new URL(url).pathname === "/health"
          ? {
              healthy: true,
              version: "1",
              pid: 1,
              directory: "/synthetic",
              model: { id: "chat-one", variant: "" },
            }
          : {
              models: [...models, { ...models[0], id: "other-account", provider: "openai" }],
              current: { id: "chat-one", variant: "" },
            },
      );
    };
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { registry, mutator } = yield* InstanceRegistry.makeProviderInstanceRegistry({
              drivers: [BeaconDriver],
              configMap: {},
            }).pipe(
              Effect.provideService(ProviderHost, {}),
              Effect.provide(FileSystem.layerNoop()),
            );
            const manifest = { updatedAt: "1", compatibility: [] };
            const settingsContext = yield* Layer.build(
              ServerSettings.ServerSettingsService.layerTest(),
            );
            const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
            const base = Layer.mergeAll(
              Layer.succeed(InstanceRegistry.ProviderInstanceRegistry, registry),
              Layer.succeed(InstanceMutator.ProviderInstanceRegistryMutator, mutator),
              Layer.succeed(ServerSettings.ServerSettingsService, settings),
              Layer.mock(ServerConfig.ServerConfig)({
                providerStatusCacheDir: "/synthetic/cache",
                stateDir: "/synthetic/state",
              }),
              Layer.mock(ModelManifest.ModelManifest)({
                current: Effect.succeed(manifest),
                refresh: Effect.succeed(manifest),
              }),
              Layer.mock(LatestVersions.ProviderLatestVersions)({}),
              Layer.succeed(HostProcess.Environment, {}),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
              FileSystem.layerNoop({
                exists: () => Effect.succeed(false),
                readLink: () =>
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "readLink",
                    }),
                  ),
                makeDirectory: () => Effect.void,
                makeTempDirectory: () => Effect.succeed("/synthetic/cache/tmp"),
                open: () => Effect.succeed({ writeAll: () => Effect.void, sync: Effect.void }),
                stat: () => Effect.succeed({ mode: 0o600 }),
                chmod: () => Effect.void,
                rename: () => Effect.void,
                remove: () => Effect.void,
              }),
              Path.layer,
            );
            const context = yield* Layer.build(ProviderRegistry.layer.pipe(Layer.provide(base)));
            const publication = Context.get(context, ProviderRegistry.ProviderRegistry);
            const credentials = new TextEncoder().encode(
              JSON.stringify({
                accessToken: "synthetic-access",
                refreshToken: "synthetic-refresh",
                expiresAt: 4102444800000,
              }),
            );
            const serviceContext = yield* Layer.build(
              BeaconService.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    base,
                    Layer.succeed(ProviderRegistry.ProviderRegistry, publication),
                    Layer.succeed(HostProcess.Platform, "linux"),
                    Layer.succeed(SpawnExecutableResolution, () => "/synthetic/aegis"),
                    Layer.mock(Digest.Digest)({ digest: () => Effect.succeed(new Uint8Array(32)) }),
                    Layer.mock(ServerSecretStore.ServerSecretStore)({
                      get: () => Effect.succeed(Option.some(credentials)),
                      set: () => Effect.void,
                      remove: () => Effect.void,
                    }),
                    Layer.mock(ProjectionStore.ProjectionStoreV2)({
                      getRecoveryThreadIds: () => Effect.succeed([]),
                    }),
                    Layer.mock(Sessions.ProviderSessionManagerV2)({}),
                    Layer.mock(BeaconPlatform.BeaconPlatform)({
                      client: (store) =>
                        new BeaconClient({
                          store,
                          fetchImpl: async (url) =>
                            Response.json(
                              new URL(url).pathname.endsWith("models")
                                ? { models: models.map((model) => model.id) }
                                : {
                                    username: "user",
                                    clusters: ["AD-IDE"],
                                    config_data: {
                                      "AD-IDE": JSON.stringify({
                                        models: models.map((model) => ({
                                          model: model.id,
                                          name: model.name,
                                          apiBase: "https://gateway.ai-apps.kpit.com/v1",
                                          apiKey: "synthetic-key",
                                          capabilities: ["tool_use"],
                                        })),
                                      }),
                                    },
                                  },
                            ),
                        }),
                      launch: () =>
                        Effect.tryPromise({
                          try: async () => {
                            const client = new AegisClient({
                              serverUrl: "http://127.0.0.1:1234",
                              password: "synthetic-password",
                            });
                            await client.health();
                            const catalog = await client.models();
                            return {
                              serverUrl: "http://127.0.0.1:1234",
                              password: "synthetic-password",
                              runtimeHome: "/synthetic/home",
                              models: catalog.models,
                              credentials: async () => undefined,
                              alive: () => true,
                              close: async () => {},
                            };
                          },
                          catch: (error) => error,
                        }),
                    }),
                  ),
                ),
              ),
            );
            const service = Context.get(serviceContext, BeaconService.BeaconService);
            const status = yield* service.status("owner");
            NodeAssert.equal(status.message, null);
            NodeAssert.equal(status.providerInstanceId, "aegis-beacon");
            const published = (yield* publication.getProviders).find(
              (provider) => provider.instanceId === "aegis-beacon",
            );
            NodeAssert.equal(published?.status, "ready");
            NodeAssert.equal(published?.enabled, true);
            NodeAssert.deepEqual(
              published?.models.map((model) => model.slug),
              models.map((model) => model.id),
            );
          }),
        ),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  },
);
