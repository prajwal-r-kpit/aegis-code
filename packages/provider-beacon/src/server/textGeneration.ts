import { TextGenerationError } from "@t3tools/contracts";
import type { ProviderDriverCreateInput } from "@t3tools/provider-core/server/driver";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type { BeaconSettings } from "../settings.ts";
import { makeBeaconCredentialPromiseAdapter } from "./beaconCredentialPromiseAdapter.ts";
import {
  decodeCredentials,
  generateText,
  isManagedTextGeneration,
} from "./textGenerationProtocol.mjs";

export const makeBeaconTextGeneration = Effect.fn("makeBeaconTextGeneration")(function* (
  input: ProviderDriverCreateInput<BeaconSettings>,
) {
  const host = yield* Effect.serviceOption(ProviderHost);
  const credentials =
    isManagedTextGeneration(input) && Option.isSome(host)
      ? yield* host.value.credentials("beacon", "server")
      : undefined;
  const lock = yield* Semaphore.make(1);
  const makeCredentialStore = makeBeaconCredentialPromiseAdapter(credentials);
  const available = credentials
    ? credentials.get.pipe(
        Effect.flatMap((value) =>
          Effect.try(() => {
            if (Option.isNone(value)) return false;
            decodeCredentials(value.value);
            return true;
          }),
        ),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);
  const run: TextGenerationOperations.Runner = Effect.fn("BeaconTextGeneration.run")(function* (
    request,
  ) {
    const store = makeCredentialStore();
    const text = yield* Effect.tryPromise({
      try: (signal) => generateText(input, request, store, { signal }),
      catch: () =>
        new TextGenerationError({
          operation: request.operation,
          detail:
            "Beacon text generation failed. Check Beacon sign-in and the selected cluster model.",
        }),
    });
    return yield* TextGenerationOperations.decodeJsonReply(request, "Beacon", text).pipe(
      Effect.mapError(
        () =>
          new TextGenerationError({
            operation: request.operation,
            detail: "Beacon returned invalid structured output.",
          }),
      ),
    );
  }, lock.withPermit);
  return {
    available,
    textGeneration: TextGenerationOperations.fromRunner(
      "BeaconTextGeneration",
      TextGenerationOperations.withoutInvestigation("Beacon", run),
    ),
  };
});
