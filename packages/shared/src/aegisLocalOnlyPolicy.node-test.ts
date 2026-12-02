import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { aegisLocalOnlyPolicy } from "./aegisLocalOnlyPolicy.ts";

NodeTest.test(
  "absent and permissive policies cannot enable remote access or preview tunneling",
  () => {
    for (const document of [
      undefined,
      { schemaVersion: 1 as const, organization: "Example Corp" },
      {
        schemaVersion: 1 as const,
        organization: "Example Corp",
        limits: {
          clients: ["desktop", "local-browser", "remote"] as const,
          connect: true,
          previewTunnel: true,
        },
      },
    ]) {
      const effective = aegisLocalOnlyPolicy(document);
      NodeAssert.deepEqual(effective.limits, {
        clients: ["desktop", "local-browser"],
        connect: false,
        previewTunnel: false,
      });
    }
  },
);

NodeTest.test(
  "intersection keeps administrator restrictions and never mutates the installed policy",
  () => {
    const document = {
      schemaVersion: 1 as const,
      organization: "Example Corp",
      settings: { defaultRuntimeMode: { value: "approval-required", locked: true } },
      limits: { clients: ["desktop", "remote"] as const, webhookTasks: false, connect: true },
    };
    const effective = aegisLocalOnlyPolicy(document);
    NodeAssert.deepEqual(effective.limits?.clients, ["desktop"]);
    NodeAssert.equal(effective.limits?.webhookTasks, false);
    NodeAssert.strictEqual(effective.settings, document.settings);
    NodeAssert.deepEqual(document.limits.clients, ["desktop", "remote"]);
    NodeAssert.equal(document.limits.connect, true);
    NodeAssert.throws(
      () =>
        aegisLocalOnlyPolicy({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { clients: ["remote"] },
        }),
      /remote-only/,
    );
  },
);
