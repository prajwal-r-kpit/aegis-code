import type { ProviderCredentials } from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Store } from "./beaconPlatformProtocol.mjs";
import { decodeCredentials } from "./textGenerationProtocol.mjs";

// BeaconClient invokes Promise callbacks; keep runtime execution at this adapter boundary.
export function makeBeaconCredentialPromiseAdapter(credentials: ProviderCredentials | undefined) {
  return (): Store => {
    // A rejected refresh must not remove a replacement login.
    let refreshToken: string | undefined;
    return {
      load: () =>
        Effect.runPromise(
          Effect.gen(function* () {
            if (!credentials) return yield* Effect.fail(new Error("Unavailable"));
            const stored = yield* credentials.get;
            const value = yield* Effect.try(() => {
              if (Option.isNone(stored)) throw new Error("Unavailable");
              return decodeCredentials(stored.value);
            });
            refreshToken = value.refreshToken;
            return value;
          }),
        ),
      save: (value) =>
        Effect.runPromise(
          Effect.gen(function* () {
            if (!credentials) return yield* Effect.fail(new Error("Unavailable"));
            const stored = yield* credentials.get;
            const current = yield* Effect.try(() => {
              if (Option.isNone(stored)) throw new Error("Signed out");
              return decodeCredentials(stored.value);
            });
            // A late refresh must not resurrect a sign-out or overwrite a different login.
            if (current.refreshToken !== value.refreshToken) {
              return yield* Effect.fail(new Error("Credentials changed"));
            }
            if (current.expiresAt > value.expiresAt) return;
            yield* credentials.set(new TextEncoder().encode(JSON.stringify(value)));
          }),
        ),
      remove: () =>
        Effect.runPromise(
          Effect.gen(function* () {
            if (!credentials || !refreshToken) return;
            const stored = yield* credentials.get;
            if (Option.isNone(stored)) return;
            const current = yield* Effect.try(() => decodeCredentials(stored.value));
            if (current.refreshToken === refreshToken) yield* credentials.remove;
          }),
        ),
    };
  };
}
