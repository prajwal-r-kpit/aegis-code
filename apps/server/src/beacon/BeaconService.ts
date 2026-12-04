import {
  BeaconError,
  ProviderInstanceId,
  ProviderDriverKind,
  type BeaconStatus,
  type BeaconRefreshModelsInput,
  type BeaconSelectModelInput,
  type BeaconOperation,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ProviderCredentialStore from "../provider/ProviderCredentialStore.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as Exit from "effect/Exit";
import * as ManagedProviders from "../policy/managedProviders.ts";
import * as BeaconPlatform from "./BeaconPlatform.ts";
import { discoveryFailureMessage, type Credentials } from "./protocol.mjs";

export class BeaconService extends Context.Service<
  BeaconService,
  {
    readonly startup: () => Effect.Effect<void, BeaconError>;
    readonly status: (ownerSessionId: string) => Effect.Effect<BeaconStatus, BeaconError>;
    readonly signIn: (ownerSessionId: string) => Effect.Effect<BeaconStatus, BeaconError>;
    readonly cancelSignIn: (ownerSessionId: string) => Effect.Effect<BeaconStatus, BeaconError>;
    readonly signOut: (ownerSessionId: string) => Effect.Effect<BeaconStatus, BeaconError>;
    readonly refreshModels: (
      input: BeaconRefreshModelsInput,
      ownerSessionId: string,
    ) => Effect.Effect<BeaconStatus, BeaconError>;
    readonly selectModel: (
      input: BeaconSelectModelInput,
      ownerSessionId: string,
    ) => Effect.Effect<BeaconStatus, BeaconError>;
  }
>()("t3/beacon/BeaconService") {}

const empty = (): BeaconStatus => ({
  phase: "signed-out",
  authorizationUrl: null,
  expiresAt: null,
  account: null,
  clusters: [],
  models: [],
  cluster: null,
  model: null,
  message: null,
  providerInstanceId: null,
});
const instanceId = ProviderInstanceId.make("aegis-beacon");
const make = Effect.gen(function* () {
  const scope = yield* Scope.Scope;
  const platform = yield* BeaconPlatform.BeaconPlatform;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const instanceRegistryMutator =
    yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const resolver = yield* SpawnExecutableResolution;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const secret = yield* ProviderCredentialStore.make("beacon", "server");
  const lock = yield* Semaphore.make(1);
  let credentials: Credentials | undefined;
  let persistedAccessToken: string | undefined;
  let restored = false;
  let restoreCleaned = false;
  let startupAttemptsRemaining = 0;
  let current = empty();
  let flow: { owner: string; login: BeaconPlatform.Login } | undefined;
  let child: BeaconPlatform.Child | undefined;
  const safe = <A, E, R>(operation: BeaconOperation, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError(() => new BeaconError({ operation })));
  const io = <A>(operation: BeaconOperation, run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: () => new BeaconError({ operation }) });
  const persist = Effect.fn("BeaconService.persist")(function* (
    operation: BeaconOperation,
    newLogin = false,
  ) {
    if (!credentials) return yield* safe(operation, secret.remove);
    if (!newLogin) {
      const stored = yield* safe(operation, secret.get);
      if (Option.isNone(stored)) {
        credentials = undefined;
        return;
      }
      const durable = yield* io(
        operation,
        async () => JSON.parse(new TextDecoder().decode(stored.value)) as Credentials,
      );
      // Tool-free generation refreshes this same store; stale service/runtime state cannot undo it.
      if (
        durable.refreshToken !== credentials.refreshToken ||
        (durable.accessToken !== persistedAccessToken && durable.expiresAt >= credentials.expiresAt)
      ) {
        credentials = durable;
        persistedAccessToken = durable.accessToken;
        return;
      }
    }
    yield* safe(operation, secret.set(new TextEncoder().encode(JSON.stringify(credentials))));
    persistedAccessToken = credentials.accessToken;
  });
  const client = () =>
    platform.client({
      load: async () => {
        if (!credentials) throw new Error("Signed out");
        return credentials;
      },
      save: async (value) => {
        credentials = value;
      },
      remove: async () => {
        credentials = undefined;
      },
    });
  const syncRuntimeCredentials = Effect.fn("BeaconService.syncRuntimeCredentials")(function* (
    running: BeaconPlatform.Child | undefined,
    operation: BeaconOperation,
  ) {
    if (!running || !credentials) return;
    const updated = yield* io(operation, running.credentials);
    if (
      updated &&
      updated.refreshToken === credentials.refreshToken &&
      updated.expiresAt > credentials.expiresAt
    ) {
      credentials = updated;
      yield* persist(operation);
    }
  });
  const stop = Effect.fn("BeaconService.stop")(function* (operation: BeaconOperation) {
    // Revoke the gateway before fallible projection/settings work can delay shutdown.
    const running = child;
    child = undefined;
    current = { ...current, model: null, providerInstanceId: null };
    const closed = yield* Effect.exit(running ? io(operation, running.close) : Effect.void);
    if (running && Exit.isFailure(closed)) child = running;
    const synced = yield* Effect.exit(syncRuntimeCredentials(running, operation));
    const released = yield* Effect.exit(
      Effect.gen(function* () {
        const threadIds = yield* safe(operation, projections.getRecoveryThreadIds("runtime"));
        const failures = [];
        for (const threadId of threadIds) {
          const projection = yield* safe(
            operation,
            projections.getThreadRecords(threadId, ["providerSessions"]),
          );
          for (const session of projection.providerSessions) {
            if (
              session.providerInstanceId === instanceId &&
              session.status !== "stopped" &&
              session.status !== "error"
            ) {
              failures.push(
                yield* Effect.exit(
                  safe(
                    operation,
                    sessions.release({
                      providerSessionId: session.id,
                      reason: "manual_shutdown",
                      detail: "Beacon configuration changed.",
                    }),
                  ),
                ),
              );
            }
          }
        }
        for (const result of failures)
          if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      }),
    );
    const removed = yield* Effect.exit(
      Effect.gen(function* () {
        const snapshot = yield* safe(operation, settings.getSettings);
        if (
          snapshot.providerInstances[instanceId]?.displayName === "Beacon" &&
          ["beacon", "opencode"].includes(snapshot.providerInstances[instanceId]?.driver ?? "")
        )
          yield* safe(
            operation,
            settings.updateProviderInstance({ operation: "remove", instanceId }),
          );
      }),
    );
    for (const result of [closed, synced, released, removed])
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
  });
  const invalidate = Effect.fn("BeaconService.invalidate")(function* (operation: BeaconOperation) {
    if (credentials) {
      yield* persist(operation);
      return;
    }
    current = empty();
    restored = true;
    yield* stop(operation).pipe(Effect.ensuring(safe(operation, secret.remove)));
  });
  const activateCluster = Effect.fn("BeaconService.activateCluster")(function* (
    cluster: string,
    operation: BeaconOperation,
  ) {
    const snapshot = yield* safe(operation, settings.getSettings);
    const driver = ProviderDriverKind.make("beacon");
    const policy = settings.managedPolicy;
    if (
      !credentials ||
      ManagedProviders.disallowedDriverReason(policy, driver) ||
      policy?.limits?.providers?.lockedInstanceFields?.[driver]?.length ||
      policy?.lockedSettings.some(
        (path) => path === "providerInstances" || path.startsWith("providerInstances."),
      )
    ) {
      current = {
        ...current,
        phase: "error",
        message: "Beacon activation failed: managed provider policy does not permit activation.",
      };
      return yield* new BeaconError({ operation });
    }
    const existing = snapshot.providerInstances[instanceId];
    if (
      existing &&
      (existing.displayName !== "Beacon" || !["beacon", "opencode"].includes(existing.driver))
    ) {
      current = {
        ...current,
        phase: "error",
        message: "Beacon activation failed: the managed provider identifier is already in use.",
      };
      return yield* new BeaconError({ operation });
    }
    const configured = existing?.driver === "beacon" ? existing.config : undefined;
    const binaryPath =
      configured &&
      typeof configured === "object" &&
      "binaryPath" in configured &&
      typeof configured.binaryPath === "string"
        ? configured.binaryPath
        : "aegis";
    let failureMessage =
      "Beacon activation failed: previous runtime cleanup could not be completed.";
    yield* Effect.gen(function* () {
      yield* stop(operation);
      failureMessage = "Beacon activation failed: the Aegis executable could not be resolved.";
      const binary = yield* io(operation, async () => {
        const resolved = await resolver(binaryPath, hostPlatform, hostEnvironment);
        if (!resolved) throw new Error("No executable");
        return resolved;
      });
      failureMessage =
        "Beacon activation failed: the authenticated Aegis runtime could not be started or verified.";
      const launched = yield* platform.launch(cluster, credentials!, binary, config.stateDir).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            const messages = {
              provision:
                "Beacon activation failed: private runtime configuration could not be provisioned.",
              launch:
                "Beacon activation failed: Aegis did not report authenticated server readiness.",
              health: "Beacon activation failed: the authenticated runtime health check failed.",
              catalog:
                "Beacon activation failed: the authenticated runtime model catalog could not be loaded or validated.",
              "managed-home":
                "Beacon activation failed: private runtime isolation could not be prepared.",
              spawn: "Beacon activation failed: the Aegis process could not be started.",
              exit: "Beacon activation failed: Aegis exited before server readiness was confirmed.",
              timeout:
                "Beacon activation failed: Aegis timed out before reporting server readiness.",
              output: "Beacon activation failed: startup output exceeded the safe limit.",
              aborted: "Beacon activation failed: runtime startup was cancelled.",
            };
            if (error.stage) failureMessage = messages[error.stage];
          }),
        ),
      );
      child = launched;
      yield* syncRuntimeCredentials(launched, operation);
      failureMessage =
        "Beacon activation failed: the runtime model catalog does not match the entitled cluster catalog.";
      const expected = current.models.filter((model) => model.toolUse);
      if (
        !expected.length ||
        expected.some(
          (model) =>
            !launched.models.some((native) => native.id === model.id || native.name === model.name),
        )
      )
        return yield* new BeaconError({ operation });
      const customModels = expected.map((model) => {
        const native =
          launched.models.find((native) => native.id === model.id) ??
          launched.models.find((native) => native.name === model.name)!;
        return { slug: native.id, name: model.name };
      });
      if (new Set(customModels.map((model) => model.slug)).size !== customModels.length)
        return yield* new BeaconError({ operation });
      failureMessage =
        "Beacon activation failed: managed provider settings could not be saved or validated.";
      const effective = yield* safe(
        operation,
        settings.updateProviderInstance({
          operation: "create",
          instanceId,
          instance: {
            driver,
            displayName: "Beacon",
            enabled: true,
            config: {
              enabled: true,
              binaryPath: binary,
              cluster,
              runtimeHome: launched.runtimeHome,
              serverUrl: launched.serverUrl,
              serverPassword: launched.password,
              customModels,
            },
          },
        }),
      );
      const installed = effective.providerInstances[instanceId];
      const installedConfig = installed?.config;
      if (
        !installed ||
        installed.enabled !== true ||
        installed.driver !== driver ||
        installed.displayName !== "Beacon" ||
        typeof installedConfig !== "object" ||
        installedConfig === null ||
        !("customModels" in installedConfig) ||
        !Array.isArray(installedConfig.customModels) ||
        installedConfig.customModels.length !== customModels.length ||
        customModels.some(
          (model) =>
            !installedConfig.customModels.some(
              (actual: { slug?: string }) => actual.slug === model.slug,
            ),
        ) ||
        !("serverUrl" in installedConfig) ||
        installedConfig.serverUrl !== launched.serverUrl ||
        !("serverPassword" in installedConfig) ||
        installedConfig.serverPassword !== launched.password ||
        !("runtimeHome" in installedConfig) ||
        installedConfig.runtimeHome !== launched.runtimeHome ||
        ("enabled" in installedConfig && installedConfig.enabled !== true)
      )
        return yield* new BeaconError({ operation });
      failureMessage = "Beacon activation failed: the provider could not be registered.";
      yield* safe(
        operation,
        instanceRegistryMutator.reconcile(deriveProviderInstanceConfigMap(effective)),
      );
      failureMessage =
        "Beacon activation failed: the provider did not publish a ready model catalog.";
      const providers = yield* safe(operation, providerRegistry.refreshInstance(instanceId));
      const published = providers.find((provider) => provider.instanceId === instanceId);
      if (
        !published ||
        !published.enabled ||
        published.driver !== driver ||
        published.displayName !== "Beacon" ||
        !published.installed ||
        published.status !== "ready" ||
        published.availability === "unavailable" ||
        customModels.some((model) => !published.models.some((actual) => actual.slug === model.slug))
      )
        return yield* new BeaconError({ operation });
      current = {
        ...current,
        phase: "signed-in",
        cluster,
        model: null,
        message: null,
        providerInstanceId: instanceId,
      };
    }).pipe(
      Effect.onError(() =>
        stop(operation).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              current = { ...current, phase: "error", message: failureMessage };
            }),
          ),
        ),
      ),
    );
  });
  // Like explicit model mutations, startup must finish acquisition/publication before releasing the lock.
  // The Promise launcher cannot transfer an acquired child back to an interrupted request.
  const configureDefaultCluster = Effect.fn("BeaconService.configureDefaultCluster")(function* (
    operation: BeaconOperation,
  ) {
    const cluster = "AD-IDE";
    if (!current.clusters.includes(cluster)) return;
    current = { ...current, cluster, models: [] };
    yield* io(operation, async () => {
      try {
        const runtime = await client().discover({ cluster });
        current = {
          ...current,
          cluster: runtime.cluster,
          models: runtime.models.map(({ id, name, toolUse, imageInput }) => ({
            id,
            name,
            toolUse,
            imageInput,
          })),
          message: null,
        };
        return runtime.cluster;
      } catch (error) {
        current = { ...current, message: discoveryFailureMessage(error) };
        throw new Error("Discovery failed", { cause: error });
      }
    }).pipe(
      Effect.tap(() => persist(operation)),
      Effect.onError(() => invalidate(operation)),
      Effect.flatMap((resolvedCluster) => activateCluster(resolvedCluster, operation)),
      Effect.ignore,
    );
  }, Effect.uninterruptible);
  const recoverStartup = Effect.fn("BeaconService.recoverStartup")(function* (
    operation: BeaconOperation,
  ) {
    if (!credentials || !restored || child || startupAttemptsRemaining === 0) return;
    // One initial attempt and one recovery; polling must not restart a permanently failing runtime.
    startupAttemptsRemaining--;
    yield* configureDefaultCluster(operation);
    if (current.providerInstanceId) startupAttemptsRemaining = 0;
  }, Effect.uninterruptible);
  const restore = Effect.fn("BeaconService.restore")(function* (operation: BeaconOperation) {
    if (restored) return;
    // A persisted loopback endpoint cannot survive a server restart, even if account validation fails.
    if (!restoreCleaned) {
      yield* stop(operation);
      restoreCleaned = true;
    }
    const stored = yield* safe(operation, secret.get);
    if (Option.isSome(stored)) {
      credentials = yield* io(operation, async () => {
        const value: unknown = JSON.parse(new TextDecoder().decode(stored.value));
        if (
          !value ||
          typeof value !== "object" ||
          !("accessToken" in value) ||
          !("refreshToken" in value) ||
          !("expiresAt" in value) ||
          typeof value.accessToken !== "string" ||
          typeof value.refreshToken !== "string" ||
          typeof value.expiresAt !== "number" ||
          !Number.isFinite(value.expiresAt) ||
          ![value.accessToken, value.refreshToken].every(
            (token) =>
              token.length > 0 && token.length <= 16384 && !/[\s\x00-\x1f\x7f]/.test(token),
          )
        )
          throw new Error("Invalid credentials");
        return {
          accessToken: value.accessToken,
          refreshToken: value.refreshToken,
          expiresAt: value.expiresAt,
        };
      });
      persistedAccessToken = credentials.accessToken;
      const account = yield* io(operation, () => client().account()).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* invalidate(operation);
            if (credentials)
              current = {
                ...current,
                phase: current.account ? "signed-in" : "error",
                message: "Beacon account could not be verified. Refresh status to retry.",
              };
          }),
        ),
      );
      if (!account) return;
      yield* persist(operation);
      current = {
        ...empty(),
        phase: "signed-in",
        account: account.username,
        clusters: account.clusters,
      };
      restored = true;
      startupAttemptsRemaining = 2;
    } else {
      restored = true;
    }
  }, Effect.uninterruptible);
  const view = (owner: string): BeaconStatus =>
    flow && flow.owner !== owner
      ? { ...current, authorizationUrl: null, expiresAt: null }
      : { ...current };
  const guard = (owner: string, operation: BeaconOperation) =>
    flow && flow.owner !== owner ? Effect.fail(new BeaconError({ operation })) : Effect.void;
  const cancel = Effect.fn("BeaconService.cancel")(function* (operation: BeaconOperation) {
    const pending = flow;
    flow = undefined;
    if (pending) yield* io(operation, pending.login.close);
    current = credentials
      ? { ...current, phase: "signed-in", authorizationUrl: null, expiresAt: null }
      : empty();
  });
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* cancel("cancelSignIn").pipe(Effect.ignore);
      yield* stop("signOut").pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.suspend(() =>
            child ? io("signOut", child.close).pipe(Effect.ignore) : Effect.void,
          ),
        ),
      );
    }),
  );
  return BeaconService.of({
    startup: Effect.fn("BeaconService.startup")(() =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* restore("status");
          yield* recoverStartup("status");
        }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              current = {
                ...current,
                phase: "error",
                message: "Beacon startup could not be completed. Refresh status to retry.",
              };
            }),
          ),
        ),
      ),
    ),
    status: Effect.fn("BeaconService.status")((owner: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* restore("status");
          yield* recoverStartup("status");
          yield* syncRuntimeCredentials(child, "status");
          if (current.providerInstanceId && child && !child.alive()) {
            yield* stop("status");
            current = {
              ...current,
              phase: "error",
              message: "Beacon provider stopped. Select a model to restart it.",
            };
          }
          return view(owner);
        }),
      ),
    ),
    signIn: Effect.fn("BeaconService.signIn")((owner: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* restore("signIn");
          yield* guard(owner, "signIn");
          if (flow) return view(owner);
          restored = true;
          startupAttemptsRemaining = 0;
          yield* stop("signIn");
          const login = yield* platform.login();
          const pending = { owner, login };
          flow = pending;
          current = {
            ...empty(),
            phase: "signing-in",
            authorizationUrl: login.authorizationUrl as BeaconStatus["authorizationUrl"],
            expiresAt: login.expiresAtIso as BeaconStatus["expiresAt"],
          };
          yield* io("signIn", () => login.credentials).pipe(
            Effect.flatMap((value) =>
              lock.withPermit(
                Effect.gen(function* () {
                  if (flow !== pending) return;
                  // Callback identity is ignored; only authenticated user-clusters is authoritative.
                  const candidate = platform.client({
                    load: async () => value,
                    save: async (updated) => {
                      Object.assign(value, updated);
                    },
                    remove: async () => {},
                  });
                  const account = yield* io("signIn", () => candidate.account());
                  if (flow !== pending) return;
                  credentials = value;
                  yield* persist("signIn", true);
                  current = {
                    ...empty(),
                    phase: "signed-in",
                    account: account.username,
                    clusters: account.clusters,
                  };
                  flow = undefined;
                  yield* io("signIn", login.close);
                  startupAttemptsRemaining = 2;
                  yield* recoverStartup("signIn");
                }),
              ),
            ),
            Effect.catch(() =>
              lock.withPermit(
                Effect.gen(function* () {
                  if (flow !== pending) return;
                  flow = undefined;
                  yield* io("signIn", login.close).pipe(Effect.ignore);
                  current = {
                    ...empty(),
                    phase: "error",
                    message: "Beacon sign-in could not be completed.",
                  };
                }),
              ),
            ),
            Effect.forkIn(scope),
          );
          return view(owner);
        }),
      ),
    ),
    cancelSignIn: Effect.fn("BeaconService.cancelSignIn")((owner: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* guard(owner, "cancelSignIn");
          yield* cancel("cancelSignIn");
          yield* stop("cancelSignIn");
          return view(owner);
        }),
      ),
    ),
    signOut: Effect.fn("BeaconService.signOut")((owner: string) =>
      lock.withPermit(
        Effect.gen(function* () {
          yield* guard(owner, "signOut");
          credentials = undefined;
          restored = true;
          current = empty();
          yield* cancel("signOut").pipe(Effect.ensuring(invalidate("signOut")));
          return view(owner);
        }),
      ),
    ),
    refreshModels: Effect.fn("BeaconService.refreshModels")(
      (input: BeaconRefreshModelsInput, owner: string) =>
        lock
          .withPermit(
            Effect.gen(function* () {
              yield* restore("refreshModels");
              yield* guard(owner, "refreshModels");
              startupAttemptsRemaining = 0;
              yield* syncRuntimeCredentials(child, "refreshModels");
              const runtime = yield* io("refreshModels", async () => {
                try {
                  return await client().discover(input);
                } catch (error) {
                  current = { ...current, message: discoveryFailureMessage(error) };
                  throw new Error("Discovery failed", { cause: error });
                }
              }).pipe(
                Effect.tap(() => persist("refreshModels")),
                Effect.onError(() => invalidate("refreshModels")),
              );
              current = {
                ...current,
                cluster: runtime.cluster,
                models: runtime.models.map(({ id, name, toolUse, imageInput }) => ({
                  id,
                  name,
                  toolUse,
                  imageInput,
                })),
                message: null,
              };
              yield* activateCluster(runtime.cluster, "refreshModels");
              return view(owner);
            }),
          )
          .pipe(Effect.uninterruptible),
    ),
    selectModel: Effect.fn("BeaconService.selectModel")(
      (input: BeaconSelectModelInput, owner: string) =>
        lock
          .withPermit(
            Effect.gen(function* () {
              yield* restore("selectModel");
              yield* guard(owner, "selectModel");
              startupAttemptsRemaining = 0;
              yield* syncRuntimeCredentials(child, "selectModel");
              const runtime = yield* io("selectModel", () =>
                client().discover({ cluster: input.cluster }),
              ).pipe(
                Effect.tap(() => persist("selectModel")),
                Effect.onError(() => invalidate("selectModel")),
              );
              current = {
                ...current,
                cluster: runtime.cluster,
                models: runtime.models.map(({ id, name, toolUse, imageInput }) => ({
                  id,
                  name,
                  toolUse,
                  imageInput,
                })),
              };
              yield* activateCluster(runtime.cluster, "selectModel");
              return view(owner);
            }),
          )
          .pipe(Effect.uninterruptible),
    ),
  });
});
export const layer = Layer.effect(BeaconService, make);
