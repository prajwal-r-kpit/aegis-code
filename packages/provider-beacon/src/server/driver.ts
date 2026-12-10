import type { ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as DateTime from "effect/DateTime";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import { makeBeaconTextGeneration } from "./textGeneration.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { BeaconSettings } from "../settings.ts";
import {
  BEACON_PROVIDER,
  BeaconAdapterV2Driver,
  validateCatalog,
  projectCatalog,
  runtimePassword,
  type BeaconAdapterV2DriverEnv,
} from "./adapter.ts";
import { decode, Health, makeAegisProtocol, negotiateCapabilities } from "./protocol.ts";
import { readSkills } from "./skills.ts";
import { readConfiguredMcpInventory } from "./runtime.ts";
import {
  makeUnavailableUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import { probeBeaconUsageLimits } from "./usageLimits.ts";

const decodeSyncBeaconSettings = Schema.decodeSync(BeaconSettings);

export const BeaconDriver: ProviderDriver<BeaconSettings, BeaconDriverEnv> = {
  driverKind: BEACON_PROVIDER,
  metadata: { displayName: "Beacon", supportsMultipleInstances: true, hasDefaultInstance: false },
  configSchema: BeaconSettings,
  defaultConfig: () => decodeSyncBeaconSettings({}),
  create: Effect.fn("BeaconDriver.create")(function* (input) {
    const changes = yield* PubSub.unbounded<ServerProvider>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
    const rescans = yield* PubSub.unbounded<string>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(rescans));
    const workspaces = new Set<string>();
    const identity = defaultProviderContinuationIdentity({
      driverKind: BEACON_PROVIDER,
      instanceId: input.instanceId,
    });
    const baseline = (): ServerProvider => ({
      instanceId: input.instanceId,
      driver: BEACON_PROVIDER,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.accentColor ? { accentColor: input.accentColor } : {}),
      continuation: { groupKey: identity.continuationKey },
      enabled: input.enabled,
      installed: false,
      version: null,
      status: input.enabled ? "error" : "disabled",
      auth: { status: "unknown" },
      checkedAt: new Date().toISOString(),
      models: [],
      slashCommands: [],
      skills: [],
      supportedRuntimeModes: ["full-access"],
      showInteractionModeToggle: false,
      reportsContextWindow: true,
      supportsConversationRollback: false,
      supportsTextGeneration: false,
      setup: { canAuthenticate: false, canInstall: false },
    });
    let current = baseline();
    const generation = yield* makeBeaconTextGeneration(input);
    const refresh = Effect.fn("BeaconDriver.refresh")(function* () {
      const inventory = input.config.runtimeHome
        ? yield* Effect.promise(() => readConfiguredMcpInventory())
        : {};
      const supportsTextGeneration = yield* generation.available;
      if (!input.enabled) {
        current = { ...baseline(), ...inventory };
        yield* PubSub.publish(changes, current);
        return current;
      }
      const result = yield* Effect.tryPromise({
        try: async (signal) => {
          const client = makeAegisProtocol(input.config.serverUrl, runtimePassword(input.config));
          const health = decode(Health, await client.json("/health", "GET", undefined, signal));
          if (!health.healthy) throw new Error();
          const capabilities = await negotiateCapabilities(client, health, signal);
          const catalog = validateCatalog(
            input.config,
            await client.json("/models", "GET", undefined, signal),
          );
          const usageLimits = await probeBeaconUsageLimits(client, capabilities, signal);
          return { health, catalog, capabilities, usageLimits };
        },
        catch: () =>
          new ProviderDriverError({
            driver: BEACON_PROVIDER,
            instanceId: input.instanceId,
            detail:
              "Beacon runtime could not be verified. Check the managed endpoint, authentication and cluster model catalog.",
          }),
      }).pipe(Effect.result);
      const usageLimits = resolveUsageLimitsAfterProbe({
        published: current.usageLimits,
        probed:
          result._tag === "Success"
            ? result.success.usageLimits
            : makeUnavailableUsageLimits({
                checkedAt: DateTime.formatIso(yield* DateTime.now),
                reason: "probeFailed",
              }),
      });
      current =
        result._tag === "Success"
          ? {
              ...baseline(),
              installed: true,
              version: /^[a-zA-Z0-9.+_-]{1,64}$/u.test(result.success.health.version)
                ? result.success.health.version
                : null,
              status: "ready",
              auth: { status: "authenticated", type: "beacon" },
              supportedRuntimeModes:
                result.success.capabilities?.features.sessionConfig &&
                result.success.capabilities.features.isolatedProviders &&
                result.success.capabilities.features.sessionPermissionModes
                  ? [
                      ...(result.success.capabilities.permissionModes.includes("ask")
                        ? ["approval-required" as const]
                        : []),
                      ...(result.success.capabilities.permissionModes.includes("auto")
                        ? ["auto-accept-edits" as const]
                        : []),
                      ...(result.success.capabilities.permissionModes.includes("yolo")
                        ? ["full-access" as const]
                        : []),
                    ]
                  : ["full-access"],
              supportsTextGeneration,
              models: projectCatalog(input.config, result.success.catalog).map((model) => ({
                ...model,
                supportsTextGeneration,
              })),
            }
          : {
              ...baseline(),
              installed: current.installed,
              message:
                "Beacon runtime could not be verified. Check the managed endpoint, authentication and cluster model catalog.",
            };
      current = { ...current, ...inventory, ...(usageLimits ? { usageLimits } : {}) };
      if (current.status === "ready") {
        const skills = yield* Effect.tryPromise({
          try: (signal) =>
            readSkills(
              makeAegisProtocol(input.config.serverUrl, runtimePassword(input.config)),
              undefined,
              signal,
            ),
          catch: () =>
            new ProviderDriverError({
              driver: BEACON_PROVIDER,
              instanceId: input.instanceId,
              detail: "Aegis skills could not be discovered.",
            }),
        }).pipe(Effect.result);
        current = {
          ...current,
          skills: skills._tag === "Success" ? (skills.success?.skills ?? []) : [],
          ...(skills._tag === "Failure"
            ? { message: "Aegis skills could not be discovered. Refresh the provider to retry." }
            : skills.success === undefined
              ? { message: "Update Aegis CLI to enable skills." }
              : skills.success.warnings.length
                ? { message: "Some Aegis skills could not be loaded. Check the CLI skill files." }
                : {}),
        };
      }
      yield* PubSub.publish(changes, current);
      for (const cwd of workspaces) yield* PubSub.publish(rescans, cwd);
      return current;
    });
    const adapter = yield* BeaconAdapterV2Driver.create(input).pipe(
      Effect.mapError(
        () =>
          new ProviderDriverError({
            driver: BEACON_PROVIDER,
            instanceId: input.instanceId,
            detail: "Could not create Beacon adapter.",
          }),
      ),
    );
    yield* refresh();
    return {
      instanceId: input.instanceId,
      driverKind: BEACON_PROVIDER,
      continuationIdentity: identity,
      displayName: input.displayName,
      accentColor: input.accentColor,
      enabled: input.enabled,
      orchestrationAdapter: adapter,
      workspaceRescans: Stream.fromPubSub(rescans),
      snapshotForCwd: Effect.fn("BeaconDriver.snapshotForCwd")(function* (cwd: string) {
        if (current.status !== "ready") return current;
        workspaces.delete(cwd);
        workspaces.add(cwd);
        if (workspaces.size > 32) workspaces.delete(workspaces.values().next().value!);
        const catalog = yield* Effect.tryPromise({
          try: (signal) =>
            readSkills(
              makeAegisProtocol(input.config.serverUrl, runtimePassword(input.config)),
              cwd,
              signal,
            ),
          catch: () =>
            new ProviderDriverError({
              driver: BEACON_PROVIDER,
              instanceId: input.instanceId,
              detail: "Aegis workspace skills could not be discovered.",
            }),
        });
        return { ...current, skills: catalog?.skills ?? [] };
      }),
      textGeneration: generation.textGeneration,
      snapshot: {
        getSnapshot: Effect.sync(() => current),
        refresh: refresh(),
        isAwaitingFirstCheck: Effect.succeed(false),
        streamChanges: Stream.fromPubSub(changes),
        applyUsageLimits: () => Effect.void,
        resolveMaintenance: () =>
          Effect.succeed({ provider: BEACON_PROVIDER, packageName: null, update: null }),
      },
    };
  }),
};
export type BeaconDriverEnv = BeaconAdapterV2DriverEnv;
