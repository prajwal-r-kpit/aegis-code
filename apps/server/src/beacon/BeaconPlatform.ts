import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BeaconError } from "@t3tools/contracts";
import { type Credentials, BeaconClient, type Store } from "./protocol.mjs";

export interface Login {
  authorizationUrl: string;
  expiresAt: number;
  expiresAtIso: string;
  credentials: Promise<Credentials>;
  close(): Promise<void>;
}
export interface Child {
  serverUrl: string;
  password: string;
  runtimeHome: string;
  models: ReadonlyArray<{ id: string; name: string }>;
  close(): Promise<void>;
  credentials(): Promise<Credentials | undefined>;
  readonly alive: () => boolean;
}
export class BeaconPlatform extends Context.Service<
  BeaconPlatform,
  {
    readonly client: (store: Store, signal?: AbortSignal) => BeaconClient;
    readonly login: () => Effect.Effect<Login, BeaconError>;
    readonly launch: (
      cluster: string,
      credentials: Credentials,
      binary: string,
      stateDir: string,
    ) => Effect.Effect<Child, BeaconError>;
  }
>()("t3/beacon/BeaconPlatform") {}

import * as runtime from "./platformRuntime.mjs";
import * as aegisRuntime from "./aegisRuntime.mjs";
const make = Effect.sync(() =>
  BeaconPlatform.of({
    client: (store, signal) => new BeaconClient({ store, ...(signal ? { signal } : {}) }),
    login: Effect.fn("BeaconPlatform.login")(() =>
      Effect.tryPromise({
        try: runtime.login,
        catch: () => new BeaconError({ operation: "signIn" }),
      }),
    ),
    launch: Effect.fn("BeaconPlatform.launch")(
      (cluster: string, credentials: Credentials, binary: string, stateDir: string) =>
        Effect.tryPromise({
          try: () => aegisRuntime.launch(cluster, credentials, binary, stateDir),
          catch: (error) =>
            new BeaconError({
              operation: "selectModel",
              ...(error instanceof aegisRuntime.RuntimeSetupError ? { stage: error.stage } : {}),
            }),
        }),
    ),
  }),
);
export const layer = Layer.effect(BeaconPlatform, make);
