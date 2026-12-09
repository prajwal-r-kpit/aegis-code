import { describe, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { ProviderInstanceId } from "@t3tools/contracts";
import { BeaconSettings } from "../settings.ts";
import { BeaconDriver } from "./driver.ts";

const decodeSettings = Schema.decodeSync(BeaconSettings);

const skill = (name: string, source = "global") => ({
  name,
  description: "Test skill",
  path: `/skills/${name}/SKILL.md`,
  source,
});

const fixture = Effect.fn("test.Beacon.skillsDriver")(function* () {
  let catalogStatus = 200;
  let workspaceName = "workspace";
  let warnings: string[] = [];
  const requests: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    if (url.pathname === "/capabilities") return new Response(null, { status: 404 });
    if (url.pathname === "/health")
      return Response.json({
        healthy: true,
        version: "1",
        pid: 1,
        directory: "/managed",
        model: {},
      });
    if (url.pathname === "/models")
      return Response.json({
        models: [
          {
            id: "test",
            name: "Test",
            provider: "beacon",
            contextWindow: 1000,
            maxOutputTokens: 100,
            canReason: false,
            variants: [],
            supportsAttachments: false,
          },
        ],
        current: { id: "test", variant: "" },
      });
    if (url.pathname === "/skills")
      return catalogStatus === 200
        ? Response.json({
            skills: [
              url.searchParams.has("directory")
                ? skill(workspaceName, "project")
                : skill("personal"),
            ],
            warnings,
          })
        : new Response(null, { status: catalogStatus });
    throw new Error("Unexpected test request");
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  const driver = yield* BeaconDriver.create({
    instanceId: ProviderInstanceId.make("test"),
    displayName: undefined,
    environment: {} as never,
    enabled: true,
    config: decodeSettings({
      serverUrl: "http://localhost/",
      serverPassword: "synthetic",
      customModels: ["test"],
    }),
  }).pipe(
    Effect.provideService(ProviderHost, {} as never),
    Effect.provideService(FileSystem.FileSystem, {} as never),
  );
  return {
    driver,
    requests,
    setStatus: (value: number) => {
      catalogStatus = value;
    },
    setWorkspace: (value: string) => {
      workspaceName = value;
    },
    setWarnings: (value: string[]) => {
      warnings = value;
    },
  };
});

describe("Beacon skill catalogs", () => {
  it.effect(
    "publishes global and workspace catalogs and schedules workspace rescans on refresh",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* fixture();
          expect((yield* h.driver.snapshot.getSnapshot).skills.map((entry) => entry.name)).toEqual([
            "personal",
          ]);
          const workspace = yield* h.driver.snapshotForCwd!("/project with spaces");
          expect(workspace.skills.map((entry) => entry.name)).toEqual(["workspace"]);
          expect(h.requests).toContain("/skills?directory=%2Fproject%20with%20spaces");
          expect((yield* h.driver.snapshot.getSnapshot).skills.map((entry) => entry.name)).toEqual([
            "personal",
          ]);
          const rescanned = yield* Deferred.make<string>();
          const ready = yield* Deferred.make<void>();
          yield* h.driver.workspaceRescans!.pipe(
            Stream.onStart(Deferred.succeed(ready, undefined)),
            Stream.runForEach((cwd) => Deferred.succeed(rescanned, cwd)),
            Effect.forkScoped,
          );
          yield* Deferred.await(ready);
          yield* h.driver.snapshot.refresh;
          expect(yield* Deferred.await(rescanned)).toBe("/project with spaces");
          h.setWorkspace("updated");
          expect((yield* h.driver.snapshotForCwd!("/project with spaces")).skills[0]?.name).toBe(
            "updated",
          );
        }),
      ),
  );
  it.effect("does not disable chat when the CLI lacks skills or discovery fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        for (const status of [404, 500]) {
          h.setStatus(status);
          const snapshot = yield* h.driver.snapshot.refresh;
          expect(snapshot.status).toBe("ready");
          expect(snapshot.skills).toEqual([]);
          expect(snapshot.message).toBeTruthy();
        }
        h.setStatus(200);
        h.setWarnings(["Bad metadata"]);
        const snapshot = yield* h.driver.snapshot.refresh;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.skills[0]?.name).toBe("personal");
        expect(snapshot.message).toContain("Some Aegis skills");
      }),
    ),
  );
});
