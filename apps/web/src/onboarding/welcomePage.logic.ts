import {
  isManagedDriverAllowed,
  isProviderAvailable,
  managedCapabilityDenial,
  resolveProjectProviderInstanceEnabled,
  type BeaconStatus,
  type ManagedPolicySummary,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

export function beaconOnboardingStage(input: {
  readonly connected: boolean;
  readonly permitted: boolean;
  readonly checking: boolean;
  readonly failed: boolean;
  readonly ready: boolean;
  readonly status: BeaconStatus | null | undefined;
}) {
  if (!input.connected) return "connecting";
  if (!input.permitted || input.failed) return "recovery";
  if (input.checking) return input.status?.account ? "models" : "checking";
  if (input.ready) return "ready";
  if (input.status?.phase === "signed-out") return "sign-in";
  if (input.status?.phase === "signing-in") return "signing-in";
  return "recovery";
}

/** Account discovery alone is not activation: the selected entitled catalog must support tools. */
export function isBeaconAccountReady(status: BeaconStatus | null | undefined) {
  return (
    status?.phase === "signed-in" &&
    Boolean(status.account?.trim()) &&
    status.cluster !== null &&
    status.cluster.trim().length > 0 &&
    status.clusters.includes(status.cluster) &&
    status.models.some((model) => model.toolUse) &&
    Boolean(status.providerInstanceId?.trim())
  );
}

export function welcomeBeaconReady(
  status: BeaconStatus | null | undefined,
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  settings:
    | Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">
    | null
    | undefined,
  policy?: ManagedPolicySummary,
) {
  if (!isBeaconAccountReady(status) || status == null || settings == null) return false;
  const provider = providers?.find((entry) => entry.instanceId === status.providerInstanceId);
  return (
    provider !== undefined &&
    provider.driver === "beacon" &&
    isManagedDriverAllowed(policy, provider.driver) &&
    isProviderAvailable(provider) &&
    provider.enabled &&
    resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId) &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status === "authenticated" &&
    provider.compatibilityAdvisory?.status !== "broken" &&
    status.models
      .filter((model) => model.toolUse)
      .every((model) => provider.models.some((entry) => entry.slug === model.id))
  );
}

export function welcomeAlternativeProviderReady(
  provider: ServerProvider | undefined,
  settings:
    | Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">
    | null
    | undefined,
  policy?: ManagedPolicySummary,
) {
  return (
    provider !== undefined &&
    settings != null &&
    (provider.driver === "claudeAgent" || provider.driver === "kiro") &&
    isManagedDriverAllowed(policy, provider.driver) &&
    isProviderAvailable(provider) &&
    provider.enabled &&
    resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId) &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status === "authenticated" &&
    provider.compatibilityAdvisory?.status !== "broken" &&
    provider.models.length > 0
  );
}

export function welcomeOffersPhone(input: {
  readonly isPrimary: boolean;
  readonly cloud: boolean;
  readonly canShare: boolean;
  readonly policy: ManagedPolicySummary | undefined;
}) {
  return (
    input.isPrimary &&
    input.cloud &&
    input.canShare &&
    managedCapabilityDenial(input.policy, "remoteClients") === undefined &&
    managedCapabilityDenial(input.policy, "connect") === undefined
  );
}
