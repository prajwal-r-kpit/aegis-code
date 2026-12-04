import { assert, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  BeaconError,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ServerSettingsError,
  type ManagedPolicySummary,
  type ServerSettings as Settings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as BeaconService from "./BeaconService.ts";
import * as BeaconPlatform from "./BeaconPlatform.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { BeaconClient } from "./protocol.mjs";

it.effect(
  "redacts other owners, cancels a pending callback, and returns operation-only errors",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const bytes = new Map<string, Uint8Array>();
        let closed = false;
        const dependencies = Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {}),
          Layer.mock(Digest.Digest)({ digest: () => Effect.succeed(new Uint8Array(32)) }),
          Layer.mock(ServerConfig.ServerConfig)({
            stateDir: "/isolated/beacon-test",
          } as ServerConfig.ServerConfig["Service"]),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({ providerInstances: {} } as never),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([]),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
          Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.succeed(SpawnExecutableResolution, () => "/mock/aegis"),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) => Effect.sync(() => Option.fromUndefinedOr(bytes.get(name))),
            set: (name, value) =>
              Effect.sync(() => {
                bytes.set(name, value);
              }),
            remove: (name) =>
              Effect.sync(() => {
                bytes.delete(name);
              }),
          }),
          Layer.succeed(
            BeaconPlatform.BeaconPlatform,
            BeaconPlatform.BeaconPlatform.of({
              client: (store) =>
                new BeaconClient({
                  store,
                  fetchImpl: async () => {
                    throw new Error("SECRET native failure");
                  },
                }),
              login: () =>
                Effect.succeed({
                  authorizationUrl:
                    "https://gpt.kpit.com/beacon-cli-auth/api/auth?callbackUri=private-state",
                  expiresAt: 1000,
                  expiresAtIso: "2026-01-01T00:00:00.000Z",
                  credentials: new Promise(() => {}),
                  close: async () => {
                    closed = true;
                  },
                }),
              launch: () => Effect.fail(new BeaconError({ operation: "selectModel" })),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* BeaconService.BeaconService;
          assert.strictEqual((yield* service.status("owner")).phase, "signed-out");
          assert.isNotNull((yield* service.signIn("owner")).authorizationUrl);
          assert.isNull((yield* service.status("other")).authorizationUrl);
          const rejected = yield* service.cancelSignIn("other").pipe(Effect.flip);
          assert.strictEqual(rejected.operation, "cancelSignIn");
          assert.deepEqual(
            Object.keys(rejected).filter((key) => key !== "_tag"),
            ["operation"],
          );
          assert.strictEqual((yield* service.cancelSignIn("owner")).phase, "signed-out");
          assert.isTrue(closed);
          assert.strictEqual((yield* service.signOut("owner")).phase, "signed-out");
        }).pipe(Effect.provide(BeaconService.layer.pipe(Layer.provide(dependencies))));
      }),
    ),
);

const beaconId = ProviderInstanceId.make("aegis-beacon");
const harness = (policy?: ManagedPolicySummary, clusters = ["one"], modelIds = ["model"]) => {
  const events: string[] = [];
  let stored: Uint8Array | undefined = new TextEncoder().encode(
    JSON.stringify({ accessToken: "token", refreshToken: "refresh", expiresAt: 4102444800000 }),
  );
  let snapshot: Settings = { ...DEFAULT_SERVER_SETTINGS, providerInstances: {} };
  let invalid = false;
  let failResolve = false;
  let failLaunch = false;
  let launchGate = Effect.void;
  let launchStage: BeaconError["stage"];
  let failWrite = false;
  let overrideWrite = false;
  let dropModel = false;
  let disableWrite: "instance" | "config" | undefined;
  let failRelease = false;
  let failDiscovery = false;
  let accountFailure: "network" | "http" | "malformed-refresh" | undefined;
  let refresh = false;
  let runtimeCredentials:
    | { accessToken: string; refreshToken: string; expiresAt: number }
    | undefined;
  let publication:
    | "ready"
    | "missing"
    | "disabled"
    | "driver"
    | "label"
    | "model"
    | "error"
    | "warning"
    | "uninstalled"
    | "unavailable" = "ready";
  let reconciled: Settings["providerInstances"] = {};
  const dependencies = Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, {}),
    Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
      reconcile: (configMap) =>
        Effect.sync(() => {
          events.push("reconcile");
          reconciled = configMap;
        }),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshInstance: (id) =>
        Effect.sync(() => {
          events.push("refresh");
          assert.strictEqual(id, beaconId);
          const instance = reconciled[id];
          if (!instance || publication === "missing") return [];
          return [
            {
              instanceId: id,
              driver: publication === "driver" ? "codex" : instance.driver,
              displayName: publication === "label" ? "Other" : instance.displayName,
              enabled: publication !== "disabled" && instance.enabled,
              installed: publication !== "uninstalled",
              status:
                publication === "error" ? "error" : publication === "warning" ? "warning" : "ready",
              availability: publication === "unavailable" ? "unavailable" : "available",
              models:
                publication === "model"
                  ? []
                  : (instance.config as { customModels: unknown[] }).customModels,
            },
          ] as never;
        }),
    }),
    Layer.mock(Digest.Digest)({ digest: () => Effect.succeed(new Uint8Array(32)) }),
    Layer.mock(ServerConfig.ServerConfig)({
      stateDir: "/isolated/beacon-test",
    } as ServerConfig.ServerConfig["Service"]),
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      get: () => Effect.sync(() => Option.fromUndefinedOr(stored)),
      set: (_name, bytes) =>
        Effect.sync(() => {
          stored = bytes;
        }),
      remove: () =>
        Effect.sync(() => {
          events.push("secret-remove");
          stored = undefined;
        }),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      managedPolicy: policy,
      getSettings: Effect.sync(() => snapshot),
      updateProviderInstance: (mutation) =>
        Effect.gen(function* () {
          events.push(mutation.operation);
          if (mutation.operation === "create" && failWrite)
            return yield* Effect.fail(
              new ServerSettingsError({
                settingsPath: "/isolated/settings",
                operation: "write-file",
              }),
            );
          if (mutation.operation === "create") {
            const { enabled: configEnabled, ...config } = mutation.instance.config as Record<
              string,
              unknown
            >;
            const instance = {
              ...mutation.instance,
              enabled: mutation.instance.enabled !== false && configEnabled !== false,
              config,
            };
            snapshot = {
              ...snapshot,
              providerInstances: {
                ...snapshot.providerInstances,
                [mutation.instanceId]:
                  disableWrite === "instance"
                    ? { ...instance, enabled: false }
                    : disableWrite === "config"
                      ? { ...instance, config: { ...config, enabled: false } }
                      : overrideWrite
                        ? { ...instance, config: { serverUrl: "" } }
                        : dropModel
                          ? { ...instance, config: { ...config, customModels: [] } }
                          : instance,
              },
            };
          }
          if (mutation.operation === "remove") {
            const next = { ...snapshot.providerInstances };
            delete next[mutation.instanceId];
            snapshot = { ...snapshot, providerInstances: next };
          }
          return snapshot;
        }),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getRecoveryThreadIds: () => Effect.succeed(["thread" as never]),
      getThreadRecords: () =>
        Effect.succeed({
          providerSessions: snapshot.providerInstances[beaconId]
            ? [{ id: "session", providerInstanceId: beaconId, status: "running" }]
            : [],
        } as never),
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
      release: () =>
        Effect.gen(function* () {
          events.push("release");
          if (failRelease) return yield* Effect.fail(new Error("release failed") as never);
        }),
    }),
    Layer.succeed(SpawnExecutableResolution, () => (failResolve ? undefined : "/mock/aegis")),
    Layer.succeed(
      BeaconPlatform.BeaconPlatform,
      BeaconPlatform.BeaconPlatform.of({
        client: (store) =>
          new BeaconClient({
            store,
            fetchImpl: async (url) => {
              if (invalid) return new Response("", { status: 401 });
              const path = new URL(url).pathname;
              if (path.endsWith("verifyToken"))
                return Response.json(
                  accountFailure === "malformed-refresh"
                    ? { success: true, data: {} }
                    : { success: true, data: "refreshed-token" },
                );
              if (path.endsWith("user-clusters")) {
                if (accountFailure === "network") throw new Error("synthetic-network-failure");
                if (accountFailure === "http") return new Response("", { status: 503 });
                if (refresh) {
                  refresh = false;
                  return new Response("", { status: 401 });
                }
                return Response.json({
                  username: "user",
                  clusters,
                  config_data: Object.fromEntries(
                    clusters.map((cluster) => [
                      cluster,
                      JSON.stringify({
                        models: modelIds.map((id) => ({
                          model: id,
                          name: id === "model" ? "Model" : id,
                          apiBase: "https://gateway.ai-apps.kpit.com/v1",
                          apiKey: "gateway-key",
                          capabilities: ["tool_use"],
                        })),
                      }),
                    ]),
                  ),
                });
              }
              if (path.endsWith("models")) {
                if (failDiscovery) throw new Error("synthetic-secret-upstream-body");
                return Response.json({ models: modelIds });
              }
              throw new Error("Unexpected request");
            },
          }),
        login: () => Effect.fail(new BeaconError({ operation: "signIn" })),
        launch: (_cluster, _credentials, binary) =>
          Effect.gen(function* () {
            assert.strictEqual(binary, "/mock/aegis");
            events.push("launch");
            yield* launchGate;
            if (failLaunch)
              return yield* new BeaconError({
                operation: "selectModel",
                ...(launchStage ? { stage: launchStage } : {}),
              });
            let alive = true;
            return {
              serverUrl: "http://127.0.0.1:1234",
              password: "private",
              runtimeHome: "/isolated/runtime",
              models: modelIds.map((id) => ({ id, name: id === "model" ? "Model" : id })),
              credentials: async () => runtimeCredentials,
              alive: () => alive,
              close: async () => {
                alive = false;
                events.push("close");
              },
            };
          }),
      }),
    ),
  );
  return {
    layer: BeaconService.layer.pipe(Layer.provide(dependencies)),
    events,
    stored: () => stored,
    accountFailure: (value: typeof accountFailure) => {
      accountFailure = value;
    },
    refresh: () => {
      refresh = true;
    },
    runtimeCredentials: (value: typeof runtimeCredentials) => {
      runtimeCredentials = value;
    },
    snapshot: () => snapshot,
    publish: (value: typeof publication) => {
      publication = value;
    },
    disableWrite: (value: "instance" | "config") => {
      disableWrite = value;
    },
    failResolve: () => {
      failResolve = true;
    },
    invalidate: () => {
      invalid = true;
    },
    resumeLaunch: () => {
      failLaunch = false;
    },
    launchGate: (effect: Effect.Effect<void>) => {
      launchGate = effect;
    },
    failLaunch: (stage?: BeaconError["stage"]) => {
      failLaunch = true;
      launchStage = stage;
    },
    failWrite: () => {
      failWrite = true;
    },
    overrideWrite: () => {
      overrideWrite = true;
    },
    dropModel: () => {
      dropModel = true;
    },
    failRelease: () => {
      failRelease = true;
    },
    failDiscovery: (value: boolean) => {
      failDiscovery = value;
    },
  };
};

it.effect(
  "explicit startup publishes every model before status and never duplicates launch",
  () => {
    const h = harness(undefined, ["AD-IDE"], ["model", "second"]);
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        assert.deepEqual(h.events, []);
        yield* service.startup();
        assert.deepEqual(
          (
            h.snapshot().providerInstances[beaconId]!.config as { customModels: { slug: string }[] }
          ).customModels.map((model) => model.slug),
          ["model", "second"],
        );
        assert.deepEqual(h.events, ["launch", "create", "reconcile", "refresh"]);
        yield* service.startup();
        const status = yield* service.status("owner");
        assert.strictEqual(status.providerInstanceId, beaconId);
        assert.isNull(status.model);
        assert.deepEqual(h.events, ["launch", "create", "reconcile", "refresh"]);
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect(
  "startup activation recovers once without restoring auth or claiming premature readiness",
  () => {
    const h = harness(undefined, ["AD-IDE"]);
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        h.failLaunch("health");
        const failed = yield* service.status("owner");
        assert.strictEqual(failed.phase, "error");
        assert.strictEqual(failed.account, "user");
        assert.isNull(failed.providerInstanceId);
        h.resumeLaunch();
        const ready = yield* service.status("owner");
        assert.strictEqual(ready.providerInstanceId, beaconId);
        assert.isNull(ready.message);
        yield* service.status("owner");
        assert.strictEqual(h.events.filter((event) => event === "launch").length, 2);
        assert.isFalse(h.events.includes("secret-remove"));
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect("permanent startup failure exhausts recovery but manual refresh can retry", () => {
  const h = harness(undefined, ["AD-IDE"]);
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      h.failLaunch("catalog");
      yield* service.status("owner");
      const exhausted = yield* service.status("owner");
      assert.strictEqual(exhausted.phase, "error");
      assert.isNull(exhausted.providerInstanceId);
      for (let i = 0; i < 3; i++) assert.deepEqual(yield* service.status("owner"), exhausted);
      assert.strictEqual(h.events.filter((event) => event === "launch").length, 2);
      h.resumeLaunch();
      assert.strictEqual(
        (yield* service.refreshModels({ cluster: "AD-IDE" }, "owner")).providerInstanceId,
        beaconId,
      );
      assert.strictEqual(h.events.filter((event) => event === "launch").length, 3);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect("cancelled status cannot abandon runtime acquisition or publish partial settings", () => {
  const h = harness(undefined, ["AD-IDE"]);
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      h.launchGate(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const caller = yield* service.status("owner").pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const cancellation = yield* Fiber.interrupt(caller).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isUndefined(h.snapshot().providerInstances[beaconId]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cancellation);
      assert.isTrue(Exit.isFailure(yield* Fiber.await(caller)));
      const status = yield* service.status("owner");
      assert.strictEqual(status.providerInstanceId, beaconId);
      assert.isNull(status.message);
      assert.strictEqual(h.events.filter((event) => event === "launch").length, 1);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect("service restart restores refreshed credentials from the same durable store", () => {
  const h = harness(undefined, ["AD-IDE"]);
  return Effect.gen(function* () {
    const run = Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        const status = yield* service.status("owner");
        assert.strictEqual(status.phase, "signed-in");
        assert.strictEqual(status.account, "user");
        assert.strictEqual(status.providerInstanceId, beaconId);
      }).pipe(Effect.provide(h.layer)),
    );
    h.refresh();
    yield* run;
    const persisted = h.stored();
    assert.isTrue(new TextDecoder().decode(persisted).includes("refreshed-token"));
    yield* run;
    assert.deepEqual(h.stored(), persisted);
    assert.strictEqual(h.events.filter((event) => event === "launch").length, 2);
    assert.isFalse(h.events.includes("secret-remove"));
  });
});

it.effect.each(["network", "http", "malformed-refresh"] as const)(
  "startup restore preserves credentials and retries after %s failure",
  (failure) => {
    const h = harness(undefined, ["AD-IDE"]);
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        h.accountFailure(failure);
        if (failure === "malformed-refresh") h.refresh();
        const before = h.stored();
        yield* service.startup();
        assert.deepEqual(h.stored(), before);
        if (failure === "malformed-refresh") h.refresh();
        const failed = yield* service.status("owner");
        assert.strictEqual(failed.phase, "error");
        assert.isNull(failed.providerInstanceId);
        assert.deepEqual(h.stored(), before);
        h.accountFailure(undefined);
        const recovered = yield* service.status("owner");
        assert.strictEqual(recovered.phase, "signed-in");
        assert.strictEqual(recovered.account, "user");
        assert.strictEqual(recovered.providerInstanceId, beaconId);
        assert.isFalse(h.events.includes("secret-remove"));
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect("definitive startup rejection clears stored auth and remains signed out", () => {
  const h = harness();
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      h.invalidate();
      assert.strictEqual((yield* service.status("owner")).phase, "signed-out");
      assert.isUndefined(h.stored());
      assert.strictEqual((yield* service.status("owner")).phase, "signed-out");
      assert.strictEqual(h.events.filter((event) => event === "secret-remove").length, 1);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect("startup discovery retries without forgetting the verified account", () => {
  const h = harness(undefined, ["AD-IDE"]);
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      h.failDiscovery(true);
      const failed = yield* service.status("owner");
      assert.strictEqual(failed.phase, "signed-in");
      assert.strictEqual(failed.account, "user");
      assert.isNull(failed.providerInstanceId);
      h.failDiscovery(false);
      assert.strictEqual((yield* service.status("owner")).providerInstanceId, beaconId);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect(
  "runtime refresh is durable on shutdown but cannot resurrect a signed-out account",
  () => {
    const h = harness(undefined, ["AD-IDE"]);
    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* BeaconService.BeaconService;
          yield* service.status("owner");
          h.runtimeCredentials({
            accessToken: "child-refreshed-token",
            refreshToken: "refresh",
            expiresAt: 4102445400000,
          });
        }).pipe(Effect.provide(h.layer)),
      );
      assert.isTrue(new TextDecoder().decode(h.stored()).includes("child-refreshed-token"));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* BeaconService.BeaconService;
          assert.strictEqual((yield* service.status("owner")).phase, "signed-in");
          yield* service.signOut("owner");
          assert.isUndefined(h.stored());
        }).pipe(Effect.provide(h.layer)),
      );
      assert.isUndefined(h.stored());
    });
  },
);

it.effect.each([
  ["other", "ade", "ade-ide", "AD-IDE"],
  ["other", "AD-IDE"],
  ["other", "ad-ide"],
  ["other", "ade", "ade-ide"],
  ["other", "another"],
])("activates the entitled AD-IDE cluster once without selecting a chat model", (clusters) => {
  const h = harness(undefined, clusters);
  const expectedCluster = clusters.includes("AD-IDE") ? "AD-IDE" : null;
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      const status = yield* service.status("owner");
      assert.strictEqual(status.cluster, expectedCluster);
      assert.deepEqual(
        status.models.map((model) => model.id),
        expectedCluster ? ["model"] : [],
      );
      assert.isNull(status.model);
      assert.strictEqual(status.providerInstanceId, expectedCluster ? beaconId : null);
      assert.deepEqual(
        h.events,
        expectedCluster ? ["launch", "create", "reconcile", "refresh"] : [],
      );
      if (expectedCluster)
        assert.strictEqual(
          (h.snapshot().providerInstances[beaconId]!.config as { cluster: string }).cluster,
          expectedCluster,
        );
      assert.deepEqual(yield* service.status("owner"), status);
      assert.deepEqual(
        h.events,
        expectedCluster ? ["launch", "create", "reconcile", "refresh"] : [],
      );
      if (expectedCluster) {
        yield* service.refreshModels({ cluster: "other" }, "owner");
        assert.strictEqual((yield* service.status("owner")).cluster, "other");
      }
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect("cluster setup publishes every coding model without selecting a Settings model", () => {
  const h = harness(undefined, ["one"], ["model", "second"]);
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      const status = yield* service.refreshModels({ cluster: "one" }, "owner");
      assert.strictEqual(status.providerInstanceId, beaconId);
      assert.isNull(status.model);
      const instance = h.snapshot().providerInstances[beaconId]!;
      assert.strictEqual(instance.driver, "beacon");
      assert.deepEqual(
        (instance.config as { customModels: { slug: string }[] }).customModels.map(
          (model) => model.slug,
        ),
        ["model", "second"],
      );
      assert.deepEqual(h.events, ["launch", "create", "reconcile", "refresh"]);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect("publishes the reconciled enabled instance and model before selection succeeds", () => {
  const h = harness();
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      const selected = yield* service.selectModel({ cluster: "one", model: "model" }, "owner");
      assert.strictEqual(selected.providerInstanceId, beaconId);
      assert.isNull(selected.model);
      assert.strictEqual(h.snapshot().providerInstances[beaconId]?.driver, "beacon");
      assert.isTrue(h.snapshot().providerInstances[beaconId]?.enabled);
      assert.isFalse(
        "enabled" in (h.snapshot().providerInstances[beaconId]!.config as Record<string, unknown>),
      );
      assert.deepEqual(h.events, ["launch", "create", "reconcile", "refresh"]);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect.each([
  "missing",
  "disabled",
  "driver",
  "label",
  "model",
  "error",
  "warning",
  "uninstalled",
  "unavailable",
] as const)("rejects unusable publication %s and revokes the gateway", (publication) => {
  const h = harness();
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      h.publish(publication);
      const error = yield* service
        .selectModel({ cluster: "one", model: "model" }, "owner")
        .pipe(Effect.flip);
      assert.strictEqual(error.operation, "selectModel");
      assert.deepEqual(h.events, [
        "launch",
        "create",
        "reconcile",
        "refresh",
        "close",
        "release",
        "remove",
      ]);
      assert.isUndefined(h.snapshot().providerInstances[beaconId]);
      const state = yield* service.status("owner");
      assert.strictEqual(state.phase, "error");
      assert.strictEqual(
        state.message,
        "Beacon activation failed: the provider did not publish a ready model catalog.",
      );
      assert.isNull(state.model);
      assert.isNull(state.providerInstanceId);
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect(
  "failed cluster discovery exposes only a fixed stage and preserves authenticated retry",
  () => {
    const h = harness();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        yield* service.status("owner");
        h.failDiscovery(true);
        const error = yield* service.refreshModels({ cluster: "one" }, "owner").pipe(Effect.flip);
        assert.strictEqual(error.operation, "refreshModels");
        assert.deepEqual(
          Object.keys(error).filter((key) => key !== "_tag"),
          ["operation"],
        );
        const status = yield* service.status("owner");
        assert.strictEqual(status.phase, "signed-in");
        assert.strictEqual(
          status.message,
          "Beacon models request failed: network, TLS, redirect, timeout, or invalid JSON response.",
        );
        assert.isNotNull(h.stored());
        assert.isFalse(JSON.stringify(status).includes("synthetic-secret-upstream-body"));
        h.failDiscovery(false);
        assert.isNull((yield* service.refreshModels({ cluster: "one" }, "owner")).message);
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect(
  "revokes a running gateway and clears credentials/config when refresh rejects tokens",
  () => {
    const h = harness();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        yield* service.selectModel({ cluster: "one", model: "model" }, "owner");
        h.events.length = 0;
        h.invalidate();
        yield* service.refreshModels({ cluster: "one" }, "owner").pipe(Effect.flip);
        assert.deepEqual(h.events, ["close", "release", "remove", "secret-remove"]);
        assert.isUndefined(h.stored());
        assert.isUndefined(h.snapshot().providerInstances[beaconId]);
        assert.strictEqual((yield* service.status("owner")).phase, "signed-out");
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect.each([
  "resolve",
  "launch",
  "write",
  "override",
  "model",
  "instance-disabled",
  "config-disabled",
] as const)(
  "failed replacement %s leaves no endpoint and a deterministic retry state",
  (failure) => {
    const h = harness();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        yield* service.selectModel({ cluster: "one", model: "model" }, "owner");
        if (failure === "resolve") h.failResolve();
        else if (failure === "launch") h.failLaunch();
        else if (failure === "write") h.failWrite();
        else if (failure === "model") h.dropModel();
        else if (failure === "instance-disabled") h.disableWrite("instance");
        else if (failure === "config-disabled") h.disableWrite("config");
        else h.overrideWrite();
        yield* service.selectModel({ cluster: "one", model: "model" }, "owner").pipe(Effect.flip);
        const state = yield* service.status("owner");
        assert.strictEqual(state.phase, "error");
        assert.strictEqual(
          state.message,
          failure === "resolve"
            ? "Beacon activation failed: the Aegis executable could not be resolved."
            : failure === "launch"
              ? "Beacon activation failed: the authenticated Aegis runtime could not be started or verified."
              : "Beacon activation failed: managed provider settings could not be saved or validated.",
        );
        assert.isNull(state.model);
        assert.isNull(state.providerInstanceId);
        assert.isUndefined(h.snapshot().providerInstances[beaconId]);
        assert.strictEqual(
          h.events.filter((event) => event === "close").length,
          failure === "resolve" || failure === "launch" ? 1 : 2,
        );
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect.each([
  [
    "provision",
    "Beacon activation failed: private runtime configuration could not be provisioned.",
  ],
  ["launch", "Beacon activation failed: Aegis did not report authenticated server readiness."],
  ["health", "Beacon activation failed: the authenticated runtime health check failed."],
  [
    "catalog",
    "Beacon activation failed: the authenticated runtime model catalog could not be loaded or validated.",
  ],
  ["managed-home", "Beacon activation failed: private runtime isolation could not be prepared."],
  ["spawn", "Beacon activation failed: the Aegis process could not be started."],
  ["exit", "Beacon activation failed: Aegis exited before server readiness was confirmed."],
  ["timeout", "Beacon activation failed: Aegis timed out before reporting server readiness."],
  ["output", "Beacon activation failed: startup output exceeded the safe limit."],
  ["aborted", "Beacon activation failed: runtime startup was cancelled."],
] as const)(
  "runtime failure stage survives cleanup without exposing native details %s",
  ([stage, message]) => {
    const h = harness();
    return Effect.scoped(
      Effect.gen(function* () {
        const service = yield* BeaconService.BeaconService;
        h.failLaunch(stage);
        yield* service.refreshModels({ cluster: "one" }, "owner").pipe(Effect.flip);
        const state = yield* service.status("owner");
        assert.strictEqual(state.phase, "error");
        assert.strictEqual(state.message, message);
        assert.isNull(state.providerInstanceId);
        assert.isUndefined(h.snapshot().providerInstances[beaconId]);
      }).pipe(Effect.provide(h.layer)),
    );
  },
);

it.effect("sign-out still clears secrets and configuration when releasing a session fails", () => {
  const h = harness();
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      yield* service.selectModel({ cluster: "one", model: "model" }, "owner");
      h.failRelease();
      yield* service.signOut("owner").pipe(Effect.flip);
      assert.isUndefined(h.stored());
      assert.isUndefined(h.snapshot().providerInstances[beaconId]);
      assert.strictEqual((yield* service.status("owner")).phase, "signed-out");
    }).pipe(Effect.provide(h.layer)),
  );
});

it.effect.each([
  { lockedSettings: [], limits: { providers: { allowedDrivers: [] } } },
  {
    lockedSettings: [],
    limits: { providers: { lockedInstanceFields: { beacon: ["serverUrl"] } } },
  },
  { lockedSettings: ["providerInstances"] },
])("refuses managed provider constraints before launching", (policy) => {
  const h = harness(policy as ManagedPolicySummary, ["AD-IDE", "one"]);
  return Effect.scoped(
    Effect.gen(function* () {
      const service = yield* BeaconService.BeaconService;
      yield* service.startup();
      assert.isFalse(h.events.includes("launch"));
      yield* service.selectModel({ cluster: "one", model: "model" }, "owner").pipe(Effect.flip);
      assert.isFalse(h.events.includes("launch"));
    }).pipe(Effect.provide(h.layer)),
  );
});
