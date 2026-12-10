import { IsoDateTime, type ServerProviderUsageLimits } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";

import {
  AegisTransportError,
  decode,
  type AegisProtocol,
  type NativeCapabilities,
} from "./protocol.ts";

const Money = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));
const KeyUsage = Schema.Struct({
  spend: Money,
  maxBudget: Schema.NullOr(Money),
  budgetDuration: Schema.String,
  budgetResetAt: Schema.Union([Schema.Literal(""), IsoDateTime]),
  cluster: Schema.NonEmptyString,
});

export function projectKeyUsage(value: unknown, checkedAt: string): ServerProviderUsageLimits {
  const usage = decode(KeyUsage, value);
  const period = usage.budgetDuration.trim();
  const resetsAt = usage.budgetResetAt || undefined;
  const kind = /^(monthly|1mo|1month|30d)$/iu.test(period)
    ? "monthly"
    : /^(weekly|1w|7d)$/iu.test(period)
      ? "weekly"
      : "other";
  return {
    checkedAt,
    spend: {
      usedUsd: usage.spend,
      ...(usage.maxBudget !== null ? { limitUsd: usage.maxBudget } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      ...(period ? { period } : {}),
    },
    windows:
      usage.maxBudget !== null && usage.maxBudget > 0
        ? [
            {
              id: "beacon-budget",
              kind,
              label: "Beacon budget",
              usedPercent:
                usage.spend >= usage.maxBudget
                  ? 100
                  : clampPercent((usage.spend / usage.maxBudget) * 100),
              ...(resetsAt ? { resetsAt } : {}),
            },
          ]
        : [],
    ...(usage.maxBudget === 0 ? { zeroSpendCap: true } : {}),
  };
}

export async function probeBeaconUsageLimits(
  client: AegisProtocol,
  capabilities: NativeCapabilities | undefined,
  signal?: AbortSignal,
): Promise<ServerProviderUsageLimits> {
  const checkedAt = DateTime.formatIso(DateTime.nowUnsafe());
  if (!capabilities?.features.keyUsage) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  try {
    return projectKeyUsage(await client.json("/usage", "GET", undefined, signal), checkedAt);
  } catch (error) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason:
        error instanceof AegisTransportError && (error.status === 404 || error.status === 501)
          ? "unsupported"
          : "probeFailed",
    });
  }
}
