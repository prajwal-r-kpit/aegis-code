import type * as Schema from "effect/Schema";
import type { ProviderDriverCreateInput } from "@t3tools/provider-core/server/driver";
import type * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type { BeaconSettings } from "../settings.ts";
import type { Credentials, Store } from "./beaconPlatformProtocol.mjs";

export function textGenerationFailureMessage(error: unknown): string;
export function isManagedTextGeneration(input: ProviderDriverCreateInput<BeaconSettings>): boolean;
export function decodeCredentials(bytes: Uint8Array): Credentials;
export function generateText(
  input: ProviderDriverCreateInput<BeaconSettings>,
  request: Pick<
    TextGenerationOperations.Request<Schema.Top>,
    "modelSelection" | "prompt" | "investigate" | "attachments"
  >,
  store: Store,
  options?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<string>;
