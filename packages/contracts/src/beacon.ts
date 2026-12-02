import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { SignInUrl } from "./providerSetup.ts";

const BeaconIdentifier = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const BeaconDisplayString = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

export const BeaconModel = Schema.Struct({
  id: BeaconIdentifier,
  name: BeaconDisplayString,
  toolUse: Schema.Boolean,
  imageInput: Schema.Boolean,
});
export type BeaconModel = typeof BeaconModel.Type;

export const BeaconStatus = Schema.Struct({
  phase: Schema.Literals(["signed-out", "signing-in", "signed-in", "error"]),
  authorizationUrl: Schema.NullOr(SignInUrl),
  expiresAt: Schema.NullOr(IsoDateTime),
  account: Schema.NullOr(BeaconDisplayString),
  clusters: Schema.Array(BeaconIdentifier).check(Schema.isMaxLength(128)),
  models: Schema.Array(BeaconModel).check(Schema.isMaxLength(1_024)),
  cluster: Schema.NullOr(BeaconIdentifier),
  model: Schema.NullOr(BeaconIdentifier),
  message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_048))),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
});
export type BeaconStatus = typeof BeaconStatus.Type;

// Sign-in discovers the account's clusters before a cluster/model can be selected.
export const BeaconSignInInput = Schema.Struct({});
export type BeaconSignInInput = typeof BeaconSignInInput.Type;

export const BeaconRefreshModelsInput = Schema.Struct({
  cluster: BeaconIdentifier,
});
export type BeaconRefreshModelsInput = typeof BeaconRefreshModelsInput.Type;

export const BeaconSelectModelInput = Schema.Struct({
  cluster: BeaconIdentifier,
  model: BeaconIdentifier,
});
export type BeaconSelectModelInput = typeof BeaconSelectModelInput.Type;

export const BeaconOperation = Schema.Literals([
  "status",
  "signIn",
  "cancelSignIn",
  "signOut",
  "refreshModels",
  "selectModel",
]);
export type BeaconOperation = typeof BeaconOperation.Type;

// Never expose OAuth codes, credentials, upstream response bodies, or native error text.
export class BeaconError extends Schema.TaggedError<BeaconError>()("BeaconError", {
  operation: BeaconOperation,
  stage: Schema.optionalKey(
    Schema.Literals([
      "provision",
      "launch",
      "health",
      "catalog",
      "managed-home",
      "spawn",
      "exit",
      "timeout",
      "output",
      "aborted",
    ]),
  ),
}) {
  override get message(): string {
    return "The Beacon operation could not be completed.";
  }
}
