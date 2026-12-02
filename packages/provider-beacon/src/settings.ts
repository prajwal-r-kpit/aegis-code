import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  secretSetting,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const BeaconSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("aegis").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Aegis executable used by the server-managed launcher.",
        providerSettingsForm: { placeholder: "aegis", clearWhenEmpty: "omit" },
      }),
    ),
    runtimeHome: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        description:
          "Isolated managed home containing the configured Beacon credentials and cluster.",
        providerSettingsForm: { hidden: true },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description:
          "Authenticated aegis serve endpoint supplied by the runtime manager. External endpoints must be started with --mode=yolo for promptless Full Access; native deny rules still apply.",
      }),
    ),
    serverPassword: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        providerSettingsForm: { control: "password", clearWhenEmpty: "omit" },
      }),
    ),
    cluster: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("ade")),
      Schema.annotateKey({ title: "Cluster" }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "cluster", "serverUrl", "serverPassword"] },
);
export type BeaconSettings = typeof BeaconSettings.Type;
