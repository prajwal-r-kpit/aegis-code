import { expect, it } from "vite-plus/test";
import type { BeaconStatus } from "@t3tools/contracts";
import { beaconShouldPoll } from "./beaconFlow.ts";

it("polls only an active sign-in, bounded by server expiry and a fallback window", () => {
  const status: BeaconStatus = {
    phase: "signing-in",
    authorizationUrl: "https://gpt.kpit.com/beacon-cli-auth/api/auth",
    expiresAt: null,
    account: null,
    clusters: [],
    models: [],
    cluster: null,
    model: null,
    message: null,
    providerInstanceId: null,
  };
  expect(beaconShouldPoll({ ...status, authorizationUrl: null }, 2_000, 0)).toBe(false);
  expect(beaconShouldPoll(status, 2_000, 0)).toBe(true);
  expect(beaconShouldPoll(status, 600_000, 0)).toBe(false);
  expect(beaconShouldPoll({ ...status, expiresAt: "1970-01-01T00:00:03.000Z" }, 2_000, 0)).toBe(
    true,
  );
  expect(beaconShouldPoll({ ...status, expiresAt: "1970-01-01T00:00:03.000Z" }, 3_000, 0)).toBe(
    false,
  );
  for (const phase of ["signed-in", "signed-out", "error"] as const) {
    expect(beaconShouldPoll({ ...status, phase }, 2_000, 0)).toBe(false);
  }
});
