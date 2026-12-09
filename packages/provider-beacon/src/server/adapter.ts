import {
  ProviderDriverKind,
  RuntimeRequestId,
  PlanId,
  isProviderSendTurnSupportedImageMimeType,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  type OrchestrationV2RuntimeRequest,
  type ServerProviderModel,
  isRuntimeModeAbove,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- task ids must not reveal native identifiers.
import * as NodeCrypto from "node:crypto";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Ids from "@t3tools/provider-core/server/IdAllocator";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import type { ProviderAdapterDriver } from "@t3tools/provider-core/server/adapterDriver";
import { BeaconSettings } from "../settings.ts";
import { launchProjectRuntime, RuntimeStartError } from "./runtime.ts";
import { readSkills, selectedSkillNames, skillMentionNames } from "./skills.ts";
import {
  AegisTransportError,
  decode,
  Health,
  Models,
  NativeSession,
  NativeMessage,
  NativePermission,
  NativeTask,
  NativeTasks,
  makeAegisProtocol,
  negotiateCapabilities,
  NativeConfig,
  NativeTodos,
  MessageUsage,
  type NativeCapabilities,
  type AegisEvent,
} from "./protocol.ts";

const decodeSyncBeaconSettings = Schema.decodeSync(BeaconSettings);

export const BEACON_PROVIDER = ProviderDriverKind.make("beacon");
export const beaconCapabilities = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "weak",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;
export function negotiatedBeaconCapabilities(
  native: NativeCapabilities | undefined,
  managed = false,
): OrchestrationV2ProviderCapabilities {
  const features = native?.features;
  const config = features?.sessionConfig === true && features.isolatedProviders === true;
  return {
    ...beaconCapabilities,
    turns: { ...beaconCapabilities.turns, exposesNativeTurnId: native !== undefined },
    identity: { ...beaconCapabilities.identity, nativeTurnIds: native ? "strong" : "weak" },
    sessions: {
      ...beaconCapabilities.sessions,
      supportsRuntimeModeSwitchInSession: config && features?.sessionPermissionModes === true,
    },
    threads: {
      ...beaconCapabilities.threads,
      canForkThread: !managed && features?.fork === true,
      canForkFromTurn: !managed && features?.fork === true,
    },
    planning: { ...beaconCapabilities.planning, emitsTodoList: features?.todos === true },
    context: {
      ...beaconCapabilities.context,
      acceptsSystemContext: config && features?.systemContext === true,
      acceptsDeveloperContext: config && features?.systemContext === true,
    },
    subagents: {
      ...beaconCapabilities.subagents,
      supportsSubagents: features?.subagents === true,
      exposesSubagentThreadIds: features?.subagents === true,
      emitsSubagentLifecycle: features?.subagents === true,
    },
    // Native rollback restores the CLI journal. The host currently assumes rollback
    // is conversation-only (including restoreFiles:false), so do not expose it yet.
    checkpointing: { ...beaconCapabilities.checkpointing, appCanCheckpointFilesystem: false },
  };
}
export function nativeForkBoundary(
  sessionID: string,
  messages: ReadonlyArray<NativeMessage>,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  selectedId?: OrchestrationV2ProviderTurn["id"],
): string | undefined {
  if (
    messages.some((message) => message.sessionID !== sessionID) ||
    new Set(messages.map((message) => message.id)).size !== messages.length
  )
    throw new AegisTransportError("protocol");
  if (selectedId === undefined) return undefined;
  const selected = turns.find(
    (turn) => turn.id === selectedId && turn.providerThreadId === providerThreadId,
  );
  const native = selected?.nativeTurnRef;
  if (
    !selected ||
    selected.status !== "completed" ||
    native?.driver !== BEACON_PROVIDER ||
    !native.nativeId
  )
    throw new AegisTransportError("protocol");
  const start = messages.findIndex(
    (message) => message.id === native.nativeId && message.role === "user",
  );
  if (start < 0) throw new AegisTransportError("protocol");
  const next = messages.findIndex(
    (message, index) =>
      index > start &&
      message.role === "user" &&
      !message.parts.some((part) => part.text?.includes("<background-task-notification")),
  );
  const end = next < 0 ? messages.length - 1 : next - 1;
  const boundary = messages[end];
  if (
    !boundary ||
    (boundary.role === "assistant" &&
      (!boundary.finish || boundary.parts.some((part) => part.type === "tool_call")))
  )
    throw new AegisTransportError("protocol");
  return boundary.id;
}
const now = () => DateTime.makeUnsafe(new Date());
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PROMPT_BYTES = 31 * 1024 * 1024;
const terminalFailures = {
  execution:
    "Beacon's Aegis runtime could not complete this run. Retry the turn; if it keeps failing, refresh Beacon setup or contact your administrator.",
  permission:
    "Beacon's Aegis runtime denied a required permission. Review the permission request before retrying.",
  session:
    "Beacon's Aegis session reported a run error. Retry the turn; if it keeps failing, refresh Beacon setup or contact your administrator.",
  event:
    "Beacon lost or could not validate the Aegis event stream. Start a fresh session before retrying.",
} as const;
export const permissionSupported = (action: string) =>
  ["execute", "write", "create", "update", "delete", "fetch"].includes(action);
export const permissionReply = (decision: string | undefined) => {
  if (decision !== "accept" && decision !== "decline") throw new AegisTransportError("protocol");
  return decision === "accept" ? "once" : "reject";
};
const ref = (id: string) => ({
  driver: BEACON_PROVIDER,
  nativeId: id,
  strength: "strong" as const,
});
const safeError = (error: unknown) =>
  error instanceof AegisTransportError ? error : new AegisTransportError();
const operation = <A>(
  run: (signal: AbortSignal) => Promise<A>,
  reason: Adapter.ProviderAdapterFailureReason = "beacon_transport",
) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => {
      const safe = safeError(error);
      return new Adapter.ProviderAdapterProtocolError({
        driver: BEACON_PROVIDER,
        ...(error instanceof RuntimeStartError ? { startupStage: error.reason } : {}),
        ...(reason === "beacon_prompt" && safe.status === 413
          ? { promptRejection: "prompt_size" as const }
          : {}),
        detail:
          error instanceof RuntimeStartError
            ? `Beacon project runtime startup failed at ${error.reason}; cleanup completed: ${error.cleanupCompleted}.`
            : safe.message,
        reason:
          safe.code === "policy"
            ? "beacon_policy"
            : safe.code === "unauthorized"
              ? "beacon_authentication"
              : safe.code === "invalid_model"
                ? "beacon_model"
                : safe.code === "busy"
                  ? "beacon_busy"
                  : reason,
      });
    },
  }).pipe(
    Effect.tapError((error) =>
      reason === "beacon_runtime"
        ? Effect.logWarning("Beacon project runtime startup failed", { detail: error.detail })
        : Effect.void,
    ),
  );
export function checkPolicy(
  policy: Adapter.ProviderAdapterV2RuntimePolicy,
  directory: string,
  native?: NativeCapabilities,
) {
  // Native ask approvals do not provide a sandbox; unsupported restrictions must still fail closed.
  if (
    isRuntimeModeAbove(policy.runtimeMode, policy.maxRuntimeMode) ||
    policy.interactionMode !== "default" ||
    policy.cwd !== directory ||
    policy.workspace?.extraRoots.length ||
    policy.approvalPolicy !== undefined ||
    policy.sandboxPolicy !== undefined
  )
    throw new AegisTransportError("policy");
  const mode =
    policy.runtimeMode === "approval-required"
      ? "ask"
      : policy.runtimeMode === "auto-accept-edits"
        ? "auto"
        : policy.runtimeMode === "full-access"
          ? "yolo"
          : undefined;
  if (
    native?.features.sessionConfig &&
    native.features.isolatedProviders &&
    native.features.sessionPermissionModes
  ) {
    if (!mode || !native.permissionModes.includes(mode)) throw new AegisTransportError("policy");
    return mode;
  }
  if (
    policy.runtimeMode !== "full-access" ||
    (policy.maxRuntimeMode && policy.maxRuntimeMode !== "full-access")
  )
    throw new AegisTransportError("policy");
  return undefined;
}
export function normalizeVariant(value: string | undefined) {
  const variant = value?.trim().toLowerCase() ?? "";
  return ["auto", "default"].includes(variant) ? "" : variant;
}
export function validateCatalog(settings: BeaconSettings, value: unknown) {
  const decoded = decode(Models, value);
  if (
    new Set(decoded.models.map((model) => model.id)).size !== decoded.models.length ||
    decoded.models.some(
      (model) => new Set(model.variants.map(normalizeVariant)).size !== model.variants.length,
    )
  )
    throw new AegisTransportError("protocol");
  // /models lists every configured native provider; Beacon setup and session routing own only Beacon rows.
  const catalog = {
    models: decoded.models
      .filter((model) => model.provider === "beacon")
      .map((model) => ({
        ...model,
        variants: model.variants.map(normalizeVariant).filter(Boolean),
      })),
    current: { ...decoded.current, variant: normalizeVariant(decoded.current.variant) },
  };
  const ids = new Set(catalog.models.map((model) => model.id));
  const expected = new Set(expectedModels(settings).map((model) => model.slug));
  if (
    !expected.size ||
    expected.size !== settings.customModels.length ||
    ids.size !== catalog.models.length ||
    (catalog.current.variant !== "" &&
      !catalog.models
        .find((model) => model.id === catalog.current.id)
        ?.variants.includes(catalog.current.variant)) ||
    !expected.has(catalog.current.id) ||
    catalog.models.some(
      (model) => model.provider !== "beacon" || !/^[^\s\x00-\x1f\x7f]{1,512}$/u.test(model.id),
    ) ||
    [...expected].some((id) => !ids.has(id))
  )
    throw new AegisTransportError("protocol");
  return catalog;
}
export function expectedModels(settings: BeaconSettings) {
  return settings.customModels.map((model) =>
    typeof model === "string"
      ? { slug: model, name: model }
      : { slug: model.slug, name: model.name ?? model.slug },
  );
}
export function projectCatalog(
  settings: BeaconSettings,
  catalog: typeof Models.Type,
): ServerProviderModel[] {
  return expectedModels(settings).map((expected) => {
    const native = catalog.models.find((model) => model.id === expected.slug)!;
    return {
      slug: expected.slug,
      name: expected.name,
      isCustom: true,
      isDefault: expected.slug === catalog.current.id,
      supportsTextGeneration: false,
      capabilities: {
        optionDescriptors: native.variants.length
          ? [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                role: "reasoning",
                currentValue:
                  expected.slug === catalog.current.id && catalog.current.variant
                    ? catalog.current.variant
                    : "default",
                options: [
                  { id: "default", label: "Default", isDefault: true },
                  ...native.variants.map((id) => ({ id, label: id })),
                ],
              },
            ]
          : [],
      },
    };
  });
}
export function runtimePassword(settings: BeaconSettings): string {
  if (typeof settings.serverPassword !== "string") throw new AegisTransportError("protocol");
  return settings.serverPassword;
}
export const BeaconAdapterV2Driver: ProviderAdapterDriver<BeaconSettings> = {
  driverKind: BEACON_PROVIDER,
  configSchema: BeaconSettings,
  defaultConfig: () => decodeSyncBeaconSettings({}),
  create: ({ instanceId, config, enabled }) =>
    Effect.succeed(
      Adapter.ProviderAdapterV2.of({
        instanceId,
        driver: BEACON_PROVIDER,
        getCapabilities: Effect.fn("Beacon.getCapabilities")(() =>
          operation(async (signal) => {
            const client = makeAegisProtocol(config.serverUrl, runtimePassword(config));
            const health = decode(Health, await client.json("/health", "GET", undefined, signal));
            if (!health.healthy) throw new AegisTransportError("protocol");
            return negotiatedBeaconCapabilities(
              await negotiateCapabilities(client, health, signal),
              Boolean(config.runtimeHome),
            );
          }),
        ),
        planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
        openSession: Effect.fn("Beacon.openSession")(function* (input) {
          const host = yield* Effect.serviceOption(ProviderHost);
          const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
          const directory = yield* operation(async () => {
            if (!enabled) throw new AegisTransportError("protocol");
            if (!input.runtimePolicy.cwd) throw new AegisTransportError("policy");
            // The endpoint has not negotiated its permission contract yet.
            if (
              input.runtimePolicy.sandboxPolicy !== undefined ||
              input.runtimePolicy.workspace?.extraRoots.length
            )
              throw new AegisTransportError("policy");
            return input.runtimePolicy.cwd;
          });
          const owned = config.runtimeHome
            ? yield* Effect.acquireRelease(
                operation(
                  (signal) =>
                    launchProjectRuntime({ ...config, importMcpServers: false }, directory, signal),
                  "beacon_runtime",
                ),
                (runtime) => operation(() => runtime.stop()).pipe(Effect.ignore),
              )
            : undefined;
          const client = yield* operation(async () =>
            makeAegisProtocol(
              owned?.serverUrl ?? config.serverUrl,
              owned?.password ?? runtimePassword(config),
            ),
          );
          const controller = new AbortController();
          yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()));
          const iterator = client.events(controller.signal);
          const connected = yield* operation(async () => {
            const first = await iterator.next();
            if (first.done || first.value.type !== "server.connected")
              throw new AegisTransportError("protocol");
            return first.value;
          }, "beacon_event");
          const health = yield* operation(
            async (signal) =>
              decode(Health, await client.json("/health", "GET", undefined, signal)),
            "beacon_health",
          );
          const nativeCapabilities = yield* operation(
            (signal) => negotiateCapabilities(client, health, signal),
            "beacon_health",
          );
          const capabilities = negotiatedBeaconCapabilities(nativeCapabilities, Boolean(owned));
          yield* operation(async () => {
            if (!health.healthy) throw new AegisTransportError();
            checkPolicy(input.runtimePolicy, health.directory, nativeCapabilities);
          }, "beacon_health");
          const catalog = yield* operation(
            async (signal) =>
              validateCatalog(config, await client.json("/models", "GET", undefined, signal)),
            "beacon_catalog",
          );
          const queue = yield* Queue.unbounded<
            Adapter.ProviderAdapterV2Event,
            Adapter.ProviderAdapterV2Error | Cause.Done
          >();
          let thread: OrchestrationV2ProviderThread | undefined;
          let active:
            | {
                input: Adapter.ProviderAdapterV2TurnInput;
                turn: OrchestrationV2ProviderTurn;
                cancel: boolean;
                accepted: Deferred.Deferred<void, Adapter.ProviderAdapterV2Error>;
                awaitingContinuation: boolean;
                continuationObserved: boolean;
              }
            | undefined;
          let closed = false;
          let streamFailed = false;
          let failure: keyof typeof terminalFailures | undefined;
          let ordinal = 0;
          // Preparation includes awaited file/catalog reads. Admission must remain exclusive
          // until the prompt reply, without blocking the event consumer or early Stop.
          const admission = yield* Semaphore.make(1);
          const settlement = yield* Semaphore.make(1);
          const items = new Map<string, OrchestrationV2TurnItem>();
          const messageTurns = new Map<string, OrchestrationV2ProviderTurn["id"] | null>();
          const usage = new Map<
            string,
            { turnId: OrchestrationV2ProviderTurn["id"]; value: typeof MessageUsage.Type }
          >();
          const pendingUsage = new Map<string, typeof MessageUsage.Type>();
          const requests = new Map<string, OrchestrationV2RuntimeRequest>();
          const requestNative = new Map<string, string>();
          const requestSessions = new Map<string, string>();
          const tasks = new Map<string, NativeTask>();
          const children = new Map<
            string,
            {
              task: NativeTask;
              owner: Adapter.ProviderAdapterV2TurnInput;
              turnId: OrchestrationV2ProviderTurn["id"];
              app: ReturnType<typeof makeSubagentChildThread>;
              provider: OrchestrationV2ProviderThread;
              nodeId: ReturnType<typeof Ids.derive.nodeFromProviderItem>;
            }
          >();
          const isPending = (task: NativeTask) =>
            task.status === "queued" || task.status === "running";
          const ownsSession = (native: string) =>
            native === thread?.nativeThreadRef?.nativeId ||
            [...tasks.values()].some((task) => isPending(task) && task.childSessionID === native);
          let session: OrchestrationV2ProviderSession = {
            id: input.providerSessionId,
            driver: BEACON_PROVIDER,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: health.directory,
            model: catalog.current.id,
            capabilities,
            extensionStatuses: [],
            createdAt: now(),
            updatedAt: now(),
            lastError: null,
          };
          const contextUsage = (native: typeof NativeSession.Type) => {
            const model = active?.input.modelSelection.model ?? session.model;
            const maxTokens = catalog.models.find((entry) => entry.id === model)?.contextWindow;
            return native.contextTokens === undefined
              ? (thread?.contextUsage ?? null)
              : {
                  usedTokens: native.contextTokens,
                  ...(maxTokens ? { maxTokens } : {}),
                };
          };
          const emit = (event: Adapter.ProviderAdapterV2Event) =>
            Queue.offer(queue, event).pipe(Effect.asVoid);
          const scope = (native: string) =>
            JSON.stringify([instanceId, input.providerSessionId, native]);
          const publishStatus = Effect.fn("Beacon.publishStatus")(function* (busy: boolean) {
            if (!thread) return;
            const pendingBackgroundTasks = [...tasks.values()].filter(isPending).map((task) => {
              const child = task.childSessionID ? children.get(task.childSessionID) : undefined;
              return {
                taskId: child
                  ? task.id
                  : `beacon-task:${NodeCrypto.createHash("sha256").update(scope(task.id)).digest("hex")}`,
                kind: child ? ("subagent" as const) : ("background_task" as const),
                description: child
                  ? task.description || task.agent || "Beacon background task"
                  : "Beacon background task",
                ...(child ? { childThreadId: child.app.id } : {}),
                awaited: true as const,
              };
            });
            const running = busy || pendingBackgroundTasks.length > 0 || Boolean(active);
            thread = {
              ...thread,
              pendingBackgroundTasks,
              status: running ? "active" : "idle",
              updatedAt: now(),
            };
            session = { ...session, status: running ? "running" : "ready", updatedAt: now() };
            yield* emit({
              type: "provider_thread.updated",
              driver: BEACON_PROVIDER,
              providerThread: thread,
            });
            yield* emit({
              type: "provider_session.updated",
              driver: BEACON_PROVIDER,
              providerSession: session,
            });
          });
          const readTasks = Effect.fn("Beacon.readTasks")(function* (native: string) {
            return yield* operation(
              async (signal) =>
                decode(
                  NativeTasks,
                  await client.json(
                    `/sessions/${encodeURIComponent(native)}/tasks`,
                    "GET",
                    undefined,
                    signal,
                  ),
                ),
              "beacon_session",
            );
          });
          const cancelTasks = Effect.fn("Beacon.cancelTasks")(function* (native: string) {
            // Reconcile on cleanup too: a task frame may still be queued in the stream.
            const snapshot = yield* readTasks(native).pipe(Effect.result);
            if (snapshot._tag === "Success")
              for (const task of snapshot.success.tasks)
                if (task.parentSessionID === native) tasks.set(task.id, task);
            for (const task of tasks.values())
              if (task.parentSessionID === native && isPending(task))
                yield* operation((signal) =>
                  client.json(
                    `/tasks/${encodeURIComponent(task.id)}/cancel`,
                    "POST",
                    undefined,
                    signal,
                  ),
                ).pipe(Effect.ignore);
          });
          const base = (native: string) => {
            const id = Ids.derive.turnItemFromProviderItem({
              driver: BEACON_PROVIDER,
              nativeItemId: scope(native),
            });
            const previous = items.get(id);
            return {
              id,
              threadId: input.threadId,
              runId: previous?.runId ?? active?.input.runId ?? null,
              nodeId: previous?.nodeId ?? active?.input.rootNodeId ?? null,
              providerThreadId: thread?.id ?? null,
              providerTurnId: previous?.providerTurnId ?? active?.turn.id ?? null,
              nativeItemRef: ref(native),
              parentItemId: null,
              ordinal: previous?.ordinal ?? ++ordinal,
              status: "running" as const,
              title: null,
              startedAt: previous?.startedAt ?? now(),
              completedAt: null,
              updatedAt: now(),
            };
          };
          const putItem = (item: OrchestrationV2TurnItem) => {
            items.set(item.id, item);
            return emit({ type: "turn_item.updated", driver: BEACON_PROVIDER, turnItem: item });
          };
          const projectTodos = Effect.fn("Beacon.projectTodos")(function* (
            value: typeof NativeTodos.Type,
          ) {
            if (
              !thread ||
              value.sessionID !== thread.nativeThreadRef?.nativeId ||
              !capabilities.planning.emitsTodoList
            )
              return;
            const row = base(`todos:${value.sessionID}`);
            yield* putItem({
              ...row,
              type: "todo_list",
              status: "completed",
              completedAt: now(),
              planId: PlanId.make(
                `beacon-plan:${NodeCrypto.createHash("sha256")
                  .update(scope(`todos:${value.sessionID}`))
                  .digest("hex")}`,
              ),
              steps: value.todos.map((todo, index) => ({
                id: todo.id ?? String(index),
                text: todo.status === "cancelled" ? `[Cancelled] ${todo.content}` : todo.content,
                status:
                  todo.status === "cancelled"
                    ? "pending"
                    : todo.status === "in_progress"
                      ? "running"
                      : todo.status,
              })),
            });
          });
          const projectUsage = Effect.fn("Beacon.projectUsage")(function* (
            value: typeof MessageUsage.Type,
          ) {
            if (
              !active ||
              !thread ||
              value.sessionID !== thread.nativeThreadRef?.nativeId ||
              nativeCapabilities?.features.turnUsage !== true
            )
              return;
            if (!messageTurns.has(value.messageID)) {
              pendingUsage.set(value.messageID, value);
              return;
            }
            if (messageTurns.get(value.messageID) !== active.turn.id) return;
            usage.set(value.messageID, { turnId: active.turn.id, value });
            const snapshots = [...usage.values()].filter(
              (entry) => entry.turnId === active!.turn.id,
            );
            const sum = (key: keyof typeof value.usage) =>
              snapshots.reduce((total, entry) => total + entry.value.usage[key], 0);
            active.turn = {
              ...active.turn,
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "partial",
                hasSubagents: [...tasks.values()].some(
                  (task) => task.parentSessionID === value.sessionID,
                ),
                inputTokens: sum("inputTokens") + sum("cacheReadTokens") + sum("cacheWriteTokens"),
                outputTokens: sum("outputTokens"),
                cachedInputTokens: sum("cacheReadTokens"),
                cacheCreationTokens: sum("cacheWriteTokens"),
                models: [...new Set(snapshots.map((entry) => entry.value.model))],
              },
            };
            yield* emit({
              type: "provider_turn.updated",
              driver: BEACON_PROVIDER,
              threadId: input.threadId,
              providerTurn: active.turn,
            });
          });
          const projectMessage = Effect.fn("Beacon.projectMessage")(function* (
            message: NativeMessage,
          ) {
            if (!thread) return;
            if (message.sessionID !== thread.nativeThreadRef?.nativeId) {
              const child = children.get(message.sessionID);
              if (!child) return;
              for (const [index, part] of message.parts.entries()) {
                if (part.type !== "text" || message.role === "tool") continue;
                const artifacts = makeSubagentConversationArtifacts({
                  messageId: Ids.derive.messageFromProviderItem({
                    driver: BEACON_PROVIDER,
                    nativeItemId: scope(`${message.sessionID}:${message.id}:${index}`),
                  }),
                  turnItemId: Ids.derive.turnItemFromProviderItem({
                    driver: BEACON_PROVIDER,
                    nativeItemId: scope(`${message.sessionID}:${message.id}:${index}`),
                  }),
                  threadId: child.app.id,
                  rootNodeId: child.nodeId,
                  providerThreadId: child.provider.id,
                  providerTurnId: null,
                  nativeItemRef: ref(message.id),
                  role: message.role,
                  text: part.text ?? "",
                  ordinal: index + 1,
                  now: DateTime.makeUnsafe(message.updatedAt),
                });
                yield* emit({
                  type: "message.updated",
                  driver: BEACON_PROVIDER,
                  message: artifacts.message,
                });
                yield* putItem(artifacts.turnItem);
              }
              return;
            }
            if (message.role === "user") {
              if (
                active &&
                !messageTurns.has(message.id) &&
                !active.turn.nativeTurnRef &&
                !message.parts.some((part) => part.text?.includes("<background-task-notification"))
              ) {
                active.turn = { ...active.turn, nativeTurnRef: ref(message.id) };
                messageTurns.set(message.id, active.turn.id);
                yield* emit({
                  type: "provider_turn.updated",
                  driver: BEACON_PROVIDER,
                  threadId: input.threadId,
                  providerTurn: active.turn,
                });
              }
              return;
            }
            if (!messageTurns.has(message.id))
              messageTurns.set(message.id, active?.turn.id ?? null);
            // Native message updates are replacements and may arrive after settlement.
            // An old message must not reopen output or fail a newer app turn.
            if (!active || messageTurns.get(message.id) !== active.turn.id) return;
            const pending = pendingUsage.get(message.id);
            if (pending) {
              pendingUsage.delete(message.id);
              yield* projectUsage(pending);
            }
            if (message.usage && message.model)
              yield* projectUsage({
                sessionID: message.sessionID,
                messageID: message.id,
                model: message.model,
                usage: message.usage,
              });
            if (active.awaitingContinuation) {
              active.awaitingContinuation = false;
              active.continuationObserved = true;
            }
            for (const [index, part] of message.parts.entries()) {
              if (part.type === "text" || part.type === "reasoning") {
                const row = base(`${message.id}:${part.type}:${index}`);
                const streaming = !message.finish;
                if (part.type === "reasoning")
                  yield* putItem({
                    ...row,
                    type: "reasoning",
                    text: part.text ?? "",
                    streaming,
                    status: streaming ? "running" : "completed",
                    completedAt: streaming ? null : now(),
                  });
                else {
                  const messageId = Ids.derive.messageFromProviderItem({
                    driver: BEACON_PROVIDER,
                    nativeItemId: scope(`${message.id}:${index}`),
                  });
                  const projected: OrchestrationV2ConversationMessage = {
                    id: messageId,
                    threadId: input.threadId,
                    runId: row.runId,
                    nodeId: row.nodeId,
                    role: "assistant",
                    text: part.text ?? "",
                    attachments: [],
                    streaming,
                    createdBy: "agent",
                    creationSource: "provider",
                    createdAt: DateTime.makeUnsafe(message.createdAt),
                    updatedAt: DateTime.makeUnsafe(message.updatedAt),
                  };
                  yield* emit({
                    type: "message.updated",
                    driver: BEACON_PROVIDER,
                    message: projected,
                  });
                  yield* putItem({
                    ...row,
                    type: "assistant_message",
                    messageId,
                    text: projected.text,
                    streaming,
                    status: streaming ? "running" : "completed",
                    completedAt: streaming ? null : now(),
                  });
                }
              } else if (part.type === "tool_call" && part.id) {
                const row = base(`tool:${part.id}`);
                const previous = items.get(row.id);
                if (previous?.type === "dynamic_tool" && previous.status !== "running") continue;
                yield* putItem({
                  ...row,
                  type: "dynamic_tool",
                  title: part.name ?? "Tool",
                  toolName: part.name || null,
                  input: part.name === "agent" ? "" : (part.input ?? ""),
                });
              } else if (part.type === "tool_result" && part.toolCallID) {
                const row = base(`tool:${part.toolCallID}`);
                const previous = items.get(row.id);
                yield* putItem({
                  ...row,
                  type: "dynamic_tool",
                  toolName: part.name || null,
                  input: previous?.type === "dynamic_tool" ? previous.input : "",
                  output:
                    part.name === "agent" ||
                    (previous?.type === "dynamic_tool" && previous.toolName === "agent")
                      ? "Beacon background task"
                      : (part.content ?? ""),
                  status: part.isError ? "failed" : "completed",
                  completedAt: now(),
                });
              }
            }
            if (message.finish?.reason === "permission_denied") failure = "permission";
            else if (message.finish?.reason === "error") failure ??= "execution";
          });
          const projectTask = Effect.fn("Beacon.projectTask")(function* (task: NativeTask) {
            if (
              !active ||
              !thread ||
              nativeCapabilities?.features.subagents !== true ||
              !task.childSessionID
            )
              return;
            let child = children.get(task.childSessionID);
            if (!child) {
              const nodeId = Ids.derive.nodeFromProviderItem({
                driver: BEACON_PROVIDER,
                nativeItemId: scope(`task:${task.id}`),
              });
              const appId = Ids.derive.subagentThread({
                driver: BEACON_PROVIDER,
                nativeThreadId: scope(task.childSessionID),
              });
              const provider = {
                ...thread,
                id: Ids.derive.providerThread({
                  driver: BEACON_PROVIDER,
                  providerInstanceId: instanceId,
                  nativeThreadId: scope(task.childSessionID),
                }),
                appThreadId: appId,
                ownerNodeId: nodeId,
                nativeThreadRef: ref(task.childSessionID),
                pendingBackgroundTasks: [],
                nativeConversationHeadRef: null,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                contextUsage: null,
              };
              const app = makeSubagentChildThread({
                parentThread: active.input.appThread,
                childThreadId: appId,
                parentNodeId: nodeId,
                activeProviderThreadId: provider.id,
                providerInstanceId: instanceId,
                modelSelection: active.input.modelSelection,
                title: subagentThreadTitle({
                  parentTitle: active.input.appThread.title,
                  prompt: task.description ?? "",
                  ordinal: children.size + 1,
                }),
                now: now(),
                createdBy: "agent",
                creationSource: "provider",
              });
              child = { task, owner: active.input, turnId: active.turn.id, app, provider, nodeId };
              children.set(task.childSessionID, child);
              yield* emit({ type: "app_thread.created", driver: BEACON_PROVIDER, appThread: app });
            }
            child.task = task;
            const status =
              task.status === "queued"
                ? "pending"
                : task.status === "canceled"
                  ? "cancelled"
                  : task.status === "interrupted"
                    ? "interrupted"
                    : task.status;
            const completedAt = isPending(task)
              ? null
              : DateTime.makeUnsafe(task.finishedAt ?? DateTime.toEpochMillis(now()));
            child.provider = {
              ...child.provider,
              status: isPending(task) ? "active" : "idle",
              updatedAt: now(),
            };
            yield* emit({
              type: "provider_thread.updated",
              driver: BEACON_PROVIDER,
              providerThread: child.provider,
            });
            const startedAt = DateTime.makeUnsafe(
              task.startedAt ?? task.createdAt ?? DateTime.toEpochMillis(now()),
            );
            yield* emit({
              type: "node.updated",
              driver: BEACON_PROVIDER,
              node: {
                id: child.nodeId,
                threadId: child.owner.threadId,
                runId: child.owner.runId,
                parentNodeId: child.owner.rootNodeId,
                rootNodeId: child.owner.rootNodeId,
                kind: "subagent",
                status,
                countsForRun: false,
                providerThreadId: child.provider.id,
                providerTurnId: child.turnId,
                nativeItemRef: ref(task.id),
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt,
                completedAt,
              },
            });
            yield* emit({
              type: "subagent.updated",
              driver: BEACON_PROVIDER,
              subagent: {
                id: child.nodeId,
                threadId: child.owner.threadId,
                runId: child.owner.runId,
                parentNodeId: child.owner.rootNodeId,
                origin: "provider_native",
                createdBy: "agent",
                driver: BEACON_PROVIDER,
                providerInstanceId: instanceId,
                providerThreadId: child.provider.id,
                childThreadId: child.app.id,
                nativeTaskRef: ref(task.id),
                prompt: task.description ?? "",
                title: task.agent ?? null,
                model: null,
                status,
                result: task.result ?? null,
                startedAt,
                completedAt,
                updatedAt: now(),
              },
            });
            yield* putItem({
              ...base(`task:${task.id}`),
              nativeItemRef: ref(task.id),
              nodeId: child.nodeId,
              type: "subagent",
              subagentId: child.nodeId,
              origin: "provider_native",
              driver: BEACON_PROVIDER,
              providerInstanceId: instanceId,
              childThreadId: child.app.id,
              prompt: task.description ?? "",
              result: task.result ?? null,
              status,
              startedAt,
              completedAt,
            });
            if (task.status === "completed" || task.status === "failed") {
              const history = yield* operation(async (signal) =>
                decode(
                  Schema.Struct({ messages: Schema.Array(NativeMessage) }),
                  await client.json(
                    `/sessions/${encodeURIComponent(task.childSessionID!)}/messages`,
                    "GET",
                    undefined,
                    signal,
                  ),
                ),
              ).pipe(Effect.result);
              if (history._tag === "Success")
                for (const message of history.success.messages)
                  if (message.sessionID === task.childSessionID) yield* projectMessage(message);
            }
          });
          const settle = Effect.fn("Beacon.settle")(function* () {
            if (!active || !thread) return;
            const current = active;
            const terminalFailure = failure;
            const status = terminalFailure ? "failed" : current.cancel ? "cancelled" : "completed";
            for (const task of tasks.values())
              if (isPending(task))
                yield* projectTask({
                  ...task,
                  status: current.cancel ? "canceled" : "interrupted",
                });
            for (const item of items.values())
              if (item.providerTurnId === current.turn.id && item.status === "running") {
                const messageRow = item.type === "assistant_message";
                if (messageRow) {
                  const message: OrchestrationV2ConversationMessage = {
                    id: item.messageId,
                    threadId: input.threadId,
                    runId: item.runId,
                    nodeId: item.nodeId,
                    role: "assistant",
                    text: item.text,
                    attachments: [],
                    streaming: false,
                    createdBy: "agent",
                    creationSource: "provider",
                    createdAt: item.startedAt ?? now(),
                    updatedAt: now(),
                  };
                  yield* emit({ type: "message.updated", driver: BEACON_PROVIDER, message });
                }
                const settled = {
                  ...item,
                  status:
                    status === "completed"
                      ? item.type === "assistant_message" || item.type === "reasoning"
                        ? ("completed" as const)
                        : ("interrupted" as const)
                      : (status as "cancelled" | "failed"),
                  completedAt: now(),
                  updatedAt: now(),
                };
                yield* putItem(
                  settled.type === "reasoning" || settled.type === "assistant_message"
                    ? { ...settled, streaming: false }
                    : settled,
                );
              }
            for (const [id, request] of requests)
              if (request.status === "pending") {
                const updated = { ...request, status: "cancelled" as const, resolvedAt: now() };
                requests.set(id, updated);
                yield* emit({
                  type: "runtime_request.updated",
                  driver: BEACON_PROVIDER,
                  threadId: input.threadId,
                  runtimeRequest: updated,
                });
              }
            yield* emit({
              type: "provider_turn.updated",
              driver: BEACON_PROVIDER,
              threadId: input.threadId,
              providerTurn: { ...current.turn, status, completedAt: now() },
            });
            if (terminalFailure)
              yield* emit({
                type: "turn.terminal",
                driver: BEACON_PROVIDER,
                providerThreadId: thread.id,
                providerTurnId: current.turn.id,
                runOrdinal: current.input.runOrdinal,
                failureItemOrdinal: ++ordinal,
                status: "failed",
                failure: makeProviderFailure({
                  message: terminalFailures[terminalFailure],
                  code: terminalFailure,
                  class: "unknown",
                }),
                threadDisposition: terminalFailure === "event" ? "broken" : "reusable",
              });
            else
              yield* emit({
                type: "turn.terminal",
                driver: BEACON_PROVIDER,
                providerThreadId: thread.id,
                providerTurnId: current.turn.id,
                runOrdinal: current.input.runOrdinal,
                status: current.cancel ? "cancelled" : "completed",
                failure: null,
                threadDisposition: "reusable",
              });
            active = undefined;
            pendingUsage.clear();
            failure = undefined;
            tasks.clear();
          }, settlement.withPermit);
          const abortFailedTurn = Effect.fn("Beacon.abortFailedTurn")(function* (native: string) {
            yield* cancelTasks(native);
            yield* operation((signal) =>
              client.json(
                `/sessions/${encodeURIComponent(native)}/abort`,
                "POST",
                undefined,
                signal,
              ),
            ).pipe(Effect.ignore);
            yield* settle();
            yield* publishStatus(false);
          });
          const event = Effect.fn("Beacon.event")(function* (frame: AegisEvent) {
            if (!thread) return;
            const properties = frame.properties;
            if (frame.type === "message.created" || frame.type === "message.updated") {
              yield* projectMessage(decode(NativeMessage, properties));
              if (active && failure) {
                const current = active;
                yield* Effect.gen(function* () {
                  if (active === current)
                    yield* abortFailedTurn(thread!.nativeThreadRef!.nativeId!);
                }).pipe(admission.withPermit);
              }
            } else if (frame.type === "message.usage") {
              yield* projectUsage(decode(MessageUsage, properties));
            } else if (frame.type === "todo.updated") {
              yield* projectTodos(decode(NativeTodos, properties));
            } else if (frame.type === "permission.asked") {
              const permission = decode(NativePermission, properties);
              if (!ownsSession(permission.sessionID)) return;
              if (!active || !permissionSupported(permission.action)) {
                yield* operation((signal) =>
                  client.json(
                    `/permissions/${encodeURIComponent(permission.id)}/reply`,
                    "POST",
                    { reply: "reject" },
                    signal,
                  ),
                );
                return;
              }
              const id = RuntimeRequestId.make(
                `beacon-request:${encodeURIComponent(scope(permission.id))}`,
              );
              const row = base(`permission:${permission.id}`);
              const request: OrchestrationV2RuntimeRequest = {
                id,
                nodeId: Ids.derive.approvalNode({ requestId: id }),
                providerTurnId: active.turn.id,
                nativeRequestRef: ref(permission.id),
                kind: "permission",
                status: "pending",
                responseCapability: {
                  type: "live",
                  providerSessionId: input.providerSessionId,
                },
                createdAt: now(),
                resolvedAt: null,
              };
              requests.set(id, request);
              requestNative.set(id, permission.id);
              requestSessions.set(id, permission.sessionID);
              yield* emit({
                type: "runtime_request.updated",
                driver: BEACON_PROVIDER,
                threadId: input.threadId,
                runtimeRequest: request,
              });
              yield* putItem({
                ...row,
                type: "approval_request",
                requestId: id,
                requestKind: "permission",
                prompt:
                  nativeCapabilities?.features.permissionOrigin && permission.origin
                    ? `${permission.origin}: ${permission.description}`
                    : permission.sessionID === thread.nativeThreadRef?.nativeId
                      ? permission.description
                      : "Beacon background task permission",
                reason: permission.action,
                options: [
                  { decision: "accept", label: "Allow once" },
                  { decision: "decline", label: "Reject" },
                ],
              });
            } else if (frame.type === "permission.replied") {
              const reply = decode(
                Schema.Struct({
                  id: Schema.String,
                  sessionID: Schema.String,
                  reply: Schema.String,
                }),
                properties,
              );
              for (const [id, native] of requestNative)
                if (native === reply.id && requestSessions.get(id) === reply.sessionID) {
                  const request = requests.get(id)!;
                  if (request.status !== "pending") continue;
                  const updated = {
                    ...request,
                    status: "resolved" as const,
                    resolvedAt: now(),
                  };
                  requests.set(id, updated);
                  yield* emit({
                    type: "runtime_request.updated",
                    driver: BEACON_PROVIDER,
                    threadId: input.threadId,
                    runtimeRequest: updated,
                  });
                }
            } else if (frame.type === "session.status") {
              const status = decode(
                Schema.Struct({
                  sessionID: Schema.String,
                  status: Schema.Literals(["busy", "idle"]),
                }),
                properties,
              );
              if (status.sessionID !== thread.nativeThreadRef?.nativeId) return;
              if (status.status === "busy" && !active) {
                yield* operation((signal) =>
                  client.json(
                    `/sessions/${encodeURIComponent(status.sessionID)}/abort`,
                    "POST",
                    undefined,
                    signal,
                  ),
                );
                return;
              }
              let busy = status.status === "busy";
              if (busy && active?.awaitingContinuation) {
                active.awaitingContinuation = false;
                active.continuationObserved = true;
              }
              if (!busy && active && !active.cancel) {
                const current = active;
                const hadPending = [...tasks.values()].some(isPending);
                const snapshot = yield* readTasks(status.sessionID);
                if (active !== current || current.cancel) return;
                const present = new Set(snapshot.tasks.map((task) => task.id));
                for (const [id, task] of tasks)
                  if (isPending(task) && !present.has(id)) tasks.delete(id);
                for (const task of snapshot.tasks)
                  if (task.parentSessionID === status.sessionID) {
                    tasks.set(task.id, task);
                    yield* projectTask(task);
                  }
                const parent = yield* operation(
                  async (signal) =>
                    decode(
                      NativeSession,
                      await client.json(
                        `/sessions/${encodeURIComponent(status.sessionID)}`,
                        "GET",
                        undefined,
                        signal,
                      ),
                    ),
                  "beacon_session",
                );
                if (active !== current || current.cancel) return;
                if (parent.id !== status.sessionID || parent.parentID)
                  throw new AegisTransportError("protocol");
                thread = { ...thread, contextUsage: contextUsage(parent) };
                busy = parent.status === "busy";
                if (
                  (hadPending || [...tasks.values()].some(isPending)) &&
                  !active.continuationObserved
                )
                  active.awaitingContinuation = true;
                if (busy && active.awaitingContinuation) {
                  active.awaitingContinuation = false;
                  active.continuationObserved = true;
                }
                // A terminal task cannot prove continuation has started; require root output
                // or busy after background work, followed by idle with no pending tasks.
                if (!busy && !active.awaitingContinuation && ![...tasks.values()].some(isPending))
                  yield* Effect.gen(function* () {
                    if (active === current && !current.cancel) yield* settle();
                  }).pipe(admission.withPermit);
              }
              yield* publishStatus(busy || Boolean(active?.cancel));
            } else if (frame.type === "task.updated") {
              const task = decode(NativeTask, properties);
              if (
                task.parentSessionID !== thread.nativeThreadRef?.nativeId ||
                !active ||
                active.cancel
              )
                return;
              const previous = tasks.get(task.id);
              if (previous && !isPending(previous) && isPending(task)) return;
              if (!previous && isPending(task)) active.continuationObserved = false;
              if (
                previous &&
                isPending(previous) &&
                !isPending(task) &&
                !active.continuationObserved
              )
                active.awaitingContinuation = true;
              tasks.set(task.id, task);
              yield* projectTask(task);
              yield* publishStatus(true);
            } else if (frame.type === "session.updated") {
              const native = decode(NativeSession, properties);
              if (native.id !== thread.nativeThreadRef?.nativeId || native.parentID) return;
              thread = { ...thread, contextUsage: contextUsage(native), updatedAt: now() };
              yield* emit({
                type: "provider_thread.updated",
                driver: BEACON_PROVIDER,
                providerThread: thread,
              });
            } else if (frame.type === "session.error") {
              const error = decode(Schema.Struct({ sessionID: Schema.String }), properties);
              if (active && error.sessionID === thread.nativeThreadRef?.nativeId) {
                const current = active;
                failure ??= "session";
                yield* Effect.gen(function* () {
                  if (active === current) yield* abortFailedTurn(error.sessionID);
                }).pipe(admission.withPermit);
              }
            }
          });
          yield* operation(async () => {
            const handshake = decode(
              Schema.Struct({ directory: Schema.NonEmptyString, version: Schema.NonEmptyString }),
              connected.properties,
            );
            // SSE and HTTP must still describe the same runtime after negotiation.
            if (handshake.directory !== health.directory || handshake.version !== health.version)
              throw new AegisTransportError("protocol");
          }, "beacon_event");
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              closed = true;
              if (thread) yield* cancelTasks(thread.nativeThreadRef!.nativeId!);
              if (thread)
                yield* operation((signal) =>
                  client.json(
                    `/sessions/${encodeURIComponent(thread!.nativeThreadRef!.nativeId!)}/abort`,
                    "POST",
                    undefined,
                    signal,
                  ),
                ).pipe(Effect.ignore);
              controller.abort();
              yield* Queue.end(queue);
            }),
          );
          yield* Effect.gen(function* () {
            while (true) {
              if (closed) break;
              const next = yield* operation(() => iterator.next());
              if (next.done) break;
              yield* event(next.value);
            }
          }).pipe(
            Effect.catchCause(() =>
              Effect.gen(function* () {
                if (closed) return;
                streamFailed = true;
                if (thread) yield* cancelTasks(thread.nativeThreadRef!.nativeId!);
                if (thread)
                  yield* operation((signal) =>
                    client.json(
                      `/sessions/${encodeURIComponent(thread!.nativeThreadRef!.nativeId!)}/abort`,
                      "POST",
                      undefined,
                      signal,
                    ),
                  ).pipe(Effect.ignore);
                failure = "event";
                yield* settle();
                yield* publishStatus(false);
                yield* Queue.fail(
                  queue,
                  new Adapter.ProviderAdapterEventStreamError({
                    driver: BEACON_PROVIDER,
                    providerSessionId: input.providerSessionId,
                  }),
                );
              }),
            ),
            Effect.forkScoped,
          );
          const owns = (candidate: OrchestrationV2ProviderThread) => {
            if (
              (owned && !owned.alive()) ||
              closed ||
              streamFailed ||
              !thread ||
              candidate.id !== thread.id ||
              candidate.providerInstanceId !== instanceId ||
              candidate.providerSessionId !== input.providerSessionId
            ) {
              throw new AegisTransportError("protocol");
            }
            return thread.nativeThreadRef!.nativeId!;
          };
          const ensure: Adapter.ProviderAdapterV2SessionRuntime["ensureThread"] = (request) =>
            operation(async (signal) => {
              if (closed || streamFailed || (owned && !owned.alive()))
                throw new AegisTransportError();
              const permissionMode = checkPolicy(
                request.runtimePolicy,
                health.directory,
                nativeCapabilities,
              );
              if (
                request.threadId !== input.threadId ||
                (request.existingProviderThread &&
                  (request.existingProviderThread.driver !== BEACON_PROVIDER ||
                    request.existingProviderThread.providerInstanceId !== instanceId ||
                    request.existingProviderThread.appThreadId !== input.threadId))
              )
                throw new AegisTransportError("protocol");
              if (thread) return thread;
              const existing =
                request.forceNewNativeThread || owned
                  ? undefined
                  : (request.existingProviderThread?.nativeThreadRef?.nativeId ??
                    input.initialNativeThreadId);
              const native = decode(
                NativeSession,
                await client.json(
                  existing ? `/sessions/${encodeURIComponent(existing)}` : "/sessions",
                  existing ? "GET" : "POST",
                  existing ? undefined : { title: request.title },
                  signal,
                ),
              );
              if (native.parentID || native.status === "busy")
                throw new AegisTransportError("busy");
              const tasks = decode(
                NativeTasks,
                await client.json(
                  `/sessions/${encodeURIComponent(native.id)}/tasks`,
                  "GET",
                  undefined,
                  signal,
                ),
              );
              const permissions = decode(
                Schema.Struct({ permissions: Schema.Array(NativePermission) }),
                await client.json(
                  `/permissions?sessionID=${encodeURIComponent(native.id)}`,
                  "GET",
                  undefined,
                  signal,
                ),
              );
              if (
                tasks.tasks.some((task) => ["queued", "running"].includes(task.status)) ||
                permissions.permissions.length
              )
                throw new AegisTransportError("busy");
              if (permissionMode) {
                const previous = decode(
                  NativeConfig,
                  await client.json(
                    `/sessions/${encodeURIComponent(native.id)}/config`,
                    "GET",
                    undefined,
                    signal,
                  ),
                );
                const selected = catalog.models.find(
                  (model) => model.id === request.modelSelection.model,
                );
                const variant = normalizeVariant(
                  getModelSelectionStringOptionValue(request.modelSelection, "reasoningEffort"),
                );
                if (!selected || (variant && !selected.variants.includes(variant)))
                  throw new AegisTransportError("invalid_model");
                const configured = decode(
                  NativeConfig,
                  await client.json(
                    `/sessions/${encodeURIComponent(native.id)}/config`,
                    "PUT",
                    {
                      ...previous,
                      model: selected.id,
                      variant,
                      permissionMode,
                      ...(previous.model === selected.id ? {} : { maxTokens: 0 }),
                    },
                    signal,
                  ),
                );
                if (
                  configured.model !== selected.id ||
                  configured.variant !== variant ||
                  configured.permissionMode !== permissionMode
                )
                  throw new AegisTransportError("protocol");
                session = { ...session, model: configured.model };
              }
              thread = {
                id:
                  request.existingProviderThread?.id ??
                  Ids.derive.providerThread({
                    driver: BEACON_PROVIDER,
                    providerInstanceId: instanceId,
                    nativeThreadId: scope(native.id),
                  }),
                driver: BEACON_PROVIDER,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: input.threadId,
                ownerNodeId: null,
                nativeThreadRef: ref(native.id),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                contextUsage: contextUsage(native),
                nativeMetadata: null,
                goal: null,
                createdAt: DateTime.makeUnsafe(native.createdAt),
                updatedAt: now(),
              };
              return thread;
            }, "beacon_session").pipe(admission.withPermit);
          return {
            instanceId,
            driver: BEACON_PROVIDER,
            providerSessionId: input.providerSessionId,
            get providerSession() {
              return session;
            },
            canResumeAfterRestart: !owned,
            getModelContextWindow: (selection) =>
              selection.instanceId === instanceId
                ? catalog.models.find((model) => model.id === selection.model)?.contextWindow ||
                  undefined
                : undefined,
            events: Stream.fromQueue(queue),
            ensureThread: (request) =>
              ensure(request).pipe(
                Effect.tap((providerThread) =>
                  nativeCapabilities?.features.todos
                    ? operation(async (signal) =>
                        decode(
                          NativeTodos,
                          await client.json(
                            `/sessions/${encodeURIComponent(providerThread.nativeThreadRef!.nativeId!)}/todos`,
                            "GET",
                            undefined,
                            signal,
                          ),
                        ),
                      ).pipe(Effect.flatMap(projectTodos))
                    : Effect.void,
                ),
              ),
            resumeThread: (request) =>
              owned && !thread
                ? Effect.fail(
                    new Adapter.ProviderAdapterResumeThreadError({
                      driver: BEACON_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: request.providerThread.id,
                      cause: "Managed Beacon history is unavailable after runtime restart",
                    }),
                  )
                : ensure({
                    threadId: request.threadId ?? input.threadId,
                    modelSelection: request.modelSelection ?? input.modelSelection,
                    runtimePolicy: request.runtimePolicy ?? input.runtimePolicy,
                    existingProviderThread: request.providerThread,
                  }),
            injectHistory: () => Effect.succeed(false),
            startTurn: Effect.fn("Beacon.startTurn")(function* (turnInput) {
              const { native, variant } = yield* operation(async () => {
                checkPolicy(turnInput.runtimePolicy, health.directory, nativeCapabilities);
                const id = owns(turnInput.providerThread);
                if (active) throw new AegisTransportError("busy");
                const selected = catalog.models.find(
                  (model) => model.id === turnInput.modelSelection.model,
                );
                const requestedVariant = getModelSelectionStringOptionValue(
                  turnInput.modelSelection,
                  "reasoningEffort",
                );
                const normalizedVariant = normalizeVariant(requestedVariant);
                if (normalizedVariant && !selected?.variants.includes(normalizedVariant))
                  throw new AegisTransportError("invalid_model");
                const guards = {
                  resume: Boolean(turnInput.resume),
                  threadMismatch: turnInput.threadId !== input.threadId,
                  instanceMismatch: turnInput.modelSelection.instanceId !== instanceId,
                  unsupportedOptions: (turnInput.modelSelection.options ?? []).some(
                    (option) => option.id !== "reasoningEffort" || typeof option.value !== "string",
                  ),
                  duplicateOptions: (turnInput.modelSelection.options ?? []).length > 1,
                  unknownModel: !expectedModels(config).some(
                    (model) => model.slug === turnInput.modelSelection.model,
                  ),
                };
                if (Object.values(guards).some(Boolean)) {
                  throw new AegisTransportError("protocol");
                }
                return { native: id, variant: normalizedVariant };
              });
              const images = turnInput.message.attachments;
              const selected = catalog.models.find(
                (model) => model.id === turnInput.modelSelection.model,
              );
              const promptRejection =
                images.length > 5
                  ? "attachment_count"
                  : images.length > 0 && !selected?.supportsAttachments
                    ? "attachment_model"
                    : images.some(
                          (image) =>
                            image.type !== "image" ||
                            !isProviderSendTurnSupportedImageMimeType(image.mimeType),
                        )
                      ? "attachment_format"
                      : images.some(
                            (image) => image.sizeBytes <= 0 || image.sizeBytes > MAX_IMAGE_BYTES,
                          )
                        ? "attachment_size"
                        : undefined;
              if (promptRejection)
                return yield* new Adapter.ProviderAdapterProtocolError({
                  driver: BEACON_PROVIDER,
                  reason: "beacon_prompt",
                  promptRejection,
                  detail: "Beacon rejected the image attachment before prompt submission.",
                });
              const attachments: Array<{ name: string; mimeType: string; data: string }> = [];
              for (const attachment of turnInput.message.attachments) {
                if (Option.isNone(host) || Option.isNone(fileSystem))
                  return yield* new Adapter.ProviderAdapterProtocolError({
                    driver: BEACON_PROVIDER,
                    reason: "beacon_prompt",
                    promptRejection: "attachment_unavailable",
                    detail: "Beacon attachment services are unavailable.",
                  });
                const path = host.value.resolveAttachmentPath(attachment);
                if (path === null)
                  return yield* new Adapter.ProviderAdapterProtocolError({
                    driver: BEACON_PROVIDER,
                    reason: "beacon_prompt",
                    promptRejection: "attachment_unavailable",
                    detail: "Beacon could not resolve the uploaded image.",
                  });
                const stat = yield* fileSystem.value.stat(path).pipe(
                  Effect.mapError(
                    () =>
                      new Adapter.ProviderAdapterProtocolError({
                        driver: BEACON_PROVIDER,
                        reason: "beacon_prompt",
                        promptRejection: "attachment_unavailable",
                        detail: "Beacon could not validate the image attachment.",
                      }),
                  ),
                );
                if (stat.type !== "File" || stat.size <= 0n || stat.size > BigInt(MAX_IMAGE_BYTES))
                  return yield* new Adapter.ProviderAdapterProtocolError({
                    driver: BEACON_PROVIDER,
                    reason: "beacon_prompt",
                    promptRejection:
                      stat.type !== "File" ? "attachment_unavailable" : "attachment_size",
                    detail: "Beacon rejected the uploaded image metadata.",
                  });
                const bytes = yield* fileSystem.value.readFile(path).pipe(
                  Effect.mapError(
                    () =>
                      new Adapter.ProviderAdapterProtocolError({
                        driver: BEACON_PROVIDER,
                        reason: "beacon_prompt",
                        promptRejection: "attachment_unavailable",
                        detail: "Beacon could not read the image attachment.",
                      }),
                  ),
                );
                if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES)
                  return yield* new Adapter.ProviderAdapterProtocolError({
                    driver: BEACON_PROVIDER,
                    reason: "beacon_prompt",
                    promptRejection: "attachment_size",
                    detail: "Beacon rejected the uploaded image byte length.",
                  });
                attachments.push({
                  name: attachment.name,
                  mimeType: attachment.mimeType.toLowerCase(),
                  data: Buffer.from(bytes).toString("base64"),
                });
              }
              const selectedSkills = skillMentionNames(turnInput.message.text).length
                ? yield* operation(async (signal) => {
                    const skills = await readSkills(client, undefined, signal);
                    return selectedSkillNames(turnInput.message.text, skills?.skills ?? []);
                  }, "beacon_prompt")
                : [];
              const prompt = {
                text: capabilities.context.acceptsDeveloperContext
                  ? turnInput.message.text
                  : [
                      ...(turnInput.appContext ?? []).map((context) => context.text),
                      turnInput.message.text,
                    ].join("\n\n"),
                ...(capabilities.context.acceptsDeveloperContext
                  ? {
                      developer: (turnInput.appContext ?? [])
                        .map((context) => context.text)
                        .join("\n\n"),
                    }
                  : {}),
                model: turnInput.modelSelection.model,
                variant,
                ...(selectedSkills.length ? { skills: selectedSkills } : {}),
                ...(attachments.length ? { attachments } : {}),
              };
              const promptBytes = yield* operation(
                async () => Buffer.byteLength(JSON.stringify(prompt)),
                "beacon_prompt",
              );
              if (promptBytes > MAX_PROMPT_BYTES)
                return yield* new Adapter.ProviderAdapterProtocolError({
                  driver: BEACON_PROVIDER,
                  reason: "beacon_prompt",
                  promptRejection: "prompt_size",
                  detail: "Beacon rejected the serialized prompt byte length.",
                });
              const turn: OrchestrationV2ProviderTurn = {
                id: Ids.derive.providerTurn({
                  driver: BEACON_PROVIDER,
                  nativeTurnId: scope(turnInput.runId),
                }),
                providerThreadId: thread!.id,
                nodeId: turnInput.rootNodeId,
                runAttemptId: turnInput.attemptId,
                nativeTurnRef: null,
                ordinal: turnInput.providerTurnOrdinal,
                status: "running",
                startedAt: now(),
                completedAt: null,
              };
              const accepted = yield* Deferred.make<void, Adapter.ProviderAdapterV2Error>();
              const pending = yield* readTasks(native);
              const parent = yield* operation(
                async (signal) =>
                  decode(
                    NativeSession,
                    await client.json(
                      `/sessions/${encodeURIComponent(native)}`,
                      "GET",
                      undefined,
                      signal,
                    ),
                  ),
                "beacon_session",
              );
              if (parent.id !== native || parent.parentID)
                return yield* operation(async () => {
                  throw new AegisTransportError("protocol");
                }, "beacon_session");
              if (
                parent.status === "busy" ||
                pending.tasks.some((task) => task.parentSessionID === native && isPending(task))
              )
                return yield* operation(async () => {
                  throw new AegisTransportError("busy");
                }, "beacon_session");
              const permissionMode = checkPolicy(
                turnInput.runtimePolicy,
                health.directory,
                nativeCapabilities,
              );
              if (permissionMode) {
                yield* operation(async (signal) => {
                  const previous = decode(
                    NativeConfig,
                    await client.json(
                      `/sessions/${encodeURIComponent(native)}/config`,
                      "GET",
                      undefined,
                      signal,
                    ),
                  );
                  const configured = decode(
                    NativeConfig,
                    await client.json(
                      `/sessions/${encodeURIComponent(native)}/config`,
                      "PUT",
                      {
                        ...previous,
                        model: turnInput.modelSelection.model,
                        variant,
                        permissionMode,
                        ...(previous.model === turnInput.modelSelection.model
                          ? {}
                          : { maxTokens: 0 }),
                      },
                      signal,
                    ),
                  );
                  if (
                    configured.permissionMode !== permissionMode ||
                    configured.model !== turnInput.modelSelection.model ||
                    configured.variant !== variant
                  )
                    throw new AegisTransportError("protocol");
                }, "beacon_prompt");
              }
              // Seed known archive IDs before admitting a new run. Delayed replacement
              // frames must never acquire the new turn's identity or usage.
              const archive = yield* operation(async (signal) =>
                decode(
                  Schema.Struct({ messages: Schema.Array(NativeMessage) }),
                  await client.json(
                    `/sessions/${encodeURIComponent(native)}/messages`,
                    "GET",
                    undefined,
                    signal,
                  ),
                ),
              );
              for (const message of archive.messages) {
                if (message.sessionID !== native)
                  return yield* operation(async () => {
                    throw new AegisTransportError("protocol");
                  });
                if (!messageTurns.has(message.id)) messageTurns.set(message.id, null);
              }
              // Stream failure can occur while preparation is awaiting native reads.
              yield* operation(async () => owns(turnInput.providerThread));
              tasks.clear();
              for (const task of pending.tasks)
                if (task.parentSessionID === native) tasks.set(task.id, task);
              const current = {
                input: turnInput,
                turn,
                cancel: false,
                accepted,
                awaitingContinuation: false,
                continuationObserved: false,
              };
              active = current;
              failure = undefined;
              session = { ...session, model: turnInput.modelSelection.model, updatedAt: now() };
              yield* emit({
                type: "provider_turn.updated",
                driver: BEACON_PROVIDER,
                threadId: input.threadId,
                providerTurn: turn,
              });
              yield* operation(
                (signal) =>
                  client.json(
                    `/sessions/${encodeURIComponent(native)}/prompt`,
                    "POST",
                    prompt,
                    signal,
                  ),
                "beacon_prompt",
              ).pipe(
                Effect.onInterrupt(() =>
                  Effect.gen(function* () {
                    yield* Deferred.fail(
                      accepted,
                      new Adapter.ProviderAdapterProtocolError({
                        driver: BEACON_PROVIDER,
                        reason: "beacon_prompt",
                        detail: "Beacon prompt admission was interrupted.",
                      }),
                    );
                    if (active === current) {
                      current.cancel = true;
                      yield* abortFailedTurn(native);
                    }
                  }),
                ),
                Effect.catch((error) =>
                  Effect.gen(function* () {
                    yield* Deferred.fail(accepted, error);
                    if (active === current) {
                      failure ??= "execution";
                      // A transport failure is ambiguous: Run uses the server context,
                      // not the HTTP request, so losing the reply does not cancel it.
                      if (error.reason !== "beacon_busy" && error.reason !== "beacon_model")
                        yield* abortFailedTurn(native);
                      else {
                        yield* settle();
                        yield* publishStatus(false);
                      }
                    }
                    return yield* Effect.fail(
                      new Adapter.ProviderAdapterTurnStartError({
                        driver: BEACON_PROVIDER,
                        threadId: input.threadId,
                        providerThreadId: thread!.id,
                        runId: turnInput.runId,
                        cause: error,
                        refusedBeforePrompt:
                          error.reason === "beacon_busy" || error.reason === "beacon_model",
                      }),
                    );
                  }),
                ),
              );
              yield* Deferred.succeed(accepted, undefined);
            }, admission.withPermit),
            steerTurn: (request) =>
              Effect.fail(
                new Adapter.ProviderAdapterSteerRunUnsupportedError({
                  driver: BEACON_PROVIDER,
                  providerThreadId: request.providerThread.id,
                }),
              ),
            interruptTurn: Effect.fn("Beacon.interruptTurn")(function* (request) {
              const current = active;
              const native = yield* operation(async () => {
                const id = owns(request.providerThread);
                if (!active || active.turn.id !== request.providerTurnId)
                  throw new AegisTransportError("protocol");
                active.cancel = true;
                return id;
              });
              if (current) yield* Deferred.await(current.accepted);
              yield* Effect.gen(function* () {
                // A terminal event may win while the prompt reply is awaited.
                // Never let an old Stop abort a replacement turn in the same session.
                if (active !== current) return;
                yield* cancelTasks(native);
                yield* operation((signal) =>
                  client.json(
                    `/sessions/${encodeURIComponent(native)}/abort`,
                    "POST",
                    undefined,
                    signal,
                  ),
                ).pipe(Effect.ignore);
                yield* settle();
                yield* publishStatus(false);
              }).pipe(admission.withPermit);
            }),
            respondToRuntimeRequest: (response) =>
              operation(async (signal) => {
                const request = requests.get(response.requestId);
                const native = requestNative.get(response.requestId);
                if (
                  !native ||
                  closed ||
                  streamFailed ||
                  request?.status !== "pending" ||
                  response.feedback ||
                  response.answers
                )
                  throw new AegisTransportError("protocol");
                const reply = permissionReply(response.decision);
                await client.json(
                  `/permissions/${encodeURIComponent(native)}/reply`,
                  "POST",
                  { reply },
                  signal,
                );
              }),
            readThreadSnapshot: Effect.fn("Beacon.readThreadSnapshot")(function* (request) {
              const native = yield* operation(async () => owns(request.providerThread));
              const history = yield* operation(async (signal) =>
                decode(
                  Schema.Struct({ messages: Schema.Array(NativeMessage) }),
                  await client.json(
                    `/sessions/${encodeURIComponent(native)}/messages`,
                    "GET",
                    undefined,
                    signal,
                  ),
                ),
              );
              const projected: OrchestrationV2ConversationMessage[] = [];
              for (const message of history.messages) {
                if (message.sessionID !== native || message.role === "tool") continue;
                if (
                  message.role === "user" &&
                  message.parts.some((part) => part.text?.includes("<background-task-notification"))
                )
                  continue;
                for (const [index, part] of message.parts.entries())
                  if (part.type === "text")
                    projected.push({
                      id: Ids.derive.messageFromProviderItem({
                        driver: BEACON_PROVIDER,
                        nativeItemId: scope(`${message.id}:${index}`),
                      }),
                      threadId: input.threadId,
                      runId: null,
                      nodeId: null,
                      role: message.role,
                      text: part.text ?? "",
                      attachments: [],
                      streaming: !message.finish && message.role === "assistant",
                      createdBy: message.role === "user" ? "user" : "agent",
                      creationSource: "provider",
                      createdAt: DateTime.makeUnsafe(message.createdAt),
                      updatedAt: DateTime.makeUnsafe(message.updatedAt),
                    });
              }
              return {
                providerThread: thread!,
                messages: projected,
                runtimeRequests: [...requests.values()],
                providerPayload: history,
              };
            }),
            rollbackThread: (request) =>
              Effect.fail(
                new Adapter.ProviderAdapterRollbackThreadError({
                  driver: BEACON_PROVIDER,
                  providerThreadId: request.providerThread.id,
                }),
              ),
            forkThread: Effect.fn("Beacon.forkThread")(function* (request) {
              const source = yield* operation(async () => {
                const id = owns(request.sourceProviderThread);
                if (!capabilities.threads.canForkThread || active)
                  throw new AegisTransportError("busy");
                if (request.runtimePolicy)
                  checkPolicy(request.runtimePolicy, health.directory, nativeCapabilities);
                return id;
              });
              const archive = yield* operation(async (signal) =>
                decode(
                  Schema.Struct({ messages: Schema.Array(NativeMessage) }),
                  await client.json(
                    `/sessions/${encodeURIComponent(source)}/messages`,
                    "GET",
                    undefined,
                    signal,
                  ),
                ),
              );
              const boundary = yield* operation(async () =>
                nativeForkBoundary(
                  source,
                  archive.messages,
                  request.sourceProviderThread.id,
                  request.sourceProviderTurns ?? [],
                  request.providerTurnId,
                ),
              );
              const result = yield* operation(async (signal) =>
                decode(
                  Schema.Struct({
                    session: NativeSession,
                    sourceSessionID: Schema.NonEmptyString,
                    messageIDMap: Schema.Record(Schema.String, Schema.NonEmptyString),
                  }),
                  await client.json(
                    `/sessions/${encodeURIComponent(source)}/fork`,
                    "POST",
                    boundary ? { messageID: boundary } : {},
                    signal,
                  ),
                ),
              );
              yield* operation(async () => {
                if (
                  result.sourceSessionID !== source ||
                  result.session.id === source ||
                  result.session.parentID ||
                  result.session.status !== "idle"
                )
                  throw new AegisTransportError("protocol");
                const copied = boundary
                  ? archive.messages.slice(
                      0,
                      archive.messages.findIndex((message) => message.id === boundary) + 1,
                    )
                  : archive.messages;
                if (
                  copied.some((message) => !result.messageIDMap[message.id]) ||
                  Object.values(result.messageIDMap).some((id) =>
                    archive.messages.some((message) => message.id === id),
                  ) ||
                  new Set(Object.values(result.messageIDMap)).size !== copied.length ||
                  Object.keys(result.messageIDMap).length !== copied.length
                )
                  throw new AegisTransportError("protocol");
              });
              return {
                ...request.sourceProviderThread,
                id: Ids.derive.providerThread({
                  driver: BEACON_PROVIDER,
                  providerInstanceId: instanceId,
                  nativeThreadId: scope(result.session.id),
                }),
                appThreadId: request.targetThreadId,
                ownerNodeId: request.ownerNodeId ?? null,
                nativeThreadRef: ref(result.session.id),
                nativeConversationHeadRef: null,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                pendingBackgroundTasks: [],
                contextUsage: null,
                nativeMetadata: boundary
                  ? { forkHeadMessageId: result.messageIDMap[boundary] }
                  : null,
                forkedFrom: {
                  providerThreadId: request.sourceProviderThread.id,
                  ...(request.providerTurnId ? { providerTurnId: request.providerTurnId } : {}),
                },
                createdAt: now(),
                updatedAt: now(),
              };
            }, admission.withPermit),
          } satisfies Adapter.ProviderAdapterV2SessionRuntime;
        }),
      }),
    ),
};
export type BeaconAdapterV2DriverEnv = never;
