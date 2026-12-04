import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { makeBeaconTextGeneration } from "./textGeneration.ts";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import { buildThreadTitlePrompt } from "@t3tools/provider-core/server/textGenerationPrompts";

const managed = {
  instanceId: "aegis-beacon",
  enabled: true,
  config: {
    enabled: true,
    runtimeHome: "/synthetic/owned",
    cluster: "ade",
    customModels: ["custom-chat"],
  },
};

NodeTest.test(
  "driver runner availability requires managed configuration, a host and valid server credentials",
  async () => {
    let credentialCalls = 0;
    const host = {
      credentials: (namespace, binding) => {
        credentialCalls++;
        NodeAssert.equal(namespace, "beacon");
        NodeAssert.equal(binding, "server");
        return Effect.succeed({
          get: Effect.succeed(
            Option.some(
              new TextEncoder().encode(
                JSON.stringify({
                  accessToken: "synthetic-access",
                  refreshToken: "synthetic-refresh",
                  expiresAt: 1,
                }),
              ),
            ),
          ),
          set: () => Effect.void,
          remove: Effect.void,
        });
      },
    };
    for (const [input, expected] of [
      [managed, true],
      [{ ...managed, config: { ...managed.config, enabled: false } }, true],
      [{ ...managed, instanceId: "external" }, false],
      [{ ...managed, enabled: false }, false],
    ]) {
      const result = await Effect.runPromise(
        makeBeaconTextGeneration(input).pipe(Effect.provideService(ProviderHost, host)),
      );
      NodeAssert.equal(await Effect.runPromise(result.available), expected);
      const review = await Effect.runPromise(
        result.textGeneration
          .generateReviewGuide({
            cwd: "/synthetic",
            projectCwd: "/synthetic",
            title: "Synthetic review",
            description: "",
            settledReview: "",
            modelSelection: { instanceId: input.instanceId, model: "custom-chat" },
          })
          .pipe(Effect.result),
      );
      NodeAssert.equal(review._tag, "Failure");
      NodeAssert.match(review.failure.detail, /cannot investigate/);
    }
    NodeAssert.equal(credentialCalls, 2);
    const missingHost = await Effect.runPromise(makeBeaconTextGeneration(managed));
    NodeAssert.equal(await Effect.runPromise(missingHost.available), false);
  },
);

NodeTest.test(
  "fallback considers capable configured drivers using custom models after all defaults",
  () => {
    const instances = {
      "aegis-beacon": {
        driver: "beacon",
        config: { customModels: ["unavailable", { slug: "custom-chat", name: "Chat" }] },
      },
    };
    NodeAssert.deepEqual(
      fallbackTextGenerationModelSelection(
        instances,
        (id, driver, model) =>
          id === "aegis-beacon" && driver === "beacon" && model === "custom-chat",
      ),
      { instanceId: "aegis-beacon", model: "custom-chat" },
    );
    NodeAssert.equal(
      fallbackTextGenerationModelSelection(instances, () => false),
      null,
    );
    NodeAssert.equal(
      fallbackTextGenerationModelSelection(
        instances,
        (id) => id === "codex" || id === "aegis-beacon",
      ).instanceId,
      "codex",
    );
    NodeAssert.equal(
      fallbackTextGenerationModelSelection(
        { "aegis-beacon": { driver: "beacon", config: {} } },
        (id) => id === "aegis-beacon",
      ),
      null,
    );
    NodeAssert.deepEqual(
      fallbackTextGenerationModelSelection(instances, (id) => id === "aegis-beacon", {
        defaultModelSelection: { instanceId: "aegis-beacon", model: "custom-chat" },
      }),
      { instanceId: "aegis-beacon", model: "custom-chat" },
    );
  },
);

NodeTest.test(
  "runner uses the standard title prompt and sanitizes output without tools or native processes",
  async () => {
    const originalFetch = globalThis.fetch;
    let durable = new TextEncoder().encode(
      JSON.stringify({
        accessToken: "synthetic-access",
        refreshToken: "synthetic-refresh",
        expiresAt: Date.now() + 600000,
      }),
    );
    let gatewayBody;
    let gatewayRejected = false;
    const json = (value) => new Response(JSON.stringify(value));
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/user-clusters")) {
        return json({
          approved: true,
          username: "synthetic-user",
          clusters: ["ade"],
          config_data: {
            ade: "models:\n  - name: custom-chat\n    model: custom-chat\n    apiBase: https://gateway.ai-apps.kpit.com\n    apiKey: synthetic-key\n",
          },
        });
      }
      if (path.endsWith("/models")) return json({ models: ["custom-chat"] });
      if (path.endsWith("/chat/completions")) {
        gatewayBody = JSON.parse(init.body);
        if (gatewayRejected)
          return new Response("private-token https://private.invalid", { status: 400 });
        return json({ choices: [{ message: { content: '{"title":"  Useful title  "}' } }] });
      }
      throw new Error("Unexpected request");
    };
    const host = {
      credentials: () =>
        Effect.succeed({
          get: Effect.sync(() => (durable ? Option.some(durable) : Option.none())),
          set: (bytes) =>
            Effect.sync(() => {
              durable = bytes;
            }),
          remove: Effect.sync(() => {
            durable = undefined;
          }),
        }),
    };
    try {
      const generation = await Effect.runPromise(
        makeBeaconTextGeneration(managed).pipe(Effect.provideService(ProviderHost, host)),
      );
      const query = {
        cwd: "/synthetic",
        message: "Fix the failing title generation",
        projectTitle: "Synthetic project",
        modelSelection: { instanceId: "aegis-beacon", model: "custom-chat" },
      };
      NodeAssert.deepEqual(
        await Effect.runPromise(generation.textGeneration.generateThreadTitle(query)),
        { title: "Useful title" },
      );
      NodeAssert.deepEqual(gatewayBody.messages, [
        { role: "user", content: buildThreadTitlePrompt(query).prompt },
      ]);
      NodeAssert.equal(gatewayBody.max_tokens, 4096);
      NodeAssert.equal(gatewayBody.tool_choice, undefined);
      NodeAssert.equal(gatewayBody.tools, undefined);
      gatewayRejected = true;
      const rejected = await Effect.runPromise(
        generation.textGeneration.generateThreadTitle(query).pipe(Effect.result),
      );
      NodeAssert.equal(rejected._tag, "Failure");
      NodeAssert.match(rejected.failure.detail, /gateway completion: request rejected.*HTTP 400/);
      NodeAssert.doesNotMatch(rejected.failure.detail, /private|https?:/);
      NodeAssert.equal(rejected.failure.cause, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  },
);

NodeTest.test(
  "a rejected refresh cannot delete a replacement login and a late refresh cannot restore sign-out",
  async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const replacementLogin of [true, false]) {
        let durable = new TextEncoder().encode(
          JSON.stringify({
            accessToken: "synthetic-old",
            refreshToken: "synthetic-old-refresh",
            expiresAt: 1,
          }),
        );
        let releaseRefresh;
        let refreshStarted;
        const started = new Promise((resolve) => {
          refreshStarted = resolve;
        });
        const response = new Promise((resolve) => {
          releaseRefresh = resolve;
        });
        globalThis.fetch = async (url) => {
          NodeAssert.ok(new URL(url).pathname.endsWith("/verifyToken"));
          refreshStarted();
          return response;
        };
        const host = {
          credentials: () =>
            Effect.succeed({
              get: Effect.sync(() => (durable ? Option.some(durable) : Option.none())),
              set: (bytes) =>
                Effect.sync(() => {
                  durable = bytes;
                }),
              remove: Effect.sync(() => {
                durable = undefined;
              }),
            }),
        };
        const generation = await Effect.runPromise(
          makeBeaconTextGeneration(managed).pipe(Effect.provideService(ProviderHost, host)),
        );
        const result = Effect.runPromise(
          generation.textGeneration
            .generateThreadTitle({
              cwd: "/synthetic",
              message: "Synthetic title",
              modelSelection: { instanceId: "aegis-beacon", model: "custom-chat" },
            })
            .pipe(Effect.result),
        );
        await started;
        durable = replacementLogin
          ? new TextEncoder().encode(
              JSON.stringify({
                accessToken: "synthetic-new",
                refreshToken: "synthetic-new-refresh",
                expiresAt: 9999999999999,
              }),
            )
          : undefined;
        releaseRefresh(
          new Response(
            JSON.stringify(
              replacementLogin ? { success: false } : { success: true, data: "synthetic-fresh" },
            ),
          ),
        );
        const failed = await result;
        NodeAssert.equal(failed._tag, "Failure");
        NodeAssert.equal(failed.failure.cause, undefined);
        NodeAssert.match(failed.failure.detail, /Beacon discovery failed: account/);
        NodeAssert.doesNotMatch(failed.failure.detail, /synthetic|https?:/);
        if (replacementLogin) {
          NodeAssert.equal(
            JSON.parse(new TextDecoder().decode(durable)).refreshToken,
            "synthetic-new-refresh",
          );
        } else {
          NodeAssert.equal(durable, undefined);
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  },
);
