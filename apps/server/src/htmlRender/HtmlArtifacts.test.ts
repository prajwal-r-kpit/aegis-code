// @effect-diagnostics nodeBuiltinImport:off - node:http permits a test with a deliberately different Host header.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { HTML_ARTIFACT_MAX_BYTES, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../persistence/Migrations.ts";
import * as HtmlArtifacts from "./HtmlArtifacts.ts";

const thread = ThreadId.make("artifact-thread");
const otherThread = ThreadId.make("other-thread");
const input = { title: "Chart", html: "<p>First version</p>" };

const seedThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const id of [thread, otherThread]) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${id}, 'project', 'Test', 'codex', 'approval-required', 'default', '2026-01-01', '2026-01-01', '{}')`;
  }
});

it.live(
  "persists an update under the same ID after reopening the database and isolates thread IDs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const store = Layer.fresh(
        HtmlArtifacts.layer.pipe(
          Layer.provideMerge(
            NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") }),
          ),
        ),
      );
      const id = yield* Effect.gen(function* () {
        yield* runMigrations();
        yield* seedThreads;
        const artifacts = yield* HtmlArtifacts.HtmlArtifacts;
        const original = yield* artifacts.save(thread, input);
        expect(
          yield* artifacts.save(otherThread, { ...input, updateId: original.id }).pipe(Effect.flip),
        ).toMatchObject({ code: "not_found" });
        expect(
          yield* artifacts.open({ threadId: otherThread, id: original.id }).pipe(Effect.flip),
        ).toMatchObject({ code: "not_found" });
        expect(yield* artifacts.list({ threadId: otherThread })).toEqual([]);
        const updated = yield* artifacts.save(thread, {
          ...input,
          title: "Updated",
          html: "<p>Second version</p>",
          updateId: original.id,
        });
        expect(updated.id).toBe(original.id);
        return original.id;
      }).pipe(Effect.provide(store), Effect.scoped);
      yield* Effect.gen(function* () {
        const artifacts = yield* HtmlArtifacts.HtmlArtifacts;
        expect(yield* artifacts.list({ threadId: thread })).toEqual([{ id, title: "Updated" }]);
        const { url } = yield* artifacts.open({ threadId: thread, id });
        const text = yield* Effect.promise(() => fetch(url).then((response) => response.text()));
        expect(text).toContain("Second version");
      }).pipe(Effect.provide(store), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
);

const memoryStore = HtmlArtifacts.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect("enforces the UTF-8 size limit and thread quota without preventing updates", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    yield* seedThreads;
    const artifacts = yield* HtmlArtifacts.HtmlArtifacts;
    const tooLarge = "é".repeat(HTML_ARTIFACT_MAX_BYTES / 2 + 1);
    expect(
      yield* artifacts.save(thread, { ...input, html: tooLarge }).pipe(Effect.flip),
    ).toMatchObject({ code: "invalid_input" });
    const first = yield* artifacts.save(thread, input);
    yield* Effect.forEach(Array.from({ length: 19 }), () => artifacts.save(thread, input), {
      concurrency: "unbounded",
    });
    expect(yield* artifacts.save(thread, input).pipe(Effect.flip)).toMatchObject({
      code: "limit_reached",
    });
    yield* artifacts.save(thread, { ...input, updateId: first.id });
    yield* artifacts.save(otherThread, input);
  }).pipe(Effect.provide(memoryStore)),
);

it.live(
  "only serves minted URLs to the expected Host and closes the listener with the service",
  () =>
    Effect.gen(function* () {
      const url = yield* Effect.gen(function* () {
        yield* runMigrations();
        yield* seedThreads;
        const artifacts = yield* HtmlArtifacts.HtmlArtifacts;
        const { id } = yield* artifacts.save(thread, {
          title: '<"Chart">',
          html: "<script>document.body.textContent = 'chart'</script>",
        });
        const { url } = yield* artifacts.open({ threadId: thread, id });
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/artifact\/[0-9a-f]{64}$/u);
        const status = yield* Effect.promise(
          () =>
            new Promise<number | undefined>((resolve, reject) => {
              NodeHttp.get(url, { headers: { Host: "example.invalid" } }, (res) => {
                res.resume();
                resolve(res.statusCode);
              }).on("error", reject);
            }),
        );
        expect(status).toBe(421);
        const checks = yield* Effect.promise(() =>
          Promise.all([
            fetch(new URL(`/artifact/${"0".repeat(64)}`, url)),
            fetch(`${url}?unexpected`),
            fetch(url, { method: "POST" }),
            fetch(url, { method: "HEAD" }),
            fetch(url),
          ]),
        );
        expect(checks.map((response) => response.status)).toEqual([404, 404, 405, 200, 200]);
        const response = checks[4]!;
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("content-security-policy")).toContain("frame-src 'none'");
        const body = yield* Effect.promise(() => response.text());
        expect(body).toContain('sandbox="allow-scripts"');
        expect(body).toContain("&lt;script&gt;");
        expect(body).not.toContain("<script>");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-02' WHERE thread_id = ${thread}`;
        expect(yield* Effect.promise(() => fetch(url).then((result) => result.status))).toBe(404);
        return url;
      }).pipe(Effect.provide(memoryStore), Effect.scoped);
      expect(
        yield* Effect.promise(() =>
          fetch(url).then(
            () => false,
            () => true,
          ),
        ),
      ).toBe(true);
    }),
);
