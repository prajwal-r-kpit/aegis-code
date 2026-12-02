import { WS_METHODS, type BeaconStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import { AtomRegistry, type Atom } from "effect/reactivity";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { createEnvironmentQueryAtomFamily, createEnvironmentRpcCommand } from "./runtime.ts";
import { beaconShouldPoll } from "./beaconFlow.ts";
export { beaconShouldPoll } from "./beaconFlow.ts";

export function createBeaconAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  const status = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:beacon:status",
    tag: WS_METHODS.beaconStatus,
  });
  const observed = new WeakMap<BeaconStatus, number>();
  const query = createEnvironmentQueryAtomFamily<R, ER, {}, BeaconStatus, never>(runtime, {
    label: "environment-data:beacon:status-query",
    idleTtlMs: 0,
    refreshIntervalMs: 2_000,
    execute: Effect.fn("Beacon.statusQuery")(
      function* (
        _input: {},
        _emit: (value: BeaconStatus) => Effect.Effect<void>,
        previous: Option.Option<BeaconStatus>,
      ) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const registry = yield* AtomRegistry.AtomRegistry;
        const result = yield* status.run(registry, {
          environmentId: supervisor.target.environmentId,
          input: {},
        });
        const now = yield* Clock.currentTimeMillis;
        const prior = previous._tag === "Some" ? previous.value : null;
        const startedAt =
          prior?.phase === "signing-in" &&
          prior.authorizationUrl === result.authorizationUrl &&
          prior.expiresAt === result.expiresAt
            ? (observed.get(prior) ?? now)
            : now;
        observed.set(result, startedAt);
        return result;
      },
      Effect.orElseSucceed((): BeaconStatus => ({
        phase: "error",
        authorizationUrl: null,
        expiresAt: null,
        account: null,
        clusters: [],
        models: [],
        cluster: null,
        model: null,
        message: null,
        providerInstanceId: null,
      })),
    ),
    isFinal: (value) => {
      // @effect-diagnostics-next-line globalDate:off - Bounds the browser SSO polling window.
      return !beaconShouldPoll(value, Date.now(), observed.get(value) ?? 0);
    },
  });
  const invalidate = (
    environmentId: Parameters<typeof query>[0]["environmentId"],
    registry: AtomRegistry.AtomRegistry,
  ) => Effect.sync(() => registry.refresh(query({ environmentId, input: {} })));
  return {
    beaconStatus: status,
    beaconStatusQuery: query,
    beaconSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:beacon:sign-in",
      tag: WS_METHODS.beaconSignIn,
      onSuccess: ({ environmentId }, registry) => invalidate(environmentId, registry),
    }),
    beaconCancelSignIn: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:beacon:cancel-sign-in",
      tag: WS_METHODS.beaconCancelSignIn,
      onSuccess: ({ environmentId }, registry) => invalidate(environmentId, registry),
    }),
    beaconSignOut: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:beacon:sign-out",
      tag: WS_METHODS.beaconSignOut,
      onSuccess: ({ environmentId }, registry) => invalidate(environmentId, registry),
    }),
    beaconRefreshModels: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:beacon:refresh-models",
      tag: WS_METHODS.beaconRefreshModels,
      onSuccess: ({ environmentId }, registry) => invalidate(environmentId, registry),
    }),
    beaconSelectModel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:beacon:select-model",
      tag: WS_METHODS.beaconSelectModel,
      onSuccess: ({ environmentId }, registry) => invalidate(environmentId, registry),
    }),
  };
}
