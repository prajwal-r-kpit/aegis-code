import type { EnvironmentId } from "@t3tools/contracts";

export function beaconStartupEligible(input: {
  readonly connected: boolean;
  readonly permitted: boolean;
  readonly hasConfig: boolean;
}) {
  return input.connected && input.permitted && input.hasConfig;
}

export function beaconStartupOpen(input: {
  readonly eligible: boolean;
  readonly suppressed: boolean;
  readonly settled: boolean;
  readonly ready: boolean;
}) {
  return input.eligible && !input.suppressed && !input.settled && !input.ready;
}

export function settleBeaconStartup(
  settled: readonly EnvironmentId[],
  environmentId: EnvironmentId,
) {
  return settled.includes(environmentId) ? settled : [...settled, environmentId];
}
