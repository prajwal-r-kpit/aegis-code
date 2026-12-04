import { useAtomValue } from "@effect/atom-react";
import type { BeaconStatus, EnvironmentId } from "@t3tools/contracts";
import { isSafeBeaconAuthorizationUrl } from "@t3tools/client-runtime/state/beacon-flow";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";
import { ensureLocalApi } from "../../localApi";
import {
  beaconOnboardingStage,
  isBeaconAccountReady,
  welcomeBeaconReady,
} from "../../onboarding/welcomePage.logic";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function BeaconSettings({
  environmentId,
  readOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly?: boolean;
}) {
  const searchable = useSearchableSetting();
  const setup = useBeaconSetup(environmentId, readOnly);
  return (
    <SettingsSection {...searchable("beacon")}>
      <BeaconSetupContent setup={setup} />
    </SettingsSection>
  );
}

export function useBeaconSetup(environmentId: EnvironmentId, readOnly = false) {
  const gt = useGT();
  const permitted = useAtomValue(serverEnvironment.beaconStatus.permissionAtom(environmentId));
  const environment = useEnvironment(environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const query = useEnvironmentQuery(
    permitted && connected
      ? serverEnvironment.beaconStatusQuery({ environmentId, input: {} })
      : null,
    useMessages(),
  );
  const signIn = useAtomCommand(serverEnvironment.beaconSignIn, { reportFailure: false });
  const cancel = useAtomCommand(serverEnvironment.beaconCancelSignIn, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.beaconSignOut, { reportFailure: false });
  const refreshModels = useAtomCommand(serverEnvironment.beaconRefreshModels, {
    reportFailure: false,
  });
  const [reply, setReply] = useState<{
    status: BeaconStatus;
    at: number;
    environmentId: EnvironmentId;
  } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = permitted
    ? reply !== null && reply.environmentId === environmentId && reply.at >= query.dataUpdatedAt
      ? reply.status
      : query.data
    : null;
  const disabled = !permitted || !connected || readOnly || pending;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const ready =
    permitted &&
    connected &&
    !pending &&
    !query.isPending &&
    error === null &&
    query.error === null &&
    welcomeBeaconReady(status, providers, config?.settings, config?.managedPolicy);

  async function openAuthorization(url: string) {
    if (disabled) return;
    if (!isSafeBeaconAuthorizationUrl(url)) {
      setError(gt("Beacon returned an invalid sign-in address. Refresh status and try again."));
      return;
    }
    setError(null);
    const opened = await settlePromise(() => ensureLocalApi().shell.openExternal(url));
    if (opened._tag === "Failure")
      setError(gt("Could not open the browser. Try reopening sign-in."));
  }

  async function run(action: () => ReturnType<typeof signIn>, open = false) {
    if (disabled) return;
    setPending(true);
    setError(null);
    const settled = await settlePromise(action);
    setPending(false);
    if (settled._tag === "Success" && settled.value._tag === "Success") {
      const result = settled.value;
      setReply({ status: result.value, at: Date.now(), environmentId });
      if (open && result.value.phase === "signing-in" && result.value.authorizationUrl) {
        await openAuthorization(result.value.authorizationUrl);
      }
    } else {
      setError(gt("The Beacon operation could not be completed. Refresh status and try again."));
      query.refresh();
    }
  }

  return {
    status,
    disabled,
    connected,
    permitted,
    pending,
    error,
    query,
    reply,
    ready,
    refresh: () => {
      setError(null);
      query.refresh();
    },
    onSignIn: () => void run(() => signIn({ environmentId, input: {} }), true),
    onReopen: () => {
      if (status?.authorizationUrl) void openAuthorization(status.authorizationUrl);
    },
    onCancel: () => void run(() => cancel({ environmentId, input: {} })),
    onSignOut: () => void run(() => signOut({ environmentId, input: {} })),
    onCluster: (cluster: string) =>
      void run(() => refreshModels({ environmentId, input: { cluster } })),
  };
}

export function BeaconSetupContent({
  setup,
  startup = false,
}: {
  readonly setup: ReturnType<typeof useBeaconSetup>;
  readonly startup?: boolean;
}) {
  const gt = useGT();
  const { status, permitted, pending, error, query, reply } = setup;
  const stage = beaconOnboardingStage({
    connected: setup.connected,
    permitted,
    checking: pending || query.isPending,
    failed: error !== null || query.error !== null,
    ready: setup.ready,
    status,
  });
  return (
    <>
      {startup ? (
        <ol aria-label={gt("Beacon setup progress")} className="space-y-2 text-sm">
          <li className="flex items-center justify-between gap-3">
            <span>
              <T>Connect to this environment</T>
            </span>
            <span className="text-muted-foreground">
              {setup.connected ? <T>Ready</T> : <T>Still connecting</T>}
            </span>
          </li>
          <li className="flex items-center justify-between gap-3">
            <span>
              <T>Sign in to Beacon</T>
            </span>
            <span className="text-muted-foreground">
              {status?.account ? (
                <T>Ready</T>
              ) : stage === "checking" ? (
                <T>Checking Beacon...</T>
              ) : null}
            </span>
          </li>
          <li className="flex items-center justify-between gap-3">
            <span>
              <T>Activate Beacon models</T>
            </span>
            <span className="text-muted-foreground">
              {setup.ready ? <T>Ready</T> : stage === "models" ? <Spinner size="md" /> : null}
            </span>
          </li>
        </ol>
      ) : null}
      <SettingsRow
        title={gt("Beacon account")}
        description={gt(
          "Sign in with your organization in the browser on this device. Credentials stay on the selected environment. Remote environments require the browser to reach that environment's loopback callback.",
        )}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!permitted || !setup.connected || pending || query.isPending}
            onClick={setup.refresh}
          >
            <T>Refresh status</T>
          </Button>
        }
      />
      {!permitted ? (
        <p className="text-sm text-muted-foreground">
          <T>Provider management permission is required to use Beacon.</T>
        </p>
      ) : null}
      <div className="space-y-3" aria-live="polite">
        {setup.connected && (pending || query.isPending) ? (
          <div className="flex items-center gap-2 text-sm">
            <Spinner size="md" />
            {startup ? (
              <T>Restoring your Beacon account and activating models...</T>
            ) : (
              <T>Checking Beacon...</T>
            )}
          </div>
        ) : null}
        {permitted && (error || query.error || (status?.phase === "error" && !status.message)) ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {error ?? query.error ?? gt("Beacon is unavailable. Refresh status and try again.")}
          </p>
        ) : null}
        {status ? (
          <BeaconAccountStatus
            {...setup}
            status={status}
            startup={startup}
            configuring={stage === "models"}
            checkedAt={Math.max(reply?.at ?? 0, query.dataUpdatedAt)}
          />
        ) : null}
      </div>
    </>
  );
}

export function BeaconAccountStatus({
  status,
  disabled,
  checkedAt,
  onSignIn,
  onReopen,
  onCancel,
  onSignOut,
  onCluster,
  ready = isBeaconAccountReady(status),
  startup = false,
  configuring = false,
}: {
  readonly status: BeaconStatus;
  readonly disabled: boolean;
  readonly checkedAt: number;
  readonly ready?: boolean;
  readonly startup?: boolean;
  readonly configuring?: boolean;
  readonly onSignIn: () => void;
  readonly onReopen: () => void;
  readonly onCancel: () => void;
  readonly onSignOut: () => void;
  readonly onCluster: (cluster: string) => void;
}) {
  const gt = useGT();
  const authenticated = status.account !== null && status.clusters.length > 0;
  const verificationFailed =
    status.message === "Beacon account could not be verified. Refresh status to retry." ||
    status.message === "Beacon startup could not be completed. Refresh status to retry.";
  const ownsSignIn = status.authorizationUrl !== null;
  const expired = status.expiresAt !== null && Date.parse(status.expiresAt) <= checkedAt;
  const messages: Record<string, string> = {
    "Beacon account could not be verified. Refresh status to retry.": gt(
      "Beacon is unavailable. Refresh status and try again.",
    ),
    "Beacon provider stopped. Select a model to restart it.": gt(
      "Beacon is unavailable. Refresh status and try again.",
    ),
    "Beacon provider could not be started. Select a model to retry.": gt(
      "Beacon is unavailable. Refresh status and try again.",
    ),
    "Beacon activation failed: previous runtime cleanup could not be completed.": gt(
      "Beacon activation failed: previous runtime cleanup could not be completed.",
    ),
    "Beacon activation failed: the Aegis executable could not be resolved.": gt(
      "Beacon activation failed: the Aegis executable could not be resolved.",
    ),
    "Beacon activation failed: the authenticated Aegis runtime could not be started or verified.":
      gt(
        "Beacon activation failed: the authenticated Aegis runtime could not be started or verified.",
      ),
    "Beacon activation failed: private runtime configuration could not be provisioned.": gt(
      "Beacon activation failed: private runtime configuration could not be provisioned.",
    ),
    "Beacon activation failed: Aegis did not report authenticated server readiness.": gt(
      "Beacon activation failed: Aegis did not report authenticated server readiness.",
    ),
    "Beacon activation failed: private runtime isolation could not be prepared.": gt(
      "Beacon activation failed: private runtime isolation could not be prepared.",
    ),
    "Beacon activation failed: the Aegis process could not be started.": gt(
      "Beacon activation failed: the Aegis process could not be started.",
    ),
    "Beacon activation failed: Aegis exited before server readiness was confirmed.": gt(
      "Beacon activation failed: Aegis exited before server readiness was confirmed.",
    ),
    "Beacon activation failed: Aegis timed out before reporting server readiness.": gt(
      "Beacon activation failed: Aegis timed out before reporting server readiness.",
    ),
    "Beacon activation failed: startup output exceeded the safe limit.": gt(
      "Beacon activation failed: startup output exceeded the safe limit.",
    ),
    "Beacon activation failed: runtime startup was cancelled.": gt(
      "Beacon activation failed: runtime startup was cancelled.",
    ),
    "Beacon activation failed: the authenticated runtime health check failed.": gt(
      "Beacon activation failed: the authenticated runtime health check failed.",
    ),
    "Beacon activation failed: the authenticated runtime model catalog could not be loaded or validated.":
      gt(
        "Beacon activation failed: the authenticated runtime model catalog could not be loaded or validated.",
      ),
    "Beacon activation failed: the runtime model catalog does not match the entitled cluster catalog.":
      gt(
        "Beacon activation failed: the runtime model catalog does not match the entitled cluster catalog.",
      ),
    "Beacon activation failed: managed provider settings could not be saved or validated.": gt(
      "Beacon activation failed: managed provider settings could not be saved or validated.",
    ),
    "Beacon activation failed: the provider could not be registered.": gt(
      "Beacon activation failed: the provider could not be registered.",
    ),
    "Beacon activation failed: the provider did not publish a ready model catalog.": gt(
      "Beacon activation failed: the provider did not publish a ready model catalog.",
    ),
    "Beacon sign-in could not be completed.": gt("Beacon sign-in could not be completed."),
    "Beacon discovery failed: account or cluster entitlement could not be verified.": gt(
      "Beacon discovery failed: account or cluster entitlement could not be verified.",
    ),
    "Beacon discovery failed: cluster configuration could not be loaded.": gt(
      "Beacon discovery failed: cluster configuration could not be loaded.",
    ),
    "Beacon discovery failed: model allowlist could not be verified.": gt(
      "Beacon discovery failed: model allowlist could not be verified.",
    ),
    "Beacon models request rejected authentication (HTTP 401).": gt(
      "Beacon models request rejected authentication (HTTP 401).",
    ),
    "Beacon models request denied access (HTTP 403).": gt(
      "Beacon models request denied access (HTTP 403).",
    ),
    "Beacon models endpoint was not found (HTTP 404).": gt(
      "Beacon models endpoint was not found (HTTP 404).",
    ),
    "Beacon models request failed with an HTTP error.": gt(
      "Beacon models request failed with an HTTP error.",
    ),
    "Beacon models request failed: network, TLS, redirect, timeout, or invalid JSON response.": gt(
      "Beacon models request failed: network, TLS, redirect, timeout, or invalid JSON response.",
    ),
    "Beacon models response has an unsupported allowlist format.": gt(
      "Beacon models response has an unsupported allowlist format.",
    ),
    "Beacon models response contains an empty allowlist.": gt(
      "Beacon models response contains an empty allowlist.",
    ),
    "Beacon models allowlist contains unsupported model identifiers.": gt(
      "Beacon models allowlist contains unsupported model identifiers.",
    ),
    "Beacon discovery failed: runtime configuration is invalid or unsupported.": gt(
      "Beacon discovery failed: runtime configuration is invalid or unsupported.",
    ),
    "Beacon runtime configuration is missing or empty.": gt(
      "Beacon runtime configuration is missing or empty.",
    ),
    "Beacon runtime configuration exceeds the supported size limit.": gt(
      "Beacon runtime configuration exceeds the supported size limit.",
    ),
    "Beacon runtime YAML is invalid or exceeds safe alias limits.": gt(
      "Beacon runtime YAML is invalid or exceeds safe alias limits.",
    ),
    "Beacon runtime configuration must contain a nonempty models array.": gt(
      "Beacon runtime configuration must contain a nonempty models array.",
    ),
    "Beacon runtime configuration exceeds the supported model count.": gt(
      "Beacon runtime configuration exceeds the supported model count.",
    ),
    "Beacon runtime model fields have unsupported types.": gt(
      "Beacon runtime model fields have unsupported types.",
    ),
    "Beacon discovery failed: gateway origin or URL was rejected.": gt(
      "Beacon discovery failed: gateway origin or URL was rejected.",
    ),
    "Beacon discovery failed: no unambiguous entitled coding models were found.": gt(
      "Beacon discovery failed: no unambiguous entitled coding models were found.",
    ),
    "Beacon discovery failed: model discovery could not be completed.": gt(
      "Beacon discovery failed: model discovery could not be completed.",
    ),
  };
  const message =
    status.message === null
      ? null
      : Object.hasOwn(messages, status.message)
        ? messages[status.message]
        : gt("Beacon is unavailable. Refresh status and try again.");
  return (
    <>
      {message ? (
        <p role={status.phase === "error" ? "alert" : "status"} className="text-sm">
          {message}
        </p>
      ) : null}
      {status.phase === "error" && !authenticated && !verificationFailed ? (
        <p className="text-sm text-muted-foreground">
          <T>
            If the native Beacon integration is unavailable, ask your administrator to install a
            server build with Beacon support on this environment. No terminal setup is needed here.
          </T>
        </p>
      ) : null}
      {status.phase === "signed-out" ||
      (status.phase === "error" && !authenticated && !verificationFailed) ? (
        <div className="space-y-2">
          <p className="text-sm">
            <T>Not signed in to Beacon.</T>
          </p>
          <Button size="sm" disabled={disabled} onClick={onSignIn}>
            <T>Sign in to Beacon</T>
          </Button>
        </div>
      ) : null}
      {status.phase === "signing-in" ? (
        <div className="space-y-2">
          {!ownsSignIn ? (
            <p className="text-sm">
              <T>
                Beacon sign-in is in progress in another session. Only that session can reopen or
                cancel it. Refresh status to check the result.
              </T>
            </p>
          ) : expired ? (
            <p className="text-sm">
              <T>
                Sign-in expired. Cancel and sign in again, or refresh status to check the result.
              </T>
            </p>
          ) : (
            <p className="text-sm">
              <T>
                Complete sign-in in your browser. This page checks for the callback automatically
                until sign-in expires.
              </T>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !ownsSignIn || expired}
              onClick={onReopen}
            >
              <T>Reopen sign-in</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !ownsSignIn}
              onClick={onCancel}
            >
              <T>Cancel sign-in</T>
            </Button>
          </div>
        </div>
      ) : null}
      {status.phase === "signed-in" || (status.phase === "error" && authenticated) ? (
        <>
          <p className="text-sm">
            <T>
              Signed in as <Var>{status.account ?? "Beacon"}</Var>.
            </T>
          </p>
          {!startup || (!ready && !configuring) ? (
            <BeaconModelSelection status={status} disabled={disabled} onCluster={onCluster} />
          ) : null}
          {ready ? (
            <p className="text-sm text-success-foreground">
              <T>Beacon is enabled and ready to use in chat.</T>
            </p>
          ) : null}
          <Button size="sm" variant="outline" disabled={disabled} onClick={onSignOut}>
            <T>Sign out of Beacon</T>
          </Button>
        </>
      ) : null}
    </>
  );
}

export function BeaconModelSelection({
  status,
  disabled,
  onCluster,
}: {
  readonly status: BeaconStatus;
  readonly disabled: boolean;
  readonly onCluster: (cluster: string) => void;
}) {
  const gt = useGT();
  const models = status.models.filter((model) => model.toolUse);
  return (
    <div className="space-y-3">
      <SettingsRow
        title={gt("Cluster")}
        control={
          <Select
            value={status.cluster}
            disabled={disabled}
            onValueChange={(value) => {
              if (value !== null && value !== status.cluster) onCluster(value);
            }}
          >
            <SelectTrigger aria-label={gt("Beacon cluster")}>
              <SelectValue placeholder={gt("Select a cluster")} />
            </SelectTrigger>
            <SelectPopup>
              {status.clusters.map((cluster) => (
                <SelectItem key={cluster} value={cluster}>
                  {cluster}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {status.cluster !== null ? (
        <>
          {models.length > 0 ? (
            <ul className="space-y-1 text-sm text-muted-foreground">
              {models.map((model) => (
                <li key={model.id}>
                  {model.name} · {model.id}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              <T>No tool-use models are available in this cluster.</T>
            </p>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              if (status.cluster) onCluster(status.cluster);
            }}
          >
            <T>Refresh models</T>
          </Button>
        </>
      ) : null}
    </div>
  );
}
