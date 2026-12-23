// @effect-diagnostics nodeBuiltinImport:off - cryptographic capability and artifact identifiers.
import * as NodeCrypto from "node:crypto";
import {
  HTML_ARTIFACT_MAX_BYTES,
  HTML_ARTIFACT_MAX_TITLE_LENGTH,
  HtmlArtifactError,
  type HtmlArtifactOpenResult,
  type HtmlArtifactSummary,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HtmlArtifactPreview from "./HtmlArtifactPreview.ts";

const MAX_PER_THREAD = 20;
const MAX_OPEN_LINKS = 128;
const LINK_TTL_MS = 30 * 60_000;

const notFound = () =>
  new HtmlArtifactError({ code: "not_found", message: "HTML artifact not found in this thread." });
const storageError = () =>
  new HtmlArtifactError({ code: "unavailable", message: "Could not access saved HTML artifacts." });

export class HtmlArtifacts extends Context.Service<
  HtmlArtifacts,
  {
    readonly save: (
      threadId: ThreadId,
      input: {
        readonly title: string;
        readonly html: string;
        readonly updateId?: string | undefined;
      },
    ) => Effect.Effect<HtmlArtifactSummary, HtmlArtifactError>;
    readonly list: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<ReadonlyArray<HtmlArtifactSummary>, HtmlArtifactError>;
    readonly open: (input: {
      readonly threadId: ThreadId;
      readonly id: string;
    }) => Effect.Effect<HtmlArtifactOpenResult, HtmlArtifactError>;
  }
>()("t3/htmlRender/HtmlArtifacts") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Scope.Scope;
  const listener = yield* SynchronizedRef.make<string | null>(null);
  const links = new Map<
    string,
    { readonly threadId: ThreadId; readonly id: string; readonly expires: number }
  >();

  const load = (threadId: ThreadId, id: string) => sql<
    HtmlArtifactSummary & { readonly html: string }
  >`
    SELECT a.title, a.id, a.html FROM html_artifacts AS a
    JOIN orchestration_v2_projection_threads AS t ON t.thread_id = a.thread_id
    WHERE a.thread_id = ${threadId} AND a.id = ${id} AND t.deleted_at IS NULL
  `;

  const listen = HtmlArtifactPreview.listen(
    Effect.fnUntraced(function* (token) {
      const link = links.get(token);
      if (!link || link.expires <= (yield* Clock.currentTimeMillis)) {
        links.delete(token);
        return;
      }
      const [artifact] = yield* load(link.threadId, link.id).pipe(Effect.orDie);
      return artifact;
    }),
  ).pipe(Scope.provide(scope));

  const save = Effect.fn("HtmlArtifacts.save")(function* (
    threadId: ThreadId,
    input: Parameters<HtmlArtifacts["Service"]["save"]>[1],
  ) {
    const title = input.title.trim();
    if (
      !title ||
      title.length > HTML_ARTIFACT_MAX_TITLE_LENGTH ||
      !input.html.trim() ||
      Buffer.byteLength(input.html, "utf8") > HTML_ARTIFACT_MAX_BYTES
    ) {
      return yield* new HtmlArtifactError({
        code: "invalid_input",
        message: "Supply a title of 1–120 characters and nonempty HTML of at most 256 KiB.",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    if (input.updateId !== undefined) {
      const [updated] = yield* sql<HtmlArtifactSummary>`
        UPDATE html_artifacts SET title = ${title}, html = ${input.html}, updated_at = ${now}
        WHERE thread_id = ${threadId} AND id = ${input.updateId} AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL
        ) RETURNING id, title
      `.pipe(Effect.mapError(storageError));
      return updated ?? (yield* notFound());
    }
    const id = NodeCrypto.randomBytes(16).toString("hex");
    // One statement checks the quota and inserts, so concurrent tool calls cannot overshoot it.
    const [created] = yield* sql<HtmlArtifactSummary>`
      INSERT INTO html_artifacts (thread_id, id, title, html, updated_at)
      SELECT ${threadId}, ${id}, ${title}, ${input.html}, ${now}
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL
        AND (SELECT COUNT(*) FROM html_artifacts WHERE thread_id = ${threadId}) < ${MAX_PER_THREAD}
      RETURNING id, title
    `.pipe(Effect.mapError(storageError));
    if (created) return created;
    const [thread] =
      yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} AND deleted_at IS NULL`.pipe(
        Effect.mapError(storageError),
      );
    if (!thread) return yield* notFound();
    return yield* new HtmlArtifactError({
      code: "limit_reached",
      message: "This thread has 20 saved HTML artifacts. Update an existing artifact instead.",
    });
  });

  const list = Effect.fn("HtmlArtifacts.list")(function* ({
    threadId,
  }: {
    readonly threadId: ThreadId;
  }) {
    return yield* sql<HtmlArtifactSummary>`
      SELECT a.id, a.title FROM html_artifacts AS a
      JOIN orchestration_v2_projection_threads AS t ON t.thread_id = a.thread_id
      WHERE a.thread_id = ${threadId} AND t.deleted_at IS NULL
      ORDER BY a.updated_at DESC, a.id
    `.pipe(Effect.mapError(storageError));
  });

  const open = Effect.fn("HtmlArtifacts.open")(function* (input: {
    readonly threadId: ThreadId;
    readonly id: string;
  }) {
    const [artifact] = yield* load(input.threadId, input.id).pipe(Effect.mapError(storageError));
    if (!artifact) return yield* notFound();
    const origin = yield* SynchronizedRef.modifyEffect(listener, (current) =>
      current === null
        ? listen.pipe(Effect.map((value) => [value, value] as const))
        : Effect.succeed([current, current] as const),
    );
    const now = yield* Clock.currentTimeMillis;
    for (const [token, link] of links) if (link.expires <= now) links.delete(token);
    if (links.size >= MAX_OPEN_LINKS) {
      const oldest = links.keys().next().value;
      if (oldest !== undefined) links.delete(oldest);
    }
    const token = NodeCrypto.randomBytes(32).toString("hex");
    links.set(token, { ...input, expires: now + LINK_TTL_MS });
    return { url: `${origin}/artifact/${token}` };
  });

  return HtmlArtifacts.of({ save, list, open });
});

export const layer = Layer.effect(HtmlArtifacts, make);
