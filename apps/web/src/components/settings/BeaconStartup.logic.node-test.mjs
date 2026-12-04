import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import {
  beaconStartupEligible,
  beaconStartupOpen,
  settleBeaconStartup,
} from "./BeaconStartup.logic.ts";

NodeTest.test(
  "startup waits for a connected configured environment with provider permission",
  () => {
    const input = { connected: true, hasConfig: true, permitted: true };
    NodeAssert.equal(beaconStartupEligible(input), true);
    for (const field of Object.keys(input)) {
      NodeAssert.equal(beaconStartupEligible({ ...input, [field]: false }), false, field);
    }
  },
);

NodeTest.test(
  "startup closes on readiness or dismissal without reopening on navigation or reconnect",
  () => {
    const input = {
      eligible: true,
      suppressed: false,
      settled: false,
      ready: false,
      checking: false,
      resolved: true,
    };
    NodeAssert.equal(beaconStartupOpen(input), true);
    NodeAssert.equal(beaconStartupOpen({ ...input, checking: true }), false);
    NodeAssert.equal(beaconStartupOpen({ ...input, resolved: false }), false);
    NodeAssert.equal(beaconStartupOpen({ ...input, ready: true }), false);
    NodeAssert.equal(beaconStartupOpen({ ...input, suppressed: true }), false);
    NodeAssert.equal(beaconStartupOpen({ ...input, eligible: false }), false);
    const settled = settleBeaconStartup([], "local");
    NodeAssert.equal(beaconStartupOpen({ ...input, settled: settled.includes("local") }), false);
    NodeAssert.strictEqual(settleBeaconStartup(settled, "local"), settled);
    NodeAssert.equal(beaconStartupOpen({ ...input, settled: settled.includes("remote") }), true);
  },
);
