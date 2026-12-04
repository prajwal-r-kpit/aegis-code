import {
  type BeaconStatus,
  type ManagedPolicySummary,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  beaconOnboardingStage,
  isBeaconAccountReady,
  welcomeAlternativeProviderReady,
  welcomeBeaconReady,
  welcomeOffersPhone,
} from "./welcomePage.logic";

const instanceId = ProviderInstanceId.make("beacon");
const model = { id: "coding", name: "Coding", toolUse: true, imageInput: false };
const status: BeaconStatus = {
  phase: "signed-in",
  authorizationUrl: null,
  expiresAt: null,
  account: "user",
  clusters: ["first"],
  cluster: "first",
  models: [model],
  model: null,
  message: null,
  providerInstanceId: instanceId,
};
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("beacon"),
  enabled: true,
  installed: true,
  version: "1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "coding",
      name: "Coding",
      isCustom: true,
      isDefault: true,
      capabilities: null,
      supportsTextGeneration: false,
    },
  ],
};
const settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> = {
  providerInstances: { [instanceId]: { driver: provider.driver, enabled: true } },
  projectSettingsOverrides: {},
};

describe("Beacon readiness", () => {
  it("advances onboarding through connection, sign-in and model setup without hiding recovery", () => {
    const stage = (patch: Partial<Parameters<typeof beaconOnboardingStage>[0]>) =>
      beaconOnboardingStage({
        connected: true,
        permitted: true,
        checking: false,
        failed: false,
        ready: false,
        status: null,
        ...patch,
      });
    expect(stage({ connected: false })).toBe("connecting");
    expect(stage({ checking: true })).toBe("checking");
    expect(stage({ status: { ...status, phase: "signed-out", account: null } })).toBe("sign-in");
    expect(stage({ status: { ...status, phase: "signing-in", account: null } })).toBe("signing-in");
    expect(stage({ status, checking: true })).toBe("models");
    expect(stage({ status, ready: true })).toBe("ready");
    expect(stage({ status })).toBe("recovery");
    expect(stage({ status: { ...status, clusters: [], cluster: null } })).toBe("recovery");
    expect(stage({ status, ready: true, permitted: false })).toBe("recovery");
    expect(stage({ status, checking: true, failed: true })).toBe("recovery");
  });

  it("requires a signed-in account, entitled selected cluster, tool-use catalog and active instance", () => {
    expect(isBeaconAccountReady(status)).toBe(true);
    expect(isBeaconAccountReady(null)).toBe(false);
    for (const patch of [
      { phase: "signed-out" },
      { phase: "signing-in" },
      { phase: "error" },
      { account: null },
      { account: " " },
      { clusters: [] },
      { cluster: null },
      { cluster: "foreign" },
      { models: [] },
      { models: [{ ...model, toolUse: false }] },
      { providerInstanceId: null },
    ] satisfies Partial<BeaconStatus>[]) {
      expect(isBeaconAccountReady({ ...status, ...patch })).toBe(false);
    }
  });

  it("requires the matching enabled, authenticated and ready Beacon server catalog, not another agent", () => {
    expect(welcomeBeaconReady(status, [provider], settings)).toBe(true);
    expect(welcomeBeaconReady(null, [provider], settings)).toBe(false);
    expect(welcomeBeaconReady(status, null, settings)).toBe(false);
    expect(welcomeBeaconReady(status, [provider], null)).toBe(false);
    for (const patch of [
      { driver: ProviderDriverKind.make("claudeAgent") },
      { instanceId: ProviderInstanceId.make("other") },
      { enabled: false },
      { installed: false },
      { availability: "unavailable" },
      { status: "error" },
      { status: "warning" },
      { auth: { status: "unknown" } },
      { auth: { status: "unauthenticated" } },
      { models: [] },
      {
        compatibilityAdvisory: {
          status: "broken",
          message: null,
          recommendedVersion: null,
          recommendedRange: null,
        },
      },
    ] satisfies Partial<ServerProvider>[]) {
      expect(welcomeBeaconReady(status, [{ ...provider, ...patch }], settings)).toBe(false);
    }
    const off = {
      ...settings,
      providerInstances: { [instanceId]: { driver: provider.driver, enabled: false } },
      projectSettingsOverrides: {
        [ProjectId.make("project")]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    };
    expect(welcomeBeaconReady(status, [provider], off)).toBe(false);
    expect(
      welcomeBeaconReady(status, [provider], {
        ...settings,
        providerInstances: {
          [instanceId]: { driver: provider.driver, config: { enabled: false } },
        },
      }),
    ).toBe(false);
  });
});

describe("alternative provider readiness", () => {
  it("accepts ready Claude and Kiro instances without Beacon activation", () => {
    for (const driver of ["claudeAgent", "kiro"]) {
      const alternative = { ...provider, driver: ProviderDriverKind.make(driver) };
      const config = {
        ...settings,
        providerInstances: { [instanceId]: { driver: alternative.driver, enabled: true } },
      };
      expect(welcomeAlternativeProviderReady(alternative, config)).toBe(true);
      expect(welcomeAlternativeProviderReady(undefined, config)).toBe(false);
      expect(welcomeAlternativeProviderReady(alternative, null)).toBe(false);
      for (const patch of [
        { enabled: false },
        { installed: false },
        { availability: "unavailable" },
        { status: "error" },
        { auth: { status: "unauthenticated" } },
        { auth: { status: "unknown" } },
        { models: [] },
        {
          compatibilityAdvisory: {
            status: "broken",
            message: null,
            recommendedVersion: null,
            recommendedRange: null,
          },
        },
      ] satisfies Partial<ServerProvider>[]) {
        expect(welcomeAlternativeProviderReady({ ...alternative, ...patch }, config)).toBe(false);
      }
      expect(
        welcomeAlternativeProviderReady(alternative, {
          ...config,
          providerInstances: { [instanceId]: { driver: alternative.driver, enabled: false } },
        }),
      ).toBe(false);
    }
    expect(welcomeAlternativeProviderReady(provider, settings)).toBe(false);
  });
});

describe("welcomeOffersPhone", () => {
  it("offers the phone only through T3 Connect on the primary computer, and only when allowed", () => {
    const policy = (limits: ManagedPolicySummary["limits"]): ManagedPolicySummary => ({
      organization: "Acme",
      lockedSettings: [],
      ...(limits === undefined ? {} : { limits }),
    });
    const offers = (input: Partial<Parameters<typeof welcomeOffersPhone>[0]>) =>
      welcomeOffersPhone({
        isPrimary: true,
        cloud: true,
        canShare: true,
        policy: undefined,
        ...input,
      });
    expect(offers({})).toBe(true);
    expect(offers({ cloud: false })).toBe(false);
    expect(offers({ canShare: false })).toBe(false);
    expect(offers({ policy: policy({ connect: false }) })).toBe(false);
    expect(offers({ policy: policy({ clients: ["desktop"] }) })).toBe(false);
    expect(offers({ isPrimary: false })).toBe(false);
  });
});
