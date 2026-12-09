import { TextGenerationError } from "@t3tools/contracts";
import {
  findModelConfigOption,
  findSessionConfigOption,
} from "@t3tools/provider-acp/server/runtimeModel";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { readCustomModelEntries } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { KiroSettings } from "../settings.ts";
import { KIRO_AUTOPILOT_CONFIG_ID, makeKiroAcpRuntime } from "./acpSupport.ts";

const isTextGenerationError = Schema.is(TextGenerationError);

export const makeKiroTextGeneration = Effect.fn("KiroTextGeneration.make")(function* (
  settings: KiroSettings,
  environment: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const run: TextGenerationOperations.Runner = Effect.fn("KiroTextGeneration.run")(
    function* (request) {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kiro-text-" });
      const runtime = yield* makeKiroAcpRuntime({
        settings,
        environment,
        cwd,
        clientInfo: { name: "t3-text-generation", version: "1.0.0" },
        authenticateOnAuthRequired: false,
        mcpServers: [],
        customModels: readCustomModelEntries(settings.customModels).map((entry) => entry.slug),
      });
      const output = yield* Ref.make("");
      yield* runtime.handleSessionUpdate(({ update }) => {
        if (update.sessionUpdate === "agent_message" && update.content != null) {
          return Ref.set(
            output,
            update.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
          );
        }
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
          return Effect.void;
        }
        const chunk = update.content.text;
        return Ref.update(output, (text) => text + chunk);
      });
      yield* runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "cancelled" } } as const),
      );
      const started = yield* runtime.start();
      yield* Effect.addFinalizer(() =>
        runtime
          .deleteSession(started.sessionId)
          .pipe(Effect.interruptible, Effect.timeout("5 seconds"), Effect.ignore),
      );
      const options = yield* runtime.getConfigOptions;
      const autopilot = findSessionConfigOption(options, KIRO_AUTOPILOT_CONFIG_ID);
      if (autopilot !== undefined && autopilot.currentValue !== "off") {
        yield* runtime.setConfigOption(autopilot.id, "off");
      }
      const model = request.modelSelection.model;
      const modelOption = findModelConfigOption(options);
      if (model.length > 0 && model !== "default" && modelOption?.currentValue !== model) {
        if (modelOption !== undefined) {
          yield* runtime.setConfigOption(modelOption.id, model, {
            allowUnlistedValue: readCustomModelEntries(settings.customModels).some(
              (entry) => entry.slug === model,
            ),
          });
        } else if (started.sessionSetupResult.models != null) {
          yield* runtime.setSessionModel(model);
        }
      }
      yield* runtime.prompt({ prompt: [{ type: "text", text: request.prompt }] });
      return yield* TextGenerationOperations.decodeJsonReply(
        request,
        "Kiro",
        yield* Ref.get(output),
      );
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: "3 minutes",
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: "Kiro did not answer the text generation request in time.",
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: request.operation,
                detail: "The Kiro text generation request failed.",
                cause,
              }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
  );
  return TextGenerationOperations.fromRunner(
    "KiroTextGeneration",
    TextGenerationOperations.withoutInvestigation("Kiro", run),
  );
});
