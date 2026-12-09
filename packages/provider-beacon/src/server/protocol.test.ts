import { describe, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import {
  ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { BeaconSettings } from "../settings.ts";
import {
  BeaconAdapterV2Driver,
  validateCatalog,
  projectCatalog,
  nativeForkBoundary,
  checkPolicy,
  negotiatedBeaconCapabilities,
} from "./adapter.ts";
import * as BeaconRuntime from "./runtime.ts";
import { makeAegisProtocol, negotiateCapabilities, decode, Health } from "./protocol.ts";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderAdapterV2Event } from "@t3tools/provider-core/server/ProviderAdapter";

const settings = Schema.decodeSync(BeaconSettings)({
  customModels: [{ slug: "test-model", name: "Test" }],
});
const model = {
  id: "test-model",
  name: "Test",
  provider: "beacon",
  contextWindow: 1000,
  maxOutputTokens: 100,
  canReason: true,
  variants: ["low", "high"],
  supportsAttachments: true,
};
const attachmentServices = Layer.merge(
  Layer.succeed(ProviderHost, {
    resolveAttachmentPath: () => null,
  } as never),
  Layer.succeed(FileSystem.FileSystem, {
    stat: () => Effect.die("Unexpected attachment stat"),
    readFile: () => Effect.die("Unexpected attachment read"),
  } as never),
);
const nativeCapabilities = {
  schemaVersion: 1 as const,
  protocol: "aegis-native" as const,
  protocolVersion: 1 as const,
  features: {
    sessionConfig: true,
    isolatedProviders: true,
    systemContext: true,
    fork: true,
    rollback: true,
    todos: true,
    turnUsage: true,
    subagents: true,
    permissionOrigin: true,
    sessionPermissionModes: true,
    runtimeMcp: false,
    structuredQuestions: false,
    eventReplay: false,
  },
  permissionModes: ["ask", "auto", "yolo"] as ("ask" | "auto" | "yolo")[],
};
const backgroundHarness = Effect.fn("test.Beacon.backgroundHarness")(function* (
  options: { handshakeVersion?: string; native?: boolean; supportsAttachments?: boolean } = {},
) {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let nativeStatus = "idle";
  let contextTokens = 0;
  let nativeTasks: unknown[] = [];
  let nativeMessages: unknown[] = [];
  let reusedForkIds = false;
  let abortFails = false;
  let promptGate: Promise<void> | undefined;
  let taskGate: Promise<void> | undefined;
  let promptStatus = 204;
  let skillsStatus = 200;
  let nativeSkills: unknown[] = [];
  let imageBytes: Uint8Array = new Uint8Array([1, 2, 3]);
  let imageSize = 3n;
  let imageType = "File";
  let imageReadFails = false;
  const promptReached = Promise.withResolvers<void>();
  const tasksReached = Promise.withResolvers<void>();
  const paths: string[] = [];
  const bodies: unknown[] = [];
  const push = (type: string, properties: unknown) =>
    controller.enqueue(
      encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, properties })}\n\n`),
    );
  const native = () => ({
    id: "native",
    title: "Test",
    status: nativeStatus,
    contextTokens,
    createdAt: 1,
    updatedAt: 1,
  });
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    if (path === "/event")
      return new Response(
        new ReadableStream({
          start(value) {
            controller = value;
            push("server.connected", {
              directory: "/test",
              version: options.handshakeVersion ?? "1",
            });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (path === "/health")
      return Response.json({
        healthy: true,
        version: "1",
        pid: 1,
        directory: "/test",
        model: {},
        ...(options.native
          ? { protocol: "aegis-native", protocolVersion: 1, capabilities: nativeCapabilities }
          : {}),
      });
    if (path === "/capabilities")
      return options.native
        ? Response.json(nativeCapabilities)
        : new Response(null, { status: 404 });
    if (path.endsWith("/config"))
      return Response.json(
        init?.method === "PUT"
          ? JSON.parse(String(init.body))
          : { model: model.id, variant: "", permissionMode: "ask" },
      );
    if (path.endsWith("/messages"))
      return Response.json({
        messages: path === "/sessions/native/messages" ? nativeMessages : [],
      });
    if (path.endsWith("/fork"))
      return Response.json({
        session: { ...native(), id: "fork" },
        sourceSessionID: "native",
        messageIDMap: Object.fromEntries(
          nativeMessages.map((message) => [
            (message as { id: string }).id,
            reusedForkIds
              ? (message as { id: string }).id
              : `copy-${(message as { id: string }).id}`,
          ]),
        ),
      });
    if (path.endsWith("/todos")) return Response.json({ sessionID: "native", todos: [] });
    if (path === "/models")
      return Response.json({
        models: [{ ...model, supportsAttachments: options.supportsAttachments ?? true }],
        current: { id: model.id, variant: "" },
      });
    if (path === "/skills")
      return skillsStatus === 200
        ? Response.json({ skills: nativeSkills, warnings: [] })
        : new Response(null, { status: skillsStatus });
    if (path === "/sessions" || path === "/sessions/native") return Response.json(native());
    if (path.endsWith("/tasks")) {
      if (taskGate) {
        tasksReached.resolve();
        await taskGate;
      }
      return Response.json({ tasks: nativeTasks });
    }
    if (path === "/permissions") return Response.json({ permissions: [] });
    if (path.endsWith("/abort") && abortFails)
      return new Response("private-abort-error", { status: 500 });
    if (path.endsWith("/prompt")) {
      promptReached.resolve();
      if (promptGate) await promptGate;
      return new Response(null, { status: promptStatus });
    }
    return new Response(null, { status: 204 });
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  const selection = ModelSelection.make({
    instanceId: ProviderInstanceId.make("test"),
    model: model.id,
  });
  const policy = {
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    cwd: "/test",
  };
  const driver = yield* BeaconAdapterV2Driver.create({
    instanceId: selection.instanceId,
    displayName: undefined,
    environment: {} as never,
    enabled: true,
    config: { ...settings, serverUrl: "http://localhost/", serverPassword: "synthetic" },
  }).pipe(
    Effect.provideService(ProviderHost, {
      resolveAttachmentPath: (attachment: { id: string }) =>
        attachment.id === "image"
          ? "/test-attachments/image"
          : attachment.id === "file"
            ? "/test-attachments/docker-compose 1.yml"
            : null,
    } as never),
    Effect.provideService(FileSystem.FileSystem, {
      stat: () => Effect.succeed({ type: imageType, size: imageSize }),
      readFile: () =>
        imageReadFails ? Effect.fail("private-read-path") : Effect.succeed(imageBytes),
    } as never),
  );
  const runtime = yield* driver.openSession({
    threadId: ThreadId.make("app"),
    providerSessionId: ProviderSessionId.make("session"),
    modelSelection: selection,
    runtimePolicy: policy,
  });
  const thread = yield* runtime.ensureThread({
    threadId: ThreadId.make("app"),
    modelSelection: selection,
    runtimePolicy: policy,
  });
  const input: ProviderAdapterV2TurnInput = {
    threadId: ThreadId.make("app"),
    appThread: { id: "app", title: "Test", lineage: { rootThreadId: "app" } } as never,
    runId: "run" as never,
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: "attempt" as never,
    rootNodeId: "root" as never,
    providerThread: thread,
    message: {
      messageId: "user" as never,
      text: "Test",
      attachments: [],
      createdBy: "user",
      creationSource: "server",
    },
    modelSelection: selection,
    runtimePolicy: policy,
  };
  const events: ProviderAdapterV2Event[] = [];
  let waiter:
    | { predicate: (event: ProviderAdapterV2Event) => boolean; done: Deferred.Deferred<void> }
    | undefined;
  yield* runtime.events.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        events.push(event);
        if (waiter?.predicate(event)) yield* Deferred.succeed(waiter.done, undefined);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  const barrier = Effect.fn("test.Beacon.barrier")(function* (
    predicate: (event: ProviderAdapterV2Event) => boolean,
    send: () => void,
  ) {
    const done = yield* Deferred.make<void>();
    waiter = { predicate, done };
    send();
    yield* Deferred.await(done);
    waiter = undefined;
  });
  const message = (text: string, sessionID = "native", role = "assistant") =>
    push("message.updated", {
      id: text,
      sessionID,
      role,
      parts: [{ type: "text", text }],
      createdAt: 1,
      updatedAt: 2,
    });
  const task = (status: string, id = "private-task", parentSessionID = "native") => ({
    id,
    parentSessionID,
    childSessionID: "private-child",
    agent: "private-agent",
    description: "private-description",
    status,
    result: "private-result",
    error: "private-error",
  });
  return {
    runtime,
    setMessages: (value: unknown[]) => {
      nativeMessages = value;
    },
    thread,
    input,
    events,
    paths,
    bodies,
    push,
    message,
    task,
    barrier,
    promptReached: promptReached.promise,
    tasksReached: tasksReached.promise,
    setTaskGate: (value: Promise<void>) => {
      taskGate = value;
    },
    setPromptStatus: (value: number) => {
      promptStatus = value;
    },
    setImage: (
      bytes: Uint8Array,
      size = BigInt(bytes.length),
      type = "File",
      readFails = false,
    ) => {
      imageBytes = bytes;
      imageSize = size;
      imageType = type;
      imageReadFails = readFails;
    },
    setTasks: (value: unknown[]) => {
      nativeTasks = value;
    },
    setSkills: (value: unknown[], status = 200) => {
      nativeSkills = value;
      skillsStatus = status;
    },
    setContextTokens: (value: number) => {
      contextTokens = value;
    },
    setStatus: (value: string) => {
      nativeStatus = value;
    },
    setAbortFailure: () => {
      abortFails = true;
    },
    setPromptGate: (value: Promise<void>) => {
      promptGate = value;
    },
    closeStream: () => controller.close(),
    reuseForkIds: () => {
      reusedForkIds = true;
    },
  };
});
describe("Beacon boundary", () => {
  it.effect("forks quiet external native archives with validated fresh message mappings", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness({ native: true });
        h.setMessages([
          {
            id: "user",
            sessionID: "native",
            role: "user",
            parts: [{ type: "text", text: "Test" }],
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
        const fork = yield* h.runtime.forkThread({
          sourceProviderThread: h.thread,
          targetThreadId: ThreadId.make("fork-app"),
        });
        expect(fork.nativeThreadRef?.nativeId).toBe("fork");
        expect(fork.appThreadId).toBe("fork-app");
        expect(fork.pendingBackgroundTasks).toEqual([]);
        expect(h.bodies[h.paths.indexOf("/sessions/native/fork")]).toEqual({});
        h.reuseForkIds();
        const reused = yield* Effect.result(
          h.runtime.forkThread({
            sourceProviderThread: h.thread,
            targetThreadId: ThreadId.make("reused-fork-app"),
          }),
        );
        expect(reused._tag).toBe("Failure");
      }),
    ),
  );
  it("negotiates only additive legacy absence and rejects broken/future native contracts", async () => {
    const health = decode(Health, {
      healthy: true,
      version: "1",
      pid: 1,
      directory: "/test",
      model: {},
    });
    const client = (status: number, body?: unknown) =>
      makeAegisProtocol("http://localhost/", "test", async () =>
        body ? Response.json(body) : new Response(null, { status }),
      );
    expect(await negotiateCapabilities(client(404), health)).toBe(undefined);
    for (const status of [401, 403, 500])
      await expect(negotiateCapabilities(client(status), health)).rejects.toThrow("Beacon");
    await expect(
      negotiateCapabilities(client(200, { ...nativeCapabilities, protocolVersion: 2 }), health),
    ).rejects.toThrow("Beacon");
    await expect(negotiateCapabilities(client(200, nativeCapabilities), health)).rejects.toThrow(
      "Beacon",
    );
    expect(
      await negotiateCapabilities(client(200, nativeCapabilities), {
        ...health,
        protocol: "aegis-native",
        protocolVersion: 1,
        capabilities: nativeCapabilities,
      }),
    ).toEqual(nativeCapabilities);
  });
  it("maps only native enforceable modes and keeps filesystem rollback disabled", () => {
    const policy = {
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      cwd: "/test",
    };
    expect(checkPolicy(policy, "/test", nativeCapabilities)).toBe("ask");
    expect(
      checkPolicy({ ...policy, runtimeMode: "auto-accept-edits" }, "/test", nativeCapabilities),
    ).toBe("auto");
    expect(
      checkPolicy({ ...policy, runtimeMode: "full-access" }, "/test", nativeCapabilities),
    ).toBe("yolo");
    expect(() =>
      checkPolicy({ ...policy, runtimeMode: "auto" }, "/test", nativeCapabilities),
    ).toThrow("Beacon");
    expect(() =>
      checkPolicy(
        { ...policy, runtimeMode: "full-access", maxRuntimeMode: "approval-required" },
        "/test",
        nativeCapabilities,
      ),
    ).toThrow("Beacon");
    expect(() =>
      checkPolicy({ ...policy, sandboxPolicy: {} }, "/test", nativeCapabilities),
    ).toThrow("Beacon");
    expect(negotiatedBeaconCapabilities(nativeCapabilities).threads.canRollbackThread).toBe(false);
    expect(
      negotiatedBeaconCapabilities(nativeCapabilities).checkpointing.appCanCheckpointFilesystem,
    ).toBe(false);
    expect(negotiatedBeaconCapabilities(nativeCapabilities, true).threads.canForkThread).toBe(
      false,
    );
  });
  it("uses scoped native user boundaries and inclusive fork ends rather than global ordinals", () => {
    const message = (id: string, role: "user" | "assistant" | "tool") => ({
      id,
      role,
      sessionID: "native",
      parts: [{ type: "text", text: id }],
      createdAt: 1,
      updatedAt: 1,
      finish: { reason: "end_turn", time: 1 },
    });
    const messages = [
      message("first", "user"),
      message("answer", "assistant"),
      message("next", "user"),
    ];
    const turns = [
      {
        id: "turn",
        providerThreadId: "thread",
        status: "completed",
        ordinal: 100,
        nativeTurnRef: { driver: "beacon", nativeId: "first", strength: "strong" },
      },
    ] as never;
    expect(nativeForkBoundary("native", messages, "thread" as never, turns, "turn" as never)).toBe(
      "answer",
    );
    expect(() =>
      nativeForkBoundary("other", messages, "thread" as never, turns, "turn" as never),
    ).toThrow("Beacon");
    expect(() =>
      nativeForkBoundary("native", messages, "other-thread" as never, turns, "turn" as never),
    ).toThrow("Beacon");
  });
  it.effect("persists native config and projects deduplicated message usage and todos", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness({ native: true });
        yield* h.runtime.startTurn({
          ...h.input,
          appContext: [{ key: "system", text: "Real developer context" }],
        });
        const prompt = h.bodies[h.paths.indexOf("/sessions/native/prompt")] as {
          text: string;
          developer: string;
        };
        expect(prompt.text).toBe("Test");
        expect(prompt.developer).toBe("Real developer context");
        const usage = {
          sessionID: "native",
          messageID: "answer",
          model: model.id,
          usage: {
            inputTokens: 10,
            outputTokens: 2,
            cacheReadTokens: 3,
            cacheWriteTokens: 4,
            cost: 0.1,
          },
        };
        yield* h.barrier(
          (event) =>
            event.type === "provider_turn.updated" && Boolean(event.providerTurn.turnTokenUsage),
          () => {
            h.message("answer");
            h.push("message.usage", usage);
          },
        );
        yield* h.barrier(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "todo_list",
          () => {
            h.push("message.usage", usage);
            h.push("todo.updated", {
              sessionID: "native",
              todos: [
                { content: "Test todo", status: "pending" },
                { content: "Not done", status: "cancelled" },
              ],
            });
          },
        );
        const turn = h.events.filter((event) => event.type === "provider_turn.updated").at(-1);
        expect(
          turn?.type === "provider_turn.updated"
            ? turn.providerTurn.turnTokenUsage?.inputTokens
            : undefined,
        ).toBe(17);
        const todo = h.events
          .filter((event) => event.type === "turn_item.updated")
          .map((event) => event.turnItem)
          .findLast((item) => item.type === "todo_list");
        expect(todo?.type === "todo_list" ? todo.steps[1] : undefined).toMatchObject({
          text: "[Cancelled] Not done",
          status: "pending",
        });
        yield* h.barrier(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
          () => {
            const task = h.task("running");
            h.setTasks([task]);
            h.push("task.updated", task);
          },
        );
        expect(h.events.some((event) => event.type === "app_thread.created")).toBe(true);
        yield* h.barrier(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.pendingBackgroundTasks?.some(
              (task) => task.kind === "subagent",
            ) === true,
          () => h.push("task.updated", h.task("running")),
        );
        const child = h.events.find((event) => event.type === "app_thread.created");
        const taskItem = h.events
          .filter((event) => event.type === "turn_item.updated")
          .map((event) => event.turnItem)
          .findLast((item) => item.type === "subagent");
        const parent = h.events
          .filter((event) => event.type === "provider_thread.updated")
          .findLast((event) => event.providerThread.nativeThreadRef?.nativeId === "native");
        expect(parent?.providerThread.pendingBackgroundTasks).toHaveLength(1);
        expect(parent?.providerThread.pendingBackgroundTasks?.[0]).toMatchObject({
          taskId: h.task("running").id,
          kind: "subagent",
          childThreadId: child?.appThread.id,
        });
        expect(taskItem?.nativeItemRef?.nativeId).toBe(h.task("running").id);
        expect(taskItem?.type === "subagent" ? taskItem.childThreadId : undefined).toBe(
          child?.appThread.id,
        );
        yield* h.barrier(
          (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
          () => {
            const task = h.task("completed");
            h.setTasks([task]);
            h.push("task.updated", task);
          },
        );
      }),
    ),
  );
  it.effect("projects viewable subagents discovered only by an idle task snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness({ native: true });
        yield* h.runtime.startTurn(h.input);
        h.setTasks([h.task("running")]);
        yield* h.barrier(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.pendingBackgroundTasks?.some(
              (task) => task.kind === "subagent",
            ) === true,
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        const child = h.events.find((event) => event.type === "app_thread.created");
        if (!child) throw new Error("Missing child thread");
        const parent = h.events
          .filter((event) => event.type === "provider_thread.updated")
          .findLast((event) => event.providerThread.nativeThreadRef?.nativeId === "native");
        expect(parent?.providerThread.pendingBackgroundTasks).toEqual([
          {
            taskId: h.task("running").id,
            kind: "subagent",
            description: h.task("running").description,
            childThreadId: child.appThread.id,
            awaited: true,
          },
        ]);
        const item = h.events
          .filter((event) => event.type === "turn_item.updated")
          .map((event) => event.turnItem)
          .findLast((item) => item.type === "subagent");
        expect(item?.nativeItemRef?.nativeId).toBe(h.task("running").id);
        expect(item?.type === "subagent" ? item.childThreadId : undefined).toBe(child.appThread.id);
        expect(h.events.some((event) => event.type === "turn.terminal")).toBe(false);
      }),
    ),
  );
  it.effect("rejects inconsistent HTTP and SSE runtime identities", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const result = yield* backgroundHarness({ handshakeVersion: "different" }).pipe(
          Effect.result,
        );
        expect(result._tag).toBe("Failure");
      }),
    ),
  );
  it.effect("serializes awaited admission so concurrent starts cannot replace a turn", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        const gate = Promise.withResolvers<void>();
        h.setTaskGate(gate.promise);
        const first = yield* h.runtime.startTurn(h.input).pipe(Effect.forkScoped);
        yield* Effect.promise(() => h.tasksReached);
        const second = yield* h.runtime
          .startTurn({ ...h.input, runId: "second" as never })
          .pipe(Effect.result, Effect.forkScoped);
        gate.resolve();
        yield* Fiber.join(first);
        expect((yield* Fiber.join(second))._tag).toBe("Failure");
        expect(h.paths.filter((path) => path.endsWith("/prompt"))).toHaveLength(1);
        yield* h.barrier(
          (event) => event.type === "turn.terminal",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        expect(h.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
      }),
    ),
  );
  it.effect("settles open output and approvals after an ambiguous prompt failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        const gate = Promise.withResolvers<void>();
        h.setPromptGate(gate.promise);
        h.setPromptStatus(500);
        const first = yield* h.runtime.startTurn(h.input).pipe(Effect.result, Effect.forkScoped);
        yield* Effect.promise(() => h.promptReached);
        yield* h.barrier(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          () => {
            h.message("partial output");
            h.push("permission.asked", {
              id: "permission",
              sessionID: "native",
              tool: "bash",
              action: "execute",
              description: "Test",
              path: "",
            });
          },
        );
        gate.resolve();
        expect((yield* Fiber.join(first))._tag).toBe("Failure");
        yield* h.barrier(
          (event) => event.type === "provider_thread.updated",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        expect(h.paths.includes("/sessions/native/abort")).toBe(true);
        expect(h.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
        expect(
          h.events.some((event) => event.type === "message.updated" && !event.message.streaming),
        ).toBe(true);
        expect(
          h.events.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "cancelled",
          ),
        ).toBe(true);
        yield* h.barrier(
          (event) => event.type === "provider_thread.updated",
          () => {
            h.push("permission.replied", {
              id: "permission",
              sessionID: "native",
              reply: "reject",
            });
            h.push("session.status", { sessionID: "native", status: "idle" });
          },
        );
        expect(
          h.events.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "resolved",
          ),
        ).toBe(false);
      }),
    ),
  );
  it.effect("invalidates the runtime after stream loss even when no turn was active", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        yield* h.barrier(
          (event) => event.type === "provider_session.updated",
          () => h.closeStream(),
        );
        const result = yield* h.runtime.startTurn(h.input).pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        const ensured = yield* h.runtime
          .ensureThread({
            threadId: h.input.threadId,
            modelSelection: h.input.modelSelection,
            runtimePolicy: h.input.runtimePolicy,
          })
          .pipe(Effect.result);
        expect(ensured._tag).toBe("Failure");
        expect(h.paths.some((path) => path.endsWith("/prompt"))).toBe(false);
      }),
    ),
  );
  it.effect("does not let late replacement messages reopen or fail a newer turn", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        yield* h.runtime.startTurn(h.input);
        yield* h.barrier(
          (event) => event.type === "message.updated",
          () => h.message("old"),
        );
        yield* h.barrier(
          (event) => event.type === "turn.terminal",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        yield* h.runtime.startTurn({ ...h.input, runId: "next" as never });
        const before = h.events.filter((event) => event.type === "message.updated").length;
        yield* h.barrier(
          (event) => event.type === "provider_thread.updated",
          () => {
            h.push("message.updated", {
              id: "old",
              sessionID: "native",
              role: "assistant",
              parts: [{ type: "text", text: "late replacement" }],
              finish: { reason: "error", time: 3 },
              createdAt: 1,
              updatedAt: 3,
            });
            h.push("session.status", { sessionID: "native", status: "busy" });
          },
        );
        expect(h.events.filter((event) => event.type === "message.updated")).toHaveLength(before);
        expect(h.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
        yield* h.barrier(
          (event) => event.type === "turn.terminal",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        expect(h.events.filter((event) => event.type === "turn.terminal")[1]?.status).toBe(
          "completed",
        );
      }),
    ),
  );
  it.effect("cleans up admission and wakes early Stop when the start fiber is interrupted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        const gate = Promise.withResolvers<void>();
        h.setPromptGate(gate.promise);
        const starting = yield* h.runtime.startTurn(h.input).pipe(Effect.forkScoped);
        yield* Effect.promise(() => h.promptReached);
        yield* h.barrier(
          (event) => event.type === "message.updated",
          () => h.message("partial"),
        );
        const turn = h.events.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") throw new Error("Missing turn");
        const stopping = yield* h.runtime
          .interruptTurn({
            providerThread: h.thread,
            providerTurnId: turn.providerTurn.id,
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Fiber.interrupt(starting);
        expect((yield* Fiber.join(stopping))._tag).toBe("Failure");
        gate.resolve();
        yield* h.barrier(
          (event) => event.type === "provider_thread.updated",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        expect(h.paths.includes("/sessions/native/abort")).toBe(true);
        expect(h.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
        h.setPromptGate(Promise.resolve());
        yield* h.runtime.startTurn({ ...h.input, runId: "next" as never });
      }),
    ),
  );
  it.effect("does not make currency amounts depend on skill discovery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        h.setSkills([], 500);
        yield* h.runtime.startTurn({
          ...h.input,
          message: { ...h.input.message, text: "Compare €100 and $50" },
        });
        expect(h.paths.includes("/skills")).toBe(false);
        expect(h.bodies[h.paths.indexOf("/sessions/native/prompt")]).not.toHaveProperty("skills");
      }),
    ),
  );
  it.effect("dispatches only explicitly mentioned native skills, not app context", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        h.setSkills(
          ["review", "context-only"].map((name) => ({
            name,
            description: "Test skill",
            path: `/test/.aegis/skills/${name}/SKILL.md`,
            source: "project",
          })),
        );
        yield* h.runtime.startTurn({
          ...h.input,
          message: { ...h.input.message, text: "$review do this $review $unknown" },
          appContext: [{ text: "$context-only" } as never],
        });
        expect(h.bodies[h.paths.indexOf("/sessions/native/prompt")]).toMatchObject({
          skills: ["review"],
          text: "$context-only\n\n$review do this $review $unknown",
        });
      }),
    ),
  );
  it.effect("keeps ordinary chat working with an older CLI lacking skills", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        h.setSkills([], 404);
        yield* h.runtime.startTurn({
          ...h.input,
          message: { ...h.input.message, text: "$review help" },
        });
        expect(h.bodies[h.paths.indexOf("/sessions/native/prompt")]).toEqual({
          text: "$review help",
          model: model.id,
          variant: "",
        });
      }),
    ),
  );
  it.effect("does not submit a skill-bearing prompt after catalog failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        h.setSkills([], 500);
        const result = yield* h.runtime
          .startTurn({
            ...h.input,
            message: { ...h.input.message, text: "$review help" },
          })
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(h.paths.some((path) => path.endsWith("/prompt"))).toBe(false);
      }),
    ),
  );
  it.effect("sends native images, rejects unsupported inputs and resets reasoning variants", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        const image = {
          type: "image" as const,
          id: "image" as never,
          name: "capture.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        const file = {
          type: "file" as const,
          id: "file" as never,
          name: "docker-compose 1.yml",
          mimeType: "application/x-yaml",
          sizeBytes: 6 * 1024 * 1024,
        };
        for (const [attachments, promptRejection] of [
          [[{ ...image, id: "unresolved" as never }], "attachment_unavailable"],
          [[{ ...image, mimeType: "image/svg+xml" }], "attachment_format"],
          [[{ ...image, mimeType: "image/png; charset=utf-8" }], "attachment_format"],
          [[{ ...image, sizeBytes: 0 }], "attachment_size"],
          [[{ ...image, sizeBytes: 5 * 1024 * 1024 + 1 }], "attachment_size"],
          [[{ ...image, sizeBytes: 6 * 1024 * 1024 }], "attachment_size"],
          [Array.from({ length: 6 }, () => image), "attachment_count"],
        ] as const) {
          const result = yield* h.runtime
            .startTurn({ ...h.input, message: { ...h.input.message, attachments } })
            .pipe(Effect.result);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(result.failure).toMatchObject({ reason: "beacon_prompt", promptRejection });
            expect(knownProviderFailureMessage(result.failure)?.includes("authenticated")).toBe(
              false,
            );
          }
        }
        const invalid = yield* h.runtime
          .startTurn({
            ...h.input,
            modelSelection: {
              ...h.input.modelSelection,
              options: [{ id: "reasoningEffort", value: "unknown" }],
            },
          })
          .pipe(Effect.result);
        expect(invalid._tag).toBe("Failure");
        const duplicate = yield* h.runtime
          .startTurn({
            ...h.input,
            modelSelection: {
              ...h.input.modelSelection,
              options: [
                { id: "reasoningEffort", value: "low" },
                { id: "reasoningEffort", value: "high" },
              ],
            },
          })
          .pipe(Effect.result);
        expect(duplicate._tag).toBe("Failure");
        expect(h.paths.some((path) => path.endsWith("/prompt"))).toBe(false);
        yield* h.runtime.startTurn({
          ...h.input,
          message: {
            ...h.input.message,
            text: "",
            attachments: [{ ...image, mimeType: "IMAGE/PNG" }, file],
          },
          modelSelection: {
            ...h.input.modelSelection,
            options: [{ id: "reasoningEffort", value: " HIGH " }],
          },
        });
        expect(h.bodies[h.paths.indexOf("/sessions/native/prompt")]).toEqual({
          text: '[Attached image "capture.png" is saved at: /test-attachments/image]\n\n[Attached file "docker-compose 1.yml" is saved at: /test-attachments/docker-compose 1.yml]',
          model: model.id,
          variant: "high",
          attachments: [{ name: "capture.png", mimeType: "image/png", data: "AQID" }],
        });
        yield* h.barrier(
          (event) => event.type === "turn.terminal",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        for (const value of [undefined, " AUTO ", " Default "]) {
          yield* h.runtime.startTurn({
            ...h.input,
            modelSelection: {
              ...h.input.modelSelection,
              options: value === undefined ? [] : [{ id: "reasoningEffort", value }],
            },
          });
          yield* h.barrier(
            (event) => event.type === "turn.terminal",
            () => h.push("session.status", { sessionID: "native", status: "idle" }),
          );
        }
        const prompts = h.bodies.filter((_, index) => h.paths[index]?.endsWith("/prompt"));
        expect(prompts.slice(1)).toEqual(
          Array.from({ length: 3 }, () => ({ text: "Test", model: model.id, variant: "" })),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const textOnly = yield* backgroundHarness({ supportsAttachments: false });
            const rejected = yield* textOnly.runtime
              .startTurn({
                ...textOnly.input,
                message: { ...textOnly.input.message, attachments: [image] },
              })
              .pipe(Effect.result);
            expect(rejected._tag).toBe("Failure");
            if (rejected._tag === "Failure")
              expect(rejected.failure).toMatchObject({
                reason: "beacon_prompt",
                promptRejection: "attachment_model",
              });
            expect(textOnly.paths.some((path) => path.endsWith("/prompt"))).toBe(false);
            yield* textOnly.runtime.startTurn({
              ...textOnly.input,
              message: { ...textOnly.input.message, attachments: [file] },
            });
            expect(textOnly.bodies[textOnly.paths.indexOf("/sessions/native/prompt")]).toEqual({
              text: 'Test\n\n[Attached file "docker-compose 1.yml" is saved at: /test-attachments/docker-compose 1.yml]',
              model: model.id,
              variant: "",
            });
            yield* textOnly.barrier(
              (event) => event.type === "turn.terminal",
              () => textOnly.push("session.status", { sessionID: "native", status: "idle" }),
            );
            yield* textOnly.runtime.startTurn(textOnly.input);
          }),
        );
      }),
    ),
  );
  it.effect("bounds actual image bytes and the complete serialized prompt before sending", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        const image = {
          type: "image" as const,
          id: "image" as never,
          name: "capture.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        for (const [bytes, size, type, readFails, promptRejection] of [
          [new Uint8Array(), 0n, "File", false, "attachment_size"],
          [new Uint8Array([1]), 1n, "Directory", false, "attachment_unavailable"],
          [new Uint8Array([1]), BigInt(5 * 1024 * 1024 + 1), "File", false, "attachment_size"],
          [new Uint8Array(5 * 1024 * 1024 + 1), 3n, "File", false, "attachment_size"],
          [new Uint8Array([1]), 1n, "File", true, "attachment_unavailable"],
        ] as const) {
          h.setImage(bytes, size, type, readFails);
          const result = yield* h.runtime
            .startTurn({ ...h.input, message: { ...h.input.message, attachments: [image] } })
            .pipe(Effect.result);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(result.failure).toMatchObject({ reason: "beacon_prompt", promptRejection });
            expect(String(result.failure).includes("private-read-path")).toBe(false);
          }
        }
        h.setImage(new Uint8Array(5 * 1024 * 1024));
        const expanded = yield* h.runtime
          .startTurn({
            ...h.input,
            message: { ...h.input.message, attachments: Array.from({ length: 5 }, () => image) },
          })
          .pipe(Effect.result);
        expect(expanded._tag).toBe("Failure");
        if (expanded._tag === "Failure")
          expect(expanded.failure).toMatchObject({
            reason: "beacon_prompt",
            promptRejection: "prompt_size",
          });
        const limit = 31 * 1024 * 1024;
        const overhead = Buffer.byteLength(
          JSON.stringify({ text: "", model: model.id, variant: "high" }),
        );
        const selection = {
          ...h.input.modelSelection,
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        const oversized = yield* h.runtime
          .startTurn({
            ...h.input,
            modelSelection: selection,
            message: { ...h.input.message, text: "x".repeat(limit - overhead + 1) },
          })
          .pipe(Effect.result);
        expect(oversized._tag).toBe("Failure");
        expect(h.paths.some((path) => path.endsWith("/prompt"))).toBe(false);
        yield* h.runtime.startTurn({
          ...h.input,
          modelSelection: selection,
          message: { ...h.input.message, text: "x".repeat(limit - overhead) },
        });
        yield* h.barrier(
          (event) => event.type === "turn.terminal",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        yield* h.runtime.startTurn({
          ...h.input,
          message: { ...h.input.message, attachments: [image] },
        });
        yield* h.barrier(
          (event) => event.type === "turn.terminal",
          () => h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        h.setPromptStatus(413);
        const runtimeRejected = yield* h.runtime
          .startTurn({ ...h.input, message: { ...h.input.message, attachments: [image] } })
          .pipe(Effect.result);
        expect(runtimeRejected._tag).toBe("Failure");
        if (runtimeRejected._tag === "Failure")
          expect(runtimeRejected.failure).toMatchObject({
            cause: { reason: "beacon_prompt", promptRejection: "prompt_size" },
          });
      }),
    ),
  );
  it.effect("advertises native reasoning choices and tracks only root context usage", () =>
    Effect.gen(function* () {
      const catalog = validateCatalog(settings, {
        models: [model],
        current: { id: model.id, variant: "high" },
      });
      const projected = projectCatalog(settings, catalog);
      expect(() =>
        validateCatalog(settings, {
          models: [{ ...model, variants: ["high", "high"] }],
          current: { id: model.id, variant: "high" },
        }),
      ).toThrow("Beacon transport failed");
      expect(() =>
        validateCatalog(settings, {
          models: [{ ...model, variants: ["default", "auto", "high"] }],
          current: { id: model.id, variant: "auto" },
        }),
      ).toThrow("Beacon transport failed");
      for (const variant of [" AUTO ", " Default ", ""]) {
        const defaults = projectCatalog(
          settings,
          validateCatalog(settings, {
            models: [{ ...model, variants: ["auto", "high"] }],
            current: { id: model.id, variant },
          }),
        );
        const option = defaults[0]?.capabilities?.optionDescriptors?.[0];
        if (option?.type !== "select") throw new Error("Missing reasoning descriptor");
        expect(option.currentValue).toBe("default");
        expect(option.options.map((entry) => entry.id)).toEqual(["default", "high"]);
      }
      expect(() =>
        validateCatalog(settings, {
          models: [model],
          current: { id: model.id, variant: "private-unknown" },
        }),
      ).toThrow("Beacon transport failed");
      const descriptor = projected[0]?.capabilities?.optionDescriptors?.[0];
      expect(descriptor?.type).toBe("select");
      if (descriptor?.type === "select") {
        expect(descriptor.options.map((option) => option.id)).toEqual(["default", "low", "high"]);
        expect(descriptor.currentValue).toBe("high");
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* backgroundHarness();
          expect(h.runtime.getModelContextWindow?.(h.input.modelSelection, "/test")).toBe(1000);
          expect(
            h.runtime.getModelContextWindow?.(
              { ...h.input.modelSelection, instanceId: ProviderInstanceId.make("foreign") },
              "/test",
            ),
          ).toBe(undefined);
          yield* h.runtime.startTurn(h.input);
          yield* h.barrier(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage?.usedTokens === 120,
            () => {
              h.push("session.updated", {
                id: "private-child",
                parentID: "native",
                title: "private-title",
                status: "busy",
                contextTokens: 999,
                createdAt: 1,
                updatedAt: 2,
              });
              h.push("session.updated", {
                id: "native",
                title: "Test",
                status: "busy",
                contextTokens: 120,
                createdAt: 1,
                updatedAt: 2,
              });
            },
          );
          h.setContextTokens(150);
          yield* h.barrier(
            (event) =>
              event.type === "provider_session.updated" && event.providerSession.status === "ready",
            () => h.push("session.status", { sessionID: "native", status: "idle" }),
          );
          const updates = h.events.filter((event) => event.type === "provider_thread.updated");
          expect(
            updates.some((event) => event.providerThread.contextUsage?.usedTokens === 999),
          ).toBe(false);
          expect(updates[updates.length - 1]?.providerThread.contextUsage).toEqual({
            usedTokens: 150,
            maxTokens: 1000,
          });
        }),
      );
    }),
  );
  it.effect(
    "holds background work across idle and terminal duplicates until root continuation finishes",
    () =>
      Effect.gen(function* () {
        for (const terminalStatus of ["completed", "failed", "canceled", "interrupted"]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* backgroundHarness();
              yield* h.runtime.startTurn(h.input);
              const roster = (size: number) => (event: ProviderAdapterV2Event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.pendingBackgroundTasks?.length === size;
              yield* h.barrier(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "dynamic_tool" &&
                  event.turnItem.status === "completed",
                () => {
                  h.push("message.updated", {
                    id: "launch",
                    sessionID: "native",
                    role: "assistant",
                    createdAt: 1,
                    updatedAt: 2,
                    parts: [
                      {
                        type: "tool_call",
                        id: "launch-call",
                        name: "agent",
                        input: "private-description",
                      },
                    ],
                  });
                  h.push("message.updated", {
                    id: "launch-result",
                    sessionID: "native",
                    role: "tool",
                    createdAt: 1,
                    updatedAt: 2,
                    parts: [
                      {
                        type: "tool_result",
                        toolCallID: "launch-call",
                        name: "agent",
                        content: "private-task private-child private-result",
                      },
                    ],
                  });
                },
              );
              h.setTasks([h.task("queued")]);
              yield* h.barrier(roster(1), () => h.push("task.updated", h.task("queued")));
              const first = h.events.find(
                (event) =>
                  event.type === "provider_thread.updated" &&
                  event.providerThread.pendingBackgroundTasks?.length === 1,
              );
              if (first?.type === "provider_thread.updated") {
                expect(first.providerThread.status).toBe("active");
                expect(first.providerThread.pendingBackgroundTasks?.[0]?.description).toBe(
                  "Beacon background task",
                );
                expect(
                  JSON.stringify(first.providerThread.pendingBackgroundTasks).includes("private"),
                ).toBe(false);
              }
              yield* h.barrier(roster(1), () => {
                h.push("task.updated", h.task("running", "foreign", "alien"));
                h.message("private-child-output", "private-child");
                h.push("session.error", {
                  sessionID: "private-child",
                  message: "private-child-error",
                });
                h.push("session.status", { sessionID: "private-child", status: "idle" });
                h.push("task.updated", h.task("running"));
              });
              yield* h.barrier(roster(1), () => h.push("task.updated", h.task("running")));
              yield* h.barrier(roster(1), () =>
                h.push("session.status", { sessionID: "native", status: "idle" }),
              );
              expect(h.runtime.providerSession.status).toBe("running");
              const rejected = yield* h.runtime.startTurn(h.input).pipe(Effect.result);
              expect(rejected._tag).toBe("Failure");
              h.setTasks([h.task(terminalStatus)]);
              yield* h.barrier(roster(0), () => h.push("task.updated", h.task(terminalStatus)));
              yield* h.barrier(roster(0), () => h.push("task.updated", h.task(terminalStatus)));
              yield* h.barrier(roster(0), () =>
                h.push("session.status", { sessionID: "native", status: "idle" }),
              );
              expect(h.events.some((event) => event.type === "turn.terminal")).toBe(false);
              // Native notification can precede busy; it is a root user message, not app-visible output.
              yield* h.barrier(
                (event) => event.type === "message.updated" && event.message.text === "continued",
                () => {
                  h.message(
                    "<background-task-notification>private-result</background-task-notification>",
                    "native",
                    "user",
                  );
                  h.message("continued");
                },
              );
              h.setStatus("busy");
              yield* h.barrier(roster(0), () =>
                h.push("session.status", { sessionID: "native", status: "idle" }),
              );
              expect(h.events.some((event) => event.type === "turn.terminal")).toBe(false);
              h.setStatus("idle");
              yield* h.barrier(
                (event) => event.type === "turn.terminal",
                () => h.push("session.status", { sessionID: "native", status: "idle" }),
              );
              const terminal = h.events.filter((event) => event.type === "turn.terminal");
              expect(terminal).toHaveLength(1);
              expect(terminal[0]?.status).toBe("completed");
              const projected = h.events.filter((event) =>
                [
                  "message.updated",
                  "turn_item.updated",
                  "runtime_request.updated",
                  "turn.terminal",
                ].includes(event.type),
              );
              expect(JSON.stringify(projected).includes("private")).toBe(false);
            }),
          );
        }
      }),
  );
  it.effect("keeps continuation evidence when root output precedes terminal task frames", () =>
    Effect.gen(function* () {
      for (const signal of ["message", "busy", "reconciled-busy"]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* backgroundHarness();
            yield* h.runtime.startTurn(h.input);
            h.setTasks([h.task("running")]);
            const roster = (event: ProviderAdapterV2Event) =>
              event.type === "provider_thread.updated";
            yield* h.barrier(roster, () => h.push("task.updated", h.task("running")));
            yield* h.barrier(roster, () =>
              h.push("session.status", { sessionID: "native", status: "idle" }),
            );
            if (signal === "message") {
              yield* h.barrier(
                (event) => event.type === "message.updated",
                () => h.message("early continuation"),
              );
            } else {
              h.setStatus("busy");
              yield* h.barrier(roster, () =>
                h.push("session.status", {
                  sessionID: "native",
                  status: signal === "busy" ? "busy" : "idle",
                }),
              );
            }
            h.setTasks([h.task("completed")]);
            yield* h.barrier(roster, () => h.push("task.updated", h.task("completed")));
            expect(h.events.some((event) => event.type === "turn.terminal")).toBe(false);
            h.setStatus("idle");
            yield* h.barrier(
              (event) => event.type === "turn.terminal",
              () => h.push("session.status", { sessionID: "native", status: "idle" }),
            );
            expect(h.events.filter((event) => event.type === "turn.terminal")).toHaveLength(1);
          }),
        );
      }
    }),
  );
  it.effect("does not treat native user notifications as continuation output", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        yield* h.runtime.startTurn(h.input);
        h.setTasks([h.task("running")]);
        const roster = (event: ProviderAdapterV2Event) => event.type === "provider_thread.updated";
        yield* h.barrier(roster, () => h.push("task.updated", h.task("running")));
        yield* h.barrier(roster, () =>
          h.push("session.status", { sessionID: "native", status: "idle" }),
        );
        h.setTasks([h.task("completed")]);
        yield* h.barrier(roster, () => {
          h.push("task.updated", h.task("completed"));
        });
        yield* h.barrier(roster, () => {
          h.message(
            "<background-task-notification>private-result</background-task-notification>",
            "native",
            "user",
          );
          h.push("session.status", { sessionID: "native", status: "idle" });
        });
        expect(h.events.some((event) => event.type === "turn.terminal")).toBe(false);
        expect(h.events.some((event) => event.type === "message.updated")).toBe(false);
        const turn = h.events.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") throw new Error("Missing turn");
        yield* h.runtime.interruptTurn({
          providerThread: h.thread,
          providerTurnId: turn.providerTurn.id,
        });
      }),
    ),
  );
  it.effect("ignores approvals from children whose tasks have already terminated", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        yield* h.runtime.startTurn(h.input);
        const roster = (event: ProviderAdapterV2Event) => event.type === "provider_thread.updated";
        yield* h.barrier(roster, () => h.push("task.updated", h.task("running")));
        yield* h.barrier(roster, () => h.push("task.updated", h.task("completed")));
        yield* h.barrier(roster, () => {
          h.push("permission.asked", {
            id: "private-permission",
            sessionID: "private-child",
            tool: "bash",
            action: "execute",
            description: "private-description",
            path: "private-path",
          });
          h.push("task.updated", h.task("completed"));
        });
        expect(h.events.some((event) => event.type === "runtime_request.updated")).toBe(false);
        expect(h.paths.includes("/permissions/private-permission/reply")).toBe(false);
      }),
    ),
  );
  it.effect(
    "cancels background work immediately on root message failure without waiting for idle",
    () =>
      Effect.gen(function* () {
        for (const reason of ["error", "permission_denied"]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* backgroundHarness();
              yield* h.runtime.startTurn(h.input);
              h.setTasks([h.task("running")]);
              yield* h.barrier(
                (event) => event.type === "provider_thread.updated",
                () => h.push("task.updated", h.task("running")),
              );
              yield* h.barrier(
                (event) => event.type === "turn.terminal",
                () =>
                  h.push("message.updated", {
                    id: "failure",
                    sessionID: "native",
                    role: "assistant",
                    parts: [],
                    finish: { reason, time: 2 },
                    createdAt: 1,
                    updatedAt: 2,
                  }),
              );
              expect(h.paths.includes("/tasks/private-task/cancel")).toBe(true);
              expect(
                h.paths.indexOf("/tasks/private-task/cancel") <
                  h.paths.indexOf("/sessions/native/abort"),
              ).toBe(true);
              const terminal = h.events.find((event) => event.type === "turn.terminal");
              expect(terminal?.status).toBe("failed");
              expect(terminal?.failure?.code).toBe(reason === "error" ? "execution" : "permission");
              expect(JSON.stringify(terminal).includes("private")).toBe(false);
            }),
          );
        }
      }),
  );
  it.effect("settles Stop and preserves root failures even when parent abort fails", () =>
    Effect.gen(function* () {
      for (const mode of ["stop", "error"]) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* backgroundHarness();
            yield* h.runtime.startTurn(h.input);
            h.setTasks([h.task("running")]);
            yield* h.barrier(
              (event) => event.type === "provider_thread.updated",
              () => h.push("task.updated", h.task("running")),
            );
            h.setAbortFailure();
            if (mode === "stop") {
              const turn = h.events.find((event) => event.type === "provider_turn.updated");
              if (turn?.type !== "provider_turn.updated") throw new Error("Missing turn");
              yield* h.runtime.interruptTurn({
                providerThread: h.thread,
                providerTurnId: turn.providerTurn.id,
              });
              yield* h.barrier(
                (event) => event.type === "provider_thread.updated",
                () => h.push("session.status", { sessionID: "native", status: "idle" }),
              );
            } else {
              yield* h.barrier(
                (event) => event.type === "turn.terminal",
                () => h.push("session.error", { sessionID: "native", message: "private-error" }),
              );
            }
            const terminal = h.events.find((event) => event.type === "turn.terminal");
            expect(terminal?.status).toBe(mode === "stop" ? "cancelled" : "failed");
            expect(terminal?.failure?.code).toBe(mode === "stop" ? undefined : "session");
            expect(h.paths.includes("/tasks/private-task/cancel")).toBe(true);
            expect(JSON.stringify(terminal).includes("private")).toBe(false);
          }),
        );
      }
    }),
  );
  it.effect(
    "reconciles queued task frames at root idle and refuses pending work before another prompt",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* backgroundHarness();
          h.setTasks([h.task("running")]);
          expect(h.runtime.providerSession.capabilities.turns.supportsQueuedMessages).toBe(true);
          expect(h.runtime.providerSession.capabilities.turns.supportsActiveSteering).toBe(false);
          const refused = yield* h.runtime.startTurn(h.input).pipe(Effect.result);
          expect(refused._tag).toBe("Failure");
          expect(h.paths.some((path) => path.endsWith("/prompt"))).toBe(false);
          h.setTasks([]);
          yield* h.runtime.startTurn(h.input);
          h.setTasks([h.task("running")]);
          yield* h.barrier(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.pendingBackgroundTasks?.length === 1,
            () => h.push("session.status", { sessionID: "native", status: "idle" }),
          );
          expect(h.events.some((event) => event.type === "turn.terminal")).toBe(false);
          h.setTasks([h.task("completed")]);
          yield* h.barrier(
            (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.pendingBackgroundTasks?.length === 0,
            () => h.push("task.updated", h.task("completed")),
          );
          yield* h.barrier(
            (event) => event.type === "provider_thread.updated",
            () => h.push("session.status", { sessionID: "native", status: "busy" }),
          );
          yield* h.barrier(
            (event) => event.type === "message.updated",
            () => h.message("no idle gap continuation"),
          );
          h.setStatus("idle");
          yield* h.barrier(
            (event) => event.type === "turn.terminal",
            () => h.push("session.status", { sessionID: "native", status: "idle" }),
          );
          yield* h.runtime.startTurn({
            ...h.input,
            runId: "queued-run" as never,
            attemptId: "queued-attempt" as never,
            runOrdinal: 2,
            providerTurnOrdinal: 2,
            message: { ...h.input.message, messageId: "queued-user" as never, text: "Follow-up" },
          });
          expect(h.paths.filter((path) => path.endsWith("/prompt"))).toHaveLength(2);
          expect(h.bodies[h.paths.lastIndexOf("/sessions/native/prompt")]).toMatchObject({
            text: "Follow-up",
          });
        }),
      ),
  );
  it.effect("routes known child approvals without projecting child task diagnostics", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* backgroundHarness();
        yield* h.runtime.startTurn(h.input);
        h.setTasks([h.task("running")]);
        yield* h.barrier(
          (event) => event.type === "provider_thread.updated",
          () => h.push("task.updated", h.task("running")),
        );
        const permission = {
          id: "permission",
          sessionID: "private-child",
          tool: "bash",
          action: "execute",
          description: "private-description",
          path: "private-path",
        };
        yield* h.barrier(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          () => {
            h.push("permission.asked", { ...permission, id: "foreign", sessionID: "alien" });
            h.push("permission.asked", permission);
          },
        );
        const request = h.events.find((event) => event.type === "runtime_request.updated");
        if (request?.type !== "runtime_request.updated") throw new Error("Missing child approval");
        yield* h.runtime.respondToRuntimeRequest({
          requestId: request.runtimeRequest.id,
          decision: "accept",
        });
        yield* h.barrier(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "resolved",
          () =>
            h.push("permission.replied", {
              id: permission.id,
              sessionID: "private-child",
              reply: "once",
            }),
        );
        expect(h.paths.includes("/permissions/permission/reply")).toBe(true);
        expect(h.bodies[h.paths.indexOf("/permissions/permission/reply")]).toEqual({
          reply: "once",
        });
        expect(h.paths.includes("/permissions/foreign/reply")).toBe(false);
        const approvals = h.events.filter((event) => event.type === "turn_item.updated");
        expect(JSON.stringify(approvals).includes("private")).toBe(false);
        const turn = h.events.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") throw new Error("Missing turn");
        yield* h.runtime.interruptTurn({
          providerThread: h.thread,
          providerTurnId: turn.providerTurn.id,
        });
      }),
    ),
  );
  it.effect(
    "gates Stop on prompt acceptance then cancels tasks and parent without child idle",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* backgroundHarness();
          const gate = Promise.withResolvers<void>();
          h.setPromptGate(gate.promise);
          const starting = yield* h.runtime.startTurn(h.input).pipe(Effect.forkScoped);
          yield* Effect.promise(() => h.promptReached);
          yield* h.barrier(
            (event) => event.type === "message.updated",
            () => h.message("acceptance barrier"),
          );
          h.setTasks([h.task("queued"), h.task("running", "second-task")]);
          const turn = h.events.find((event) => event.type === "provider_turn.updated");
          if (turn?.type !== "provider_turn.updated") throw new Error("Missing turn");
          const stopping = yield* h.runtime
            .interruptTurn({ providerThread: h.thread, providerTurnId: turn.providerTurn.id })
            .pipe(Effect.forkScoped);
          expect(h.paths.includes("/tasks/private-task/cancel")).toBe(false);
          gate.resolve();
          yield* Fiber.join(starting);
          yield* Fiber.join(stopping);
          yield* h.barrier(
            (event) => event.type === "provider_thread.updated",
            () => h.push("session.status", { sessionID: "native", status: "idle" }),
          );
          const terminals = h.events.filter((event) => event.type === "turn.terminal");
          expect(terminals).toHaveLength(1);
          expect(terminals[0]?.status).toBe("cancelled");
          expect(h.paths.includes("/tasks/private-task/cancel")).toBe(true);
          expect(h.paths.includes("/tasks/second-task/cancel")).toBe(true);
          expect(
            h.paths.indexOf("/tasks/second-task/cancel") <
              h.paths.indexOf("/sessions/native/abort"),
          ).toBe(true);
        }),
      ),
  );
  it.effect("cancels pending tasks on root error, stream loss and scope finalization", () =>
    Effect.gen(function* () {
      for (const mode of ["session", "stream", "finalizer"]) {
        let paths: string[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const h = yield* backgroundHarness();
            paths = h.paths;
            yield* h.runtime.startTurn(h.input);
            h.setTasks([h.task("running")]);
            yield* h.barrier(
              (event) => event.type === "provider_thread.updated",
              () => h.push("task.updated", h.task("running")),
            );
            if (mode !== "finalizer") {
              yield* h.barrier(
                (event) => event.type === "turn.terminal",
                () => {
                  if (mode === "stream") h.closeStream();
                  else h.push("session.error", { sessionID: "native", message: "private-error" });
                },
              );
              const terminal = h.events.find((event) => event.type === "turn.terminal");
              expect(terminal?.status).toBe("failed");
              expect(terminal?.failure?.code).toBe(mode === "stream" ? "event" : "session");
              expect(JSON.stringify(terminal).includes("private")).toBe(false);
            }
          }),
        );
        expect(paths.includes("/tasks/private-task/cancel")).toBe(true);
        expect(
          paths.indexOf("/tasks/private-task/cancel") < paths.indexOf("/sessions/native/abort"),
        ).toBe(true);
      }
    }),
  );
  it.effect.each([false, true])(
    "routes replacement messages, reasoning and tool results only to the owning turn (managed: %s)",
    (managed) =>
      Effect.gen(function* () {
        using _launch = vi.spyOn(BeaconRuntime, "launchProjectRuntime").mockResolvedValue({
          serverUrl: "http://localhost/",
          password: "synthetic",
          alive: () => true,
          stop: async () => {},
          stopped: () => false,
          credentials: async () => ({
            accessToken: "synthetic-access",
            refreshToken: "synthetic-refresh",
            expiresAt: 100,
          }),
        });
        const encoder = new TextEncoder();
        let eventController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const push = (type: string, properties: unknown) =>
          eventController!.enqueue(
            encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, properties })}\n\n`),
          );
        const native = { id: "native", title: "Test", status: "idle", createdAt: 1, updatedAt: 1 };
        const paths: string[] = [];
        const prompts: unknown[] = [];
        const fetcher: typeof fetch = async (url, init) => {
          const path = new URL(String(url)).pathname;
          paths.push(path);
          if (path.endsWith("/prompt")) prompts.push(JSON.parse(String(init?.body)));
          if (path === "/capabilities") return new Response(null, { status: 404 });
          if (path.endsWith("/messages")) return Response.json({ messages: [] });
          if (path === "/event")
            return new Response(
              new ReadableStream({
                start(controller) {
                  eventController = controller;
                  push("server.connected", { version: "1", directory: "/test" });
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          const body =
            path === "/health"
              ? { healthy: true, version: "1", pid: 1, directory: "/test", model: {} }
              : path === "/models"
                ? { models: [model], current: { id: model.id, variant: "" } }
                : path === "/sessions" || path === `/sessions/${native.id}`
                  ? native
                  : path.endsWith("/tasks")
                    ? { tasks: [] }
                    : path === "/permissions"
                      ? { permissions: [] }
                      : path.endsWith("/prompt")
                        ? { sessionID: native.id, model: model.id }
                        : undefined;
          return body === undefined ? new Response(null, { status: 204 }) : Response.json(body);
        };
        using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(fetcher);
        using guardLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const selection = ModelSelection.make({
              instanceId: ProviderInstanceId.make("test"),
              model: model.id,
              options: [{ id: "reasoningEffort", value: "high" }],
            });
            const policy = {
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              cwd: "/test",
            };
            const driver = yield* BeaconAdapterV2Driver.create({
              instanceId: selection.instanceId,
              displayName: undefined,
              environment: {} as never,
              enabled: true,
              config: {
                ...settings,
                serverUrl: "http://localhost/",
                serverPassword: "secret",
                ...(managed ? { runtimeHome: "/managed", binaryPath: "/bin/aegis" } : {}),
              },
            }).pipe(Effect.provide(attachmentServices));
            const runtime = yield* driver.openSession({
              threadId: ThreadId.make("app"),
              providerSessionId: ProviderSessionId.make("session"),
              modelSelection: selection,
              runtimePolicy: policy,
            });
            if (managed) {
              expect(_launch.mock.calls[0]?.[0]).toMatchObject({ importMcpServers: false });
            } else {
              expect(_launch.mock.calls.length).toBe(0);
            }
            const placeholder: OrchestrationV2ProviderThread = {
              id: ProviderThreadId.make("native-thread:pending%3Arun%3Atest"),
              driver: runtime.driver,
              providerInstanceId: selection.instanceId,
              providerSessionId: null,
              appThreadId: ThreadId.make("app"),
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "not_loaded",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: DateTime.makeUnsafe(1),
              updatedAt: DateTime.makeUnsafe(1),
            };
            for (const foreign of [
              { ...placeholder, driver: "other" as typeof placeholder.driver },
              { ...placeholder, providerInstanceId: ProviderInstanceId.make("other") },
              { ...placeholder, appThreadId: ThreadId.make("other") },
            ]) {
              const rejected = yield* runtime
                .ensureThread({
                  threadId: ThreadId.make("app"),
                  modelSelection: selection,
                  runtimePolicy: policy,
                  existingProviderThread: foreign,
                })
                .pipe(Effect.result);
              expect(rejected._tag).toBe("Failure");
            }
            expect(paths.includes("/sessions")).toBe(false);
            const previous = {
              ...placeholder,
              nativeThreadRef: {
                driver: runtime.driver,
                nativeId: "native",
                strength: "strong" as const,
              },
            };
            const resumed = yield* runtime
              .resumeThread({
                providerThread: previous,
                threadId: ThreadId.make("app"),
                modelSelection: selection,
                runtimePolicy: policy,
              })
              .pipe(Effect.result);
            if (managed) {
              expect(resumed).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "ProviderAdapterResumeThreadError" },
              });
              expect(paths.includes("/sessions")).toBe(false);
              expect(paths.includes("/sessions/native")).toBe(false);
            } else {
              expect(resumed._tag).toBe("Success");
              expect(paths.includes("/sessions/native")).toBe(true);
            }
            const thread = yield* runtime.ensureThread({
              threadId: ThreadId.make("app"),
              modelSelection: selection,
              runtimePolicy: policy,
              existingProviderThread: placeholder,
              forceNewNativeThread: managed,
            });
            expect(thread.id).toBe(placeholder.id);
            expect(thread.nativeThreadRef?.nativeId).toBe(native.id);
            expect(thread.providerSessionId).toBe(ProviderSessionId.make("session"));
            expect(yield* runtime.resumeThread({ providerThread: thread })).toEqual(thread);
            const collected = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            const turnInput: ProviderAdapterV2TurnInput = {
              threadId: ThreadId.make("app"),
              appThread: {} as never,
              runId: "run" as never,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: "attempt" as never,
              rootNodeId: "root" as never,
              providerThread: thread,
              message: {
                messageId: "user" as never,
                text: "Test",
                attachments: [],
                createdBy: "user",
                creationSource: "server",
              },
              modelSelection: selection,
              runtimePolicy: policy,
            };
            for (const invalid of [
              {
                ...turnInput,
                providerThread: { ...thread, id: ProviderThreadId.make("foreign-private-thread") },
              },
              { ...turnInput, resume: true as const },
              { ...turnInput, modelSelection: { ...selection, model: "private-unknown-model" } },
              {
                ...turnInput,
                modelSelection: {
                  ...selection,
                  options: [{ id: "privateOption", value: "private-value" }],
                },
              },
            ]) {
              const rejected = yield* runtime.startTurn(invalid).pipe(Effect.result);
              expect(rejected._tag).toBe("Failure");
            }
            expect(paths.some((path) => path.endsWith("/prompt"))).toBe(false);
            yield* runtime.startTurn({
              ...turnInput,
              providerThread: { ...thread, id: placeholder.id },
            });
            const message = {
              id: "answer",
              sessionID: "native",
              role: "assistant",
              createdAt: 1,
              updatedAt: 2,
            };
            push("message.updated", {
              ...message,
              sessionID: "alien",
              parts: [{ type: "text", text: "wrong thread" }],
            });
            push("message.updated", { ...message, parts: [{ type: "text", text: "hel" }] });
            push("message.updated", {
              ...message,
              parts: [
                { type: "text", text: "hello" },
                { type: "reasoning", text: "thinking" },
                { type: "tool_call", id: "call", name: "read", input: "{}", finished: true },
              ],
              finish: { reason: "tool_use", time: 2 },
            });
            push("message.updated", {
              ...message,
              id: "result",
              role: "tool",
              parts: [
                {
                  type: "tool_result",
                  toolCallID: "call",
                  name: "read",
                  content: "result",
                  isError: false,
                },
              ],
            });
            push("session.status", { sessionID: "native", status: "idle" });
            const completed = yield* Fiber.join(collected);
            native.id = "replacement";
            const replacement = yield* runtime.ensureThread({
              threadId: ThreadId.make("app"),
              modelSelection: selection,
              runtimePolicy: policy,
              existingProviderThread: thread,
              forceNewNativeThread: true,
            });
            expect(replacement.nativeThreadRef?.nativeId).toBe("replacement");
            expect(replacement.id).toBe(thread.id);
            expect(yield* runtime.resumeThread({ providerThread: replacement })).toEqual(
              replacement,
            );
            yield* runtime.startTurn({
              ...turnInput,
              runId: "next" as never,
              providerThread: replacement,
            });
            expect(paths.includes("/sessions/replacement/prompt")).toBe(true);
            return completed;
          }),
        );
        const messages = events
          .filter((event) => event.type === "message.updated")
          .map((event) => event.message);
        expect(paths.slice(0, 4)).toEqual(["/event", "/health", "/capabilities", "/models"]);
        expect(prompts).toEqual(
          Array.from({ length: 2 }, () => ({ text: "Test", model: model.id, variant: "high" })),
        );
        expect(guardLog.mock.calls).toHaveLength(0);
        expect(messages.map((message) => message.text)).toEqual(["hel", "hello"]);
        expect(messages[0]!.id).toBe(messages[1]!.id);
        expect(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "reasoning" &&
              event.turnItem.text === "thinking",
          ),
        ).toBe(true);
        expect(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.output === "result" &&
              event.turnItem.status === "completed",
          ),
        ).toBe(true);
      }),
  );
  it.effect("curates terminal failures without exposing native diagnostics", () =>
    Effect.gen(function* () {
      const cases = [
        {
          type: "message.updated",
          properties: {
            id: "answer",
            sessionID: "native",
            role: "assistant",
            parts: [],
            finish: { reason: "error", time: 2 },
            createdAt: 1,
            updatedAt: 2,
          },
          message:
            "Beacon's Aegis runtime could not complete this run. Retry the turn; if it keeps failing, refresh Beacon setup or contact your administrator.",
          code: "execution",
        },
        {
          type: "message.updated",
          properties: {
            id: "answer",
            sessionID: "native",
            role: "assistant",
            parts: [],
            finish: { reason: "permission_denied", time: 2 },
            createdAt: 1,
            updatedAt: 2,
          },
          message:
            "Beacon's Aegis runtime denied a required permission. Review the permission request before retrying.",
          code: "permission",
        },
        {
          type: "session.error",
          properties: {
            sessionID: "native",
            message: "private-native-error",
            gatewayKey: "private-key",
          },
          message:
            "Beacon's Aegis session reported a run error. Retry the turn; if it keeps failing, refresh Beacon setup or contact your administrator.",
          code: "session",
        },
        {
          type: "stream-closed",
          properties: {},
          message:
            "Beacon lost or could not validate the Aegis event stream. Start a fresh session before retrying.",
          code: "event",
        },
      ];
      using _fetch = vi.spyOn(globalThis, "fetch");
      for (const scenario of cases) {
        const encoder = new TextEncoder();
        let controller: ReadableStreamDefaultController<Uint8Array>;
        const push = (type: string, properties: unknown) =>
          controller.enqueue(
            encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, properties })}\n\n`),
          );
        _fetch.mockImplementation(async (url) => {
          const path = new URL(String(url)).pathname;
          if (path === "/capabilities") return new Response(null, { status: 404 });
          if (path.endsWith("/messages")) return Response.json({ messages: [] });
          if (path === "/event")
            return new Response(
              new ReadableStream({
                start(value) {
                  controller = value;
                  push("server.connected", { directory: "/test", version: "1" });
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          if (path === "/health")
            return Response.json({
              healthy: true,
              version: "1",
              pid: 1,
              directory: "/test",
              model: {},
            });
          if (path === "/models")
            return Response.json({ models: [model], current: { id: model.id, variant: "" } });
          if (path === "/sessions" || path === "/sessions/native")
            return Response.json({
              id: "native",
              title: "Test",
              status: "idle",
              createdAt: 1,
              updatedAt: 1,
            });
          if (path.endsWith("/tasks")) return Response.json({ tasks: [] });
          if (path === "/permissions") return Response.json({ permissions: [] });
          return new Response(null, { status: 204 });
        });
        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const selection = ModelSelection.make({
              instanceId: ProviderInstanceId.make("test"),
              model: model.id,
            });
            const policy = {
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              cwd: "/test",
            };
            const driver = yield* BeaconAdapterV2Driver.create({
              instanceId: selection.instanceId,
              displayName: undefined,
              environment: {} as never,
              enabled: true,
              config: {
                ...settings,
                serverUrl: "http://localhost/",
                serverPassword: "synthetic-password",
              },
            }).pipe(Effect.provide(attachmentServices));
            const runtime = yield* driver.openSession({
              threadId: ThreadId.make("app"),
              providerSessionId: ProviderSessionId.make("session"),
              modelSelection: selection,
              runtimePolicy: policy,
            });
            const thread = yield* runtime.ensureThread({
              threadId: ThreadId.make("app"),
              modelSelection: selection,
              runtimePolicy: policy,
            });
            const collected = yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkScoped,
            );
            yield* runtime.startTurn({
              threadId: ThreadId.make("app"),
              appThread: {} as never,
              runId: "run" as never,
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: "attempt" as never,
              rootNodeId: "root" as never,
              providerThread: thread,
              message: {
                messageId: "user" as never,
                text: "Analyse code",
                attachments: [],
                createdBy: "user",
                creationSource: "server",
              },
              modelSelection: selection,
              runtimePolicy: policy,
            });
            if (scenario.type === "stream-closed") controller!.close();
            else {
              push(scenario.type, scenario.properties);
              if (scenario.code !== "session")
                push("session.status", { sessionID: "native", status: "idle" });
            }
            return yield* Fiber.join(collected);
          }),
        );
        const terminal = events.find((event) => event.type === "turn.terminal");
        expect(terminal?.status).toBe("failed");
        expect(terminal?.failure?.message).toBe(scenario.message);
        expect(terminal?.failure?.code).toBe(scenario.code);
        expect(terminal?.threadDisposition).toBe(scenario.code === "event" ? "broken" : "reusable");
        expect(JSON.stringify(terminal?.failure).includes("private")).toBe(false);
        expect(JSON.stringify(terminal?.failure).includes("synthetic-password")).toBe(false);
      }
    }),
  );
  it("requires expected models and rejects ambiguous catalogs", () => {
    expect(
      validateCatalog(settings, { models: [model], current: { id: model.id, variant: "" } }).models,
    ).toHaveLength(1);
    const other = { ...model, id: "other-model", provider: "openai" };
    expect(
      validateCatalog(settings, { models: [model, other], current: { id: model.id, variant: "" } })
        .models,
    ).toEqual([model]);
    for (const models of [[], [model, model], [model, { ...other, id: model.id }], [other]])
      expect(() =>
        validateCatalog(settings, { models, current: { id: model.id, variant: "" } }),
      ).toThrow("Beacon transport failed");
    expect(() =>
      validateCatalog(settings, {
        models: [model, other],
        current: { id: other.id, variant: "" },
      }),
    ).toThrow("Beacon transport failed");
  });
  it("rejects credentials in URLs, insecure remote endpoints and empty authentication", () => {
    for (const url of [
      "http://user:secret@localhost/",
      "http://remote.invalid/",
      "http://localhost/path",
      "http://localhost/?secret=bad",
    ])
      expect(() => makeAegisProtocol(url, "secret")).toThrow("Beacon transport failed");
    expect(() => makeAegisProtocol("http://localhost/", "")).toThrow("Beacon transport failed");
  });
  it("never surfaces server diagnostics or forwards secrets across redirects", async () => {
    let request: RequestInit | undefined;
    const client = makeAegisProtocol("http://localhost/", "secret", async (_url, init) => {
      request = init;
      return new Response("private diagnostic secret", { status: 409 });
    });
    await expect(client.json("/models")).rejects.toThrow("Beacon is busy");
    expect(request?.redirect).toBe("error");
    expect(request?.headers).toMatchObject({ Authorization: "Bearer secret" });
    try {
      await client.json("/models");
    } catch (error) {
      expect(error).toMatchObject({ code: "busy", status: 409 });
    }
    expect(
      knownProviderFailureMessage({
        _tag: "ProviderAdapterTurnStartError",
        cause: {
          _tag: "ProviderAdapterProtocolError",
          driver: "beacon",
          reason: "beacon_model",
          detail: "private diagnostic secret",
        },
      }),
    ).toBe("Beacon's Aegis runtime rejected the selected model or reasoning variant.");
    expect(
      knownProviderFailureMessage({
        _tag: "ProviderAdapterProtocolError",
        driver: "beacon",
        reason: "unknown",
        detail: "private diagnostic secret",
      }),
    ).toBe(undefined);
    for (const [reason, message] of [
      ["beacon_event", "Beacon could not connect to or validate the Aegis event stream."],
      [
        "beacon_health",
        "Beacon could not validate the project runtime health or working directory.",
      ],
      [
        "beacon_session",
        "Beacon could not create or validate the Aegis session and its pending tasks or permissions.",
      ],
      ["beacon_prompt", "Beacon's Aegis runtime failed to accept the prompt."],
    ]) {
      expect(
        knownProviderFailureMessage({
          _tag: "ProviderAdapterTurnStartError",
          cause: {
            _tag: "ProviderAdapterProtocolError",
            driver: "beacon",
            reason,
            detail: "private diagnostic secret",
          },
        }),
      ).toBe(message);
    }
    for (const [promptRejection, message] of [
      [
        "attachment_count",
        "Beacon accepts at most 5 images per prompt. Send fewer images and retry.",
      ],
      [
        "attachment_model",
        "The selected model does not advertise image input in the Aegis model catalog. Select an image-capable model or ask your administrator to check its image_input capability.",
      ],
      [
        "attachment_format",
        "Beacon accepts only PNG, JPEG, GIF, or WebP images. Convert the image and retry.",
      ],
      [
        "attachment_size",
        "Beacon accepts non-empty images up to 5 MiB each. Resize the image and retry.",
      ],
      [
        "attachment_unavailable",
        "Beacon could not access the uploaded image. Attach it again and retry.",
      ],
      [
        "prompt_size",
        "The image and text prompt exceeds the Aegis runtime request limit. Send fewer or smaller images and retry.",
      ],
      ["private diagnostic secret", "Beacon's Aegis runtime failed to accept the prompt."],
    ])
      expect(
        knownProviderFailureMessage({
          _tag: "ProviderAdapterProtocolError",
          driver: "beacon",
          reason: "beacon_prompt",
          promptRejection,
          detail: "private diagnostic secret",
        }),
      ).toBe(message);
  });
  it("parses split CRLF SSE frames as complete replacement events", async () => {
    const encoder = new TextEncoder();
    const client = makeAegisProtocol(
      "http://localhost/",
      "secret",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of [
                ': ping\r\n\r\nevent: message.updated\r\ndata: {"type":"message.updated",',
                '"properties":{"sessionID":"one","text":"replacement"}}\r\n\r\n',
              ])
                controller.enqueue(encoder.encode(chunk));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const iterator = client.events(new AbortController().signal);
    expect((await iterator.next()).value).toEqual({
      type: "message.updated",
      properties: { sessionID: "one", text: "replacement" },
    });
    await iterator.return(undefined);
  });
  it.effect(
    "fails closed before opening a native session when supervised policy is unverified",
    () =>
      Effect.gen(function* () {
        using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
          const path = new URL(String(url)).pathname;
          if (path === "/capabilities") return new Response(null, { status: 404 });
          if (path === "/health")
            return Response.json({
              healthy: true,
              version: "1",
              pid: 1,
              directory: "/test",
              model: {},
            });
          if (path === "/event")
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'event: server.connected\ndata: {"type":"server.connected","properties":{"version":"1","directory":"/test"}}\n\n',
                    ),
                  );
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          throw new Error("No native session may be opened");
        });
        const driver = yield* Effect.scoped(
          BeaconAdapterV2Driver.create({
            instanceId: "test" as never,
            displayName: undefined,
            environment: {} as never,
            enabled: true,
            config: { ...settings, serverUrl: "http://localhost/", serverPassword: "synthetic" },
          }).pipe(Effect.provide(attachmentServices)),
        );
        const result = yield* Effect.scoped(
          driver
            .openSession({
              threadId: "thread" as never,
              providerSessionId: "session" as never,
              modelSelection: {} as never,
              runtimePolicy: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: "/test",
              },
            })
            .pipe(Effect.result),
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure).toMatchObject({ reason: "beacon_policy" });
          expect(knownProviderFailureMessage(result.failure)).toBe(
            "Beacon cannot enforce this thread's runtime policy. It requires full access, default interaction mode, and no sandbox or extra workspace roots.",
          );
        }
      }),
  );
});
