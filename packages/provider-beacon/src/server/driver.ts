import { TextGenerationError, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
} from "@t3tools/provider-core/server/driver";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { BeaconSettings } from "../settings.ts";
import {
  BEACON_PROVIDER,
  BeaconAdapterV2Driver,
  validateCatalog,
  projectCatalog,
  runtimePassword,
} from "./adapter.ts";
import { decode, Health, makeAegisProtocol } from "./protocol.ts";

const decodeSyncBeaconSettings = Schema.decodeSync(BeaconSettings);

const unsupported = (operation: string) =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Beacon serve does not expose a tool-free text generation API.",
    }),
  );
const textGeneration: ProviderTextGeneration = {
  generateCommitMessage: () => unsupported("generateCommitMessage"),
  generatePrContent: () => unsupported("generatePrContent"),
  generateBranchName: () => unsupported("generateBranchName"),
  generateThreadTitle: () => unsupported("generateThreadTitle"),
  generateReviewGuide: () => unsupported("generateReviewGuide"),
  generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
};
export const BeaconDriver: ProviderDriver<BeaconSettings> = {
  driverKind: BEACON_PROVIDER,
  metadata: { displayName: "Beacon", supportsMultipleInstances: true, hasDefaultInstance: false },
  configSchema: BeaconSettings,
  defaultConfig: () => decodeSyncBeaconSettings({}),
  create: Effect.fn("BeaconDriver.create")(function* (input) {
    const changes = yield* PubSub.unbounded<ServerProvider>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(changes));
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
    const refresh = Effect.gen(function* () {
      if (!input.enabled) {
        current = baseline();
        return current;
      }
      const result = yield* Effect.tryPromise({
        try: async (signal) => {
          const client = makeAegisProtocol(input.config.serverUrl, runtimePassword(input.config));
          const health = decode(Health, await client.json("/health", "GET", undefined, signal));
          if (!health.healthy) throw new Error();
          const catalog = validateCatalog(
            input.config,
            await client.json("/models", "GET", undefined, signal),
          );
          return { health, catalog };
        },
        catch: () =>
          new ProviderDriverError({
            driver: BEACON_PROVIDER,
            instanceId: input.instanceId,
            detail:
              "Beacon runtime could not be verified. Check the managed endpoint, authentication and cluster model catalog.",
          }),
      }).pipe(Effect.result);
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
              models: projectCatalog(input.config, result.success.catalog),
            }
          : {
              ...baseline(),
              message:
                "Beacon runtime could not be verified. Check the managed endpoint, authentication and cluster model catalog.",
            };
      yield* PubSub.publish(changes, current);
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
    yield* refresh;
    return {
      instanceId: input.instanceId,
      driverKind: BEACON_PROVIDER,
      continuationIdentity: identity,
      displayName: input.displayName,
      accentColor: input.accentColor,
      enabled: input.enabled,
      orchestrationAdapter: adapter,
      textGeneration,
      snapshot: {
        getSnapshot: Effect.sync(() => current),
        refresh,
        isAwaitingFirstCheck: Effect.succeed(false),
        streamChanges: Stream.fromPubSub(changes),
        applyUsageLimits: () => Effect.void,
        resolveMaintenance: () =>
          Effect.succeed({ provider: BEACON_PROVIDER, packageName: null, update: null }),
      },
    };
  }),
};
export type BeaconDriverEnv = never;
