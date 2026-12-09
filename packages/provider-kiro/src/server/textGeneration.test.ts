import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { KiroSettings } from "../settings.ts";
import { makeKiroTextGeneration } from "./textGeneration.ts";

const decodeSettings = Schema.decodeUnknownSync(KiroSettings);
const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const modelSelection = (model = "default") =>
  createModelSelection(ProviderInstanceId.make("kiro-test"), model);
const commitInput = {
  cwd: "/project/should-not-be-used",
  branch: "main",
  stagedSummary: "M login.ts",
  stagedPatch: "diff --git a/login.ts b/login.ts\n+retryLogin();",
  modelSelection: modelSelection(),
};

const makeFakeKiro = (
  reply: string,
  options: { permission?: boolean; autopilot?: "on" | "off" } = {},
) =>
  Effect.sync(() => {
    const received: Array<Record<string, unknown>> = [];
    const launches: Array<{
      command: string;
      args: ReadonlyArray<string>;
      cwd: string | undefined;
    }> = [];
    let closed = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (!ChildProcess.isStandardCommand(command))
          return yield* Effect.die("Expected a standard command");
        launches.push({
          command: command.command,
          args: command.args.map(String),
          cwd: command.options.cwd,
        });
        const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed += 1;
          }),
        );
        const emit = (record: Record<string, unknown>) =>
          Queue.offer(stdout, new TextEncoder().encode(`${JSON.stringify(record)}\n`));
        const sessionId = `session-${launches.length}`;
        let configOptions = [
          {
            id: "autopilot",
            name: "Autopilot",
            type: "select",
            currentValue: String(options.autopilot ?? "on"),
            options: [
              { value: "on", name: "On" },
              { value: "off", name: "Off" },
            ],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "model-a",
            options: [
              { value: "model-a", name: "Model A" },
              { value: "model-b", name: "Model B" },
            ],
          },
        ];
        let promptId: unknown;
        const finishPrompt = () =>
          Effect.gen(function* () {
            const update = (update: Record<string, unknown>) =>
              emit({
                jsonrpc: "2.0",
                method: "session/update",
                params: { sessionId, update },
              });
            yield* update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: reply.slice(0, 12) },
            });
            yield* update({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: reply.slice(12) },
            });
            yield* emit({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
          });
        const decoder = new TextDecoder();
        let buffered = "";
        const onStdin = (chunk: Uint8Array) =>
          Effect.gen(function* () {
            buffered += decoder.decode(chunk, { stream: true });
            const lines = buffered.split("\n");
            buffered = lines.pop() ?? "";
            for (const line of lines.filter((line) => line.length > 0)) {
              const record = decodeLine(line);
              received.push(record);
              const params = (record["params"] ?? {}) as Record<string, unknown>;
              const respond = (result: Record<string, unknown>) =>
                emit({ jsonrpc: "2.0", id: record["id"], result });
              switch (record["method"]) {
                case "initialize":
                  yield* respond({
                    protocolVersion: 2,
                    agentCapabilities: { sessionCapabilities: { delete: {} } },
                    authMethods: [],
                  });
                  break;
                case "session/new":
                  yield* respond({ sessionId, configOptions });
                  break;
                case "session/set_config_option":
                  configOptions = configOptions.map((option) =>
                    option.id === params["configId"]
                      ? { ...option, currentValue: String(params["value"]) }
                      : option,
                  );
                  yield* respond({ configOptions });
                  break;
                case "session/prompt":
                  promptId = record["id"];
                  if (options.permission) {
                    yield* emit({
                      jsonrpc: "2.0",
                      id: "permission-1",
                      method: "session/request_permission",
                      params: {
                        sessionId,
                        toolCall: {
                          toolCallId: "write-1",
                          title: "Write login.ts",
                          kind: "edit",
                          status: "pending",
                        },
                        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
                      },
                    });
                  } else yield* finishPrompt();
                  break;
                case "session/delete":
                  yield* respond({});
                  break;
                default:
                  if (record["id"] === "permission-1") yield* finishPrompt();
                  else return yield* Effect.die(`Unexpected ACP frame: ${line}`);
              }
            }
          });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(999_999_999),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach(onStdin),
          stdout: Stream.fromQueue(stdout),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
    return { spawner, received, launches, closed: () => closed };
  });

const configWrites = (received: ReadonlyArray<Record<string, unknown>>) =>
  received
    .filter((record) => record["method"] === "session/set_config_option")
    .map((record) => record["params"]);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Kiro text generation", (it) => {
  it.effect("generates commit and branch output from chunks in a supervised isolated session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeKiro(
        JSON.stringify({
          subject: "Fix login retries",
          body: "  Retry transient failures.  ",
          branch: "fix/login-retries",
        }),
        { permission: true },
      );
      const generation = yield* makeKiroTextGeneration(
        decodeSettings({ binaryPath: "/configured/kiro-cli" }),
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
      expect(
        yield* generation.generateCommitMessage({ ...commitInput, includeBranch: true }),
      ).toEqual({
        subject: "Fix login retries",
        body: "Retry transient failures.",
        branch: "fix/login-retries",
      });
      expect(configWrites(fake.received)).toEqual([
        { sessionId: "session-1", configId: "autopilot", value: "off" },
      ]);
      expect(fake.received.find((record) => record["id"] === "permission-1")).toEqual({
        jsonrpc: "2.0",
        id: "permission-1",
        result: { outcome: { outcome: "cancelled" } },
      });
      const launch = fake.launches[0]!;
      expect(launch.command).toBe("/configured/kiro-cli");
      expect(launch.args).toEqual(["acp", "--agent-engine=v3", "--auth-method=cli"]);
      expect(launch.cwd).not.toBe(commitInput.cwd);
      expect(launch.cwd).toContain("t3-kiro-text-");
      expect(
        fake.received.find((record) => record["method"] === "session/new")?.["params"],
      ).toMatchObject({ cwd: launch.cwd, mcpServers: [] });
      const prompt = fake.received.find((record) => record["method"] === "session/prompt")?.[
        "params"
      ];
      expect(prompt).toMatchObject({
        prompt: [{ type: "text", text: expect.stringContaining(commitInput.stagedPatch) }],
      });
      expect(fake.received.at(-1)).toMatchObject({
        method: "session/delete",
        params: { sessionId: "session-1" },
      });
      expect(fake.closed()).toBe(1);
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(launch.cwd!)).toBe(false);
    }),
  );

  it.effect("generates PR output from JSON surrounded by assistant text", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeKiro(
        'Here is the JSON:\n```json\n{"title":"Fix login retries","body":"  ## Summary\\nRetry transient failures.  "}\n```',
      );
      const generation = yield* makeKiroTextGeneration(decodeSettings({}), {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
      );
      expect(
        yield* generation.generatePrContent({
          cwd: commitInput.cwd,
          baseBranch: "main",
          headBranch: "fix/login-retries",
          commitSummary: "Fix login retries",
          diffSummary: "M login.ts",
          diffPatch: commitInput.stagedPatch,
          modelSelection: modelSelection("model-b"),
        }),
      ).toEqual({ title: "Fix login retries", body: "## Summary\nRetry transient failures." });
      expect(configWrites(fake.received)).toEqual([
        { sessionId: "session-1", configId: "autopilot", value: "off" },
        { sessionId: "session-1", configId: "model", value: "model-b" },
      ]);
      expect(fake.closed()).toBe(1);
    }),
  );

  it.effect.each(["default", "", "model-a"])(
    "does not overwrite the session model for '%s'",
    (model) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeKiro('{"subject":"Fix login","body":""}', { autopilot: "off" });
        const generation = yield* makeKiroTextGeneration(decodeSettings({}), {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
        );
        yield* generation.generateCommitMessage({
          ...commitInput,
          modelSelection: modelSelection(model),
        });
        expect(configWrites(fake.received)).toEqual([]);
      }),
  );

  it.effect("allows a configured custom model not advertised by the session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeKiro('{"subject":"Fix login","body":""}');
      const generation = yield* makeKiroTextGeneration(
        decodeSettings({ customModels: ["custom-model"] }),
        {},
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
      yield* generation.generateCommitMessage({
        ...commitInput,
        modelSelection: modelSelection("custom-model"),
      });
      expect(configWrites(fake.received)).toContainEqual({
        sessionId: "session-1",
        configId: "model",
        value: "custom-model",
      });
    }),
  );

  it.effect.each(["Not JSON", '{"subject":"Fix login","body":[]}'])(
    "preserves structured-output errors and cleans up for %s",
    (reply) =>
      Effect.gen(function* () {
        const fake = yield* makeFakeKiro(reply);
        const generation = yield* makeKiroTextGeneration(decodeSettings({}), {}).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
        );
        const error = yield* generation.generateCommitMessage(commitInput).pipe(Effect.flip);
        expect(error).toBeInstanceOf(TextGenerationError);
        expect(error.operation).toBe("generateCommitMessage");
        expect(error.detail).toBe("Kiro returned invalid structured output.");
        expect(Schema.isSchemaError(error.cause)).toBe(true);
        expect(fake.received.at(-1)).toMatchObject({ method: "session/delete" });
        expect(fake.closed()).toBe(1);
      }),
  );
});
