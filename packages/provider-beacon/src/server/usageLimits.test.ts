import { describe, expect, it } from "vite-plus/test";
import { projectKeyUsage, probeBeaconUsageLimits } from "./usageLimits.ts";
import { AegisTransportError, type AegisProtocol, type NativeCapabilities } from "./protocol.ts";

const checkedAt = "2026-12-10T12:00:00Z";
const usage = {
  spend: 12,
  maxBudget: 20,
  budgetDuration: "1d",
  budgetResetAt: "2026-12-11T00:00:00Z",
  cluster: "test",
};
const capabilities: NativeCapabilities = {
  schemaVersion: 1,
  protocol: "aegis-native",
  protocolVersion: 1,
  features: { keyUsage: true },
  permissionModes: ["yolo"],
};
const client = (json: AegisProtocol["json"]): AegisProtocol => ({
  json,
  events: async function* () {},
});

describe("Beacon key usage", () => {
  it("projects USD, stable budget windows, reset and uncapped/zero budget states", () => {
    const limits = projectKeyUsage(usage, checkedAt);
    expect(limits.spend).toEqual({
      usedUsd: 12,
      limitUsd: 20,
      period: "1d",
      resetsAt: usage.budgetResetAt,
    });
    expect(limits.windows[0]).toMatchObject({
      id: "beacon-budget",
      kind: "other",
      usedPercent: 60,
    });
    expect(
      projectKeyUsage({ ...usage, spend: 25, budgetDuration: "monthly" }, checkedAt).windows[0],
    ).toMatchObject({ kind: "monthly", usedPercent: 100 });
    expect(projectKeyUsage({ ...usage, maxBudget: 0 }, checkedAt)).toMatchObject({
      windows: [],
      zeroSpendCap: true,
      spend: { limitUsd: 0 },
    });
    const uncapped = projectKeyUsage(
      { ...usage, maxBudget: null, budgetResetAt: "", budgetDuration: "" },
      checkedAt,
    );
    expect(uncapped).toMatchObject({ windows: [], spend: { usedUsd: 12 } });
    expect(uncapped.spend).not.toHaveProperty("limitUsd");
    expect(uncapped.spend).not.toHaveProperty("resetsAt");
  });
  it("rejects coercions, nonfinite/negative dollars and invalid reset timestamps", () => {
    for (const field of ["spend", "maxBudget"]) {
      for (const value of [-1, NaN, Infinity, "12", undefined]) {
        expect(() => projectKeyUsage({ ...usage, [field]: value }, checkedAt)).toThrow();
      }
    }
    expect(() => projectKeyUsage({ ...usage, budgetResetAt: "tomorrow" }, checkedAt)).toThrow();
  });
  it("gates passive requests and distinguishes unsupported from failed probes", async () => {
    const never = client(async () => {
      throw new Error("Must not probe legacy runtimes");
    });
    expect((await probeBeaconUsageLimits(never, undefined)).unavailable?.reason).toBe(
      "unsupported",
    );
    expect(
      (await probeBeaconUsageLimits(never, { ...capabilities, features: { keyUsage: false } }))
        .unavailable?.reason,
    ).toBe("unsupported");
    for (const status of [404, 501, 500, 502, 401]) {
      const limits = await probeBeaconUsageLimits(
        client(async () => {
          throw new AegisTransportError("transport", status);
        }),
        capabilities,
      );
      expect(limits.unavailable?.reason).toBe(
        status === 404 || status === 501 ? "unsupported" : "probeFailed",
      );
    }
    expect(
      (
        await probeBeaconUsageLimits(
          client(async () => ({ ...usage, spend: -1 })),
          capabilities,
        )
      ).unavailable?.reason,
    ).toBe("probeFailed");
  });
});
