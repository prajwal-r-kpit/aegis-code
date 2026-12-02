import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { beaconShouldPoll, isSafeBeaconAuthorizationUrl } from "./beaconFlow.ts";

const callback = `http://127.0.0.1:4321/auth/callback?state=${"a".repeat(64)}`;
const authorizationUrl = `https://gpt.kpit.com/beacon-cli-auth/api/auth?callbackUri=${encodeURIComponent(callback)}`;
const status = { phase: "signing-in", authorizationUrl, expiresAt: null };

NodeTest.test("only opens the fixed HTTPS Beacon endpoint with an owned loopback callback", () => {
  NodeAssert.equal(isSafeBeaconAuthorizationUrl(authorizationUrl), true);
  for (const url of [
    "javascript:alert(1)",
    authorizationUrl.replace("gpt.kpit.com", "gpt.kpit.com.evil.test"),
    authorizationUrl.replace("https:", "http:"),
    authorizationUrl.replace("/api/auth?", "/api/other?"),
    authorizationUrl.replace("https://", "https://user:password@"),
    `${authorizationUrl}#fragment`,
    `${authorizationUrl}&callbackUri=${encodeURIComponent(callback)}`,
    `${authorizationUrl}&redirect=https://evil.test`,
    `https://gpt.kpit.com/beacon-cli-auth/api/auth?callbackUri=${encodeURIComponent(callback.replace("127.0.0.1", "evil.test"))}`,
    `https://gpt.kpit.com/beacon-cli-auth/api/auth?callbackUri=${encodeURIComponent(callback.replace("a".repeat(64), "invalid"))}`,
  ])
    NodeAssert.equal(isSafeBeaconAuthorizationUrl(url), false, url);
});

NodeTest.test(
  "polls only the owning sign-in and stops on expiry, fallback deadline, or a terminal status",
  () => {
    NodeAssert.equal(beaconShouldPoll(status, 2_000, 0), true);
    NodeAssert.equal(beaconShouldPoll(status, 600_000, 0), false);
    NodeAssert.equal(beaconShouldPoll({ ...status, authorizationUrl: null }, 2_000, 0), false);
    NodeAssert.equal(
      beaconShouldPoll({ ...status, expiresAt: "1970-01-01T00:00:03.000Z" }, 2_000, 0),
      true,
    );
    NodeAssert.equal(
      beaconShouldPoll({ ...status, expiresAt: "1970-01-01T00:00:03.000Z" }, 3_000, 0),
      false,
    );
    NodeAssert.equal(beaconShouldPoll({ ...status, expiresAt: "invalid" }, 2_000, 0), false);
    for (const phase of ["signed-in", "signed-out", "error"]) {
      NodeAssert.equal(beaconShouldPoll({ ...status, phase }, 2_000, 0), false);
    }
  },
);
